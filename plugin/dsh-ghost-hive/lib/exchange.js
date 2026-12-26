// Ghost Hive direct executor/owner exchange (T28 / Q39-Q42).
//
// Executors in one space exchange versions and integration evidence directly
// with another executor or the repository owner -- no manager relay. Every
// request and reply is bound to one exchange id, the sender's complete ticket
// and the two native sessions involved:
// - concurrent replies route by exchange id, never by arrival order;
// - a contract change keeps its original ticket and is traced into that
//   ticket's intake activity when the ticket was taken over;
// - requested writes outside the receiver's own registered worktree (or any
//   write request to the read-only owner) are escalated instead of delivered;
// - an exchange only sends messages. It never changes a workspace, permission
//   preset, seat or checkout, so a sender cannot expand the receiver's scope.

import fs from 'node:fs'
import { matchesBinding, workspaceDirectory, assertExecutionWorkspace } from './workspace.js'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { allSpaceRepos, repositoryKey, resolveRepository } from './multi-repo.js'

export class ExchangeError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ExchangeError'
    this.code = code
  }
}

const REQUEST_KINDS = new Set(['consult', 'integration', 'contract-change', 'scope-request'])
const VERDICTS = new Set(['accepted', 'rejected', 'needs-escalation'])
const MAX_MESSAGE_CHARS = 4000
const MAX_EVIDENCE_ITEMS = 20

function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  const blocks = Array.isArray(content) ? content : []
  return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
}

function parseEnvelopes(text, marker) {
  const parsed = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.startsWith(`${marker} `)) continue
    const raw = line.slice(marker.length).trim()
    if (!raw.startsWith('{')) continue
    try {
      const value = JSON.parse(raw)
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) parsed.push(value)
    } catch { /* ignore non-protocol text */ }
  }
  return parsed
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key])
    Object.freeze(value)
  }
  return value
}

function noticeMessage(content, source) {
  return deepFreeze({ id: randomUUID(), role: 'user', content: structuredClone(content), source: structuredClone(source) })
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function ticketRef(value) {
  const text = nonEmpty(value)
  if (text === null) return null
  const match = text.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/)
  if (match === null) return null
  const number = Number(match[3])
  if (!Number.isSafeInteger(number) || number <= 0) return null
  return { owner: match[1], repo: match[2], number, text: `${match[1]}/${match[2]}#${number}` }
}

function sameTicket(a, b) {
  const left = ticketRef(a)
  const right = ticketRef(b)
  if (left === null || right === null) return false
  return left.owner.toLowerCase() === right.owner.toLowerCase() && left.repo.toLowerCase() === right.repo.toLowerCase() && left.number === right.number
}

function ticketOfExecution(record) {
  return `${record.owner}/${record.repo}#${record.number}`
}

function recordMatchesTicket(record, ref) {
  return record !== null && typeof record === 'object'
    && String(record.owner ?? '').toLowerCase() === ref.owner.toLowerCase()
    && String(record.repo ?? '').toLowerCase() === ref.repo.toLowerCase()
    && record.number === ref.number
}

function isInside(root, candidate) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function validateLedger(ledger) {
  if (!ledger || ledger.version !== 1 || typeof ledger.exchanges !== 'object' || typeof ledger.replies !== 'object' || !Array.isArray(ledger.escalations) || !Array.isArray(ledger.orphanReplies)) {
    throw new Error('dsh-ghost-hive: unsupported exchange ledger format')
  }
  return ledger
}

export function createExchangeService({ ctx, store, stateDir, executionStore, intakeStore = null }) {
  if (!executionStore || typeof executionStore.list !== 'function') throw new Error('exchange requires the execution store')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const ledgerPath = path.join(stateDir, 'exchanges.json')
  const ledger = fs.existsSync(ledgerPath)
    ? validateLedger(JSON.parse(fs.readFileSync(ledgerPath, 'utf8')))
    : { version: 1, exchanges: {}, replies: {}, escalations: [], orphanReplies: [] }
  if (!fs.existsSync(ledgerPath)) persist()

  function persist() {
    const temp = `${ledgerPath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, ledgerPath)
  }

  let tail = Promise.resolve()
  function enqueue(work) {
    const run = tail.then(work, work)
    tail = run.then(() => undefined, () => undefined)
    return run
  }
  function schedule(work) {
    enqueue(work).catch(error => ctx.logger.warn(`dsh-ghost-hive exchange: ${error?.stack ?? error}`))
  }

  function spaceById(spaceId) {
    const space = store.getSpace(spaceId)
    if (!space) throw new ExchangeError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
    return space
  }

  function allExecutions(space) {
    return executionStore.list().filter(record => record.spaceId === space.id)
  }

  function belongsToSpace(space, workspace, sessionId) {
    const execution = allExecutions(space).find(record => record.sessionId === sessionId)
    if (!execution) {
      const repos = allSpaceRepos(space)
      const owner = repos.find(repo => repo.owner?.sessionId === sessionId)
      return (owner ? [owner] : repos).some(repo => matchesBinding(ctx.workspaceRegistry, workspace, repo))
    }
    const expectedId = execution.sessions?.at(-1)?.workspaceId
    if (!execution.worktreePath || (expectedId && workspace.id !== expectedId)) return false
    try {
      assertExecutionWorkspace(ctx.workspaceRegistry, workspace, execution.worktreePath)
      return true
    } catch { return false }
  }

  /** A session is authorized when it belongs to a bound repo workspace or an executor worktree of THIS space. */
  function sessionWorkspace(space, sessionId) {
    if (!sessionId) throw new ExchangeError('INVALID_SOURCE', '缺少原生调用会话身份，无法确认来源工作区。')
    const workspace = ctx.workspaceRegistry.list().find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId))
    if (!workspace) throw new ExchangeError('UNKNOWN_SOURCE_WORKSPACE', `发起会话未登记在任何原生工作区：${sessionId}`)
    if (!belongsToSpace(space, workspace, sessionId)) {
      throw new ExchangeError('SOURCE_WORKSPACE_MISMATCH', `发起会话所属工作区 ${workspace.id} 不属于空间「${space.name}」。`)
    }
    return workspace
  }

  function sourceInfo(space, fromSessionId) {
    const workspace = sessionWorkspace(space, fromSessionId)
    const execution = allExecutions(space).find(record => record.sessionId === fromSessionId) ?? null
    if (execution) {
      return { kind: 'executor', sessionId: fromSessionId, ticket: ticketOfExecution(execution), repoKey: execution.repoKey, worktreePath: execution.worktreePath, workspaceId: workspace.id, ownerId: null }
    }
    const ownerRepo = allSpaceRepos(space).find(repo => repo.owner?.sessionId === fromSessionId) ?? null
    if (ownerRepo && ownerRepo.workspaceId !== workspace.id) {
      throw new ExchangeError('SOURCE_WORKSPACE_MISMATCH', `负责人会话当前登记在工作区 ${workspace.id}，但其仓库绑定工作区为 ${ownerRepo.workspaceId}；拒绝用负责人身份交流。`)
    }
    if (ownerRepo) {
      return { kind: 'owner', sessionId: fromSessionId, ticket: null, repoKey: repositoryKey(ownerRepo), worktreePath: null, workspaceId: workspace.id, ownerId: ownerRepo.owner.id }
    }
    if (intakeStore !== null && typeof intakeStore.listTakeovers === 'function') {
      const managed = intakeStore.listTakeovers().find(record => record.spaceId === space.id && record.mainSessionId === fromSessionId)
      if (managed) return { kind: 'manager', sessionId: fromSessionId, ticket: null, repoKey: null, worktreePath: null, workspaceId: workspace.id, ownerId: null }
    }
    return { kind: 'member', sessionId: fromSessionId, ticket: null, repoKey: null, worktreePath: null, workspaceId: workspace.id, ownerId: null }
  }

  function findExecutionWorktree(exchange) {
    const execution = allExecutions(spaceById(exchange.spaceId)).find(record => record.sessionId === exchange.targetSessionId)
    return execution?.worktreePath ?? null
  }

  /** Re-verify a target session through live workspace membership before any send, so a stale record never routes into another space. */
  function assertTargetLive(space, sessionId, worktreePath, label) {
    if (!sessionId) throw new ExchangeError('TARGET_SESSION_UNAVAILABLE', `${label}会话未登记。`)
    const workspace = ctx.workspaceRegistry.list().find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId))
    if (!workspace) throw new ExchangeError('TARGET_SESSION_UNAVAILABLE', `${label}会话 ${sessionId} 未登记在任何原生工作区；记录可能已过期，拒绝投递。`)
    const directory = workspaceDirectory(ctx.workspaceRegistry, workspace)
    if (worktreePath && (!directory || path.resolve(directory) !== path.resolve(worktreePath))) {
      throw new ExchangeError('TARGET_SESSION_UNAVAILABLE', `${label}会话所在工作区与登记工作树 ${worktreePath} 不一致；拒绝投递。`)
    }
    if (!belongsToSpace(space, workspace, sessionId)) throw new ExchangeError('TARGET_SESSION_UNAVAILABLE', `${label}会话 ${sessionId} 当前不属于空间「${space.name}」的绑定工作区；拒绝投递。`)
    return workspace
  }

  function resolveTarget(space, target, repository) {
    const text = nonEmpty(target)
    if (text === null) throw new ExchangeError('TARGET_REQUIRED', '必须指定接收方：执行者会话 ID、工单引用 owner/repo#N，或 owner。')
    const executions = allExecutions(space).filter(record => typeof record.sessionId === 'string' && record.sessionId !== '')
    const bySession = executions.find(record => record.sessionId === text)
    if (bySession) {
      assertTargetLive(space, bySession.sessionId, bySession.worktreePath, '执行者')
      return { kind: 'executor', sessionId: bySession.sessionId, ticket: ticketOfExecution(bySession), repoKey: bySession.repoKey, worktreePath: bySession.worktreePath, ownerId: null }
    }
    const repos = allSpaceRepos(space)
    const ownerBySession = repos.find(repo => repo.owner?.sessionId === text)
    if (ownerBySession) {
      assertTargetLive(space, ownerBySession.owner.sessionId, null, '负责人')
      return { kind: 'owner', sessionId: ownerBySession.owner.sessionId, ticket: null, repoKey: repositoryKey(ownerBySession), worktreePath: null, ownerId: ownerBySession.owner.id, workspaceId: ownerBySession.workspaceId }
    }
    const ref = ticketRef(text)
    if (ref !== null) {
      const execution = executions.find(record => recordMatchesTicket(record, ref))
      if (execution) {
        assertTargetLive(space, execution.sessionId, execution.worktreePath, '执行者')
        return { kind: 'executor', sessionId: execution.sessionId, ticket: ticketOfExecution(execution), repoKey: execution.repoKey, worktreePath: execution.worktreePath, ownerId: null }
      }
    }
    let repo = null
    if (text === 'owner' || text === 'repo-owner') {
      repo = resolveRepository(space, repository)
    } else {
      try { repo = resolveRepository(space, text) } catch { repo = null }
    }
    if (repo) {
      if (repo.owner === null) throw new ExchangeError('REPO_OWNER_NOT_APPLICABLE', `仓库 ${repo.displayName ?? repo.repoName} 是协调仓，不设负责人，不能作为交流目标。`)
      if (!repo.owner?.sessionId) throw new ExchangeError('TARGET_SESSION_UNAVAILABLE', `仓库 ${repo.displayName ?? repo.repoName} 的负责人会话尚未创建；请先通过 hive_consult_owner 建立负责人。`)
      assertTargetLive(space, repo.owner.sessionId, null, '负责人')
      return { kind: 'owner', sessionId: repo.owner.sessionId, ticket: null, repoKey: repositoryKey(repo), worktreePath: null, ownerId: repo.owner.id, workspaceId: repo.workspaceId }
    }
    throw new ExchangeError('TARGET_NOT_FOUND', `在空间「${space.name}」中找不到接收方：${text}`)
  }

  function normalizeVersion(input, source) {
    if (input === undefined || input === null) return null
    if (typeof input !== 'object' || Array.isArray(input)) throw new ExchangeError('INVALID_VERSION', 'version 必须是对象。')
    const version = {
      branch: nonEmpty(input.branch),
      commit: nonEmpty(input.commit),
      baseCommit: nonEmpty(input.baseCommit),
      worktreePath: nonEmpty(input.worktreePath),
    }
    if (version.branch === null && version.commit === null) throw new ExchangeError('INVALID_VERSION', 'version 至少需要 branch 或 commit。')
    if (source.worktreePath && version.worktreePath !== null && path.resolve(version.worktreePath) !== path.resolve(source.worktreePath)) {
      throw new ExchangeError('VERSION_WORKTREE_MISMATCH', `版本工作树 ${version.worktreePath} 与发起会话登记的工作树 ${source.worktreePath} 不一致。`)
    }
    return version
  }

  function normalizeEvidence(input) {
    if (input === undefined || input === null) return []
    if (!Array.isArray(input) || input.length > MAX_EVIDENCE_ITEMS) throw new ExchangeError('INVALID_EVIDENCE', `evidence 必须是最多 ${MAX_EVIDENCE_ITEMS} 项的数组。`)
    return input.map((item, index) => {
      if (!item || typeof item !== 'object' || nonEmpty(item.command) === null || !Number.isSafeInteger(item.exitCode)) {
        throw new ExchangeError('INVALID_EVIDENCE', `evidence[${index}] 需要 command 与整数 exitCode。`)
      }
      return { command: item.command.trim().slice(0, 1000), exitCode: item.exitCode, summary: nonEmpty(item.summary)?.slice(0, 2000) ?? null, path: nonEmpty(item.path)?.slice(0, 1000) ?? null }
    })
  }

  function normalizeContract(input, { ticket, originTicket }) {
    if (input === undefined || input === null) return null
    if (typeof input !== 'object' || Array.isArray(input)) throw new ExchangeError('INVALID_CONTRACT', 'contractChange 必须是对象。')
    const field = nonEmpty(input.field)
    const to = nonEmpty(input.to)
    if (field === null || to === null) throw new ExchangeError('INVALID_CONTRACT', 'contractChange 需要 field 与 to。')
    const originalTicket = nonEmpty(input.originalTicket) ?? ticket
    if (originTicket !== null && !sameTicket(originalTicket, originTicket)) {
      throw new ExchangeError('CONTRACT_ORIGIN_MISMATCH', `契约变更必须追溯到发起执行者自己的原单 ${originTicket}，不能记为 ${originalTicket}。`)
    }
    if (!sameTicket(originalTicket, ticket)) {
      throw new ExchangeError('CONTRACT_ORIGIN_MISMATCH', `契约变更的原单 ${originalTicket} 与本次工单 ${ticket} 不一致。`)
    }
    return { field: field.slice(0, 200), from: input.from === undefined ? null : input.from, to: to.slice(0, 2000), reason: nonEmpty(input.reason)?.slice(0, 2000) ?? null, originalTicket, status: 'pending', recordedAt: new Date().toISOString(), resolvedAt: null, trace: null }
  }

  function normalizedWrites(input) {
    if (input.requestedWrites === undefined) return []
    if (!Array.isArray(input.requestedWrites)) throw new ExchangeError('INVALID_WRITE_SCOPE', 'requestedWrites 必须是路径数组。')
    return input.requestedWrites.map(nonEmpty).filter(Boolean).slice(0, 50)
  }

  function traceContract(exchange, type) {
    const contract = exchange.contract
    if (contract === null || intakeStore === null || typeof intakeStore.recordActivity !== 'function') return
    const ref = ticketRef(contract.originalTicket)
    if (ref === null) return
    const repo = allSpaceRepos(spaceById(exchange.spaceId)).find(item => String(item.remote?.owner ?? '').toLowerCase() === ref.owner.toLowerCase() && String(item.remote?.repo ?? '').toLowerCase() === ref.repo.toLowerCase())
    const repoKey = repo ? repositoryKey(repo) : `github.com/${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}`
    try {
      const result = intakeStore.recordActivity({ repoKey, number: ref.number, type, sessionId: exchange.originSessionId, detail: { exchangeId: exchange.exchangeId, field: contract.field, from: contract.from, to: contract.to, status: contract.status, originalTicket: contract.originalTicket } })
      contract.trace = result?.found ? 'intake-activity' : 'intake-not-found'
    } catch (error) {
      contract.trace = `intake-error:${String(error?.message ?? error).slice(0, 200)}`
    }
  }

  function nativeInboxHasRequest(sessionId, requestId) {
    const live = ctx.sessions.get(sessionId)
    const events = typeof live?.snapshotEvents === 'function' ? live.snapshotEvents() : []
    return events.some(event =>
      (event.type === 'user/message' && event.data?.source?.rpcId === requestId) ||
      (event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) && event.data.inserted.some(message => message?.source?.rpcId === requestId)),
    )
  }

  async function deliver(requestId, sessionId, marker, payload) {
    if (payload !== null && typeof payload === 'object' && typeof payload.exchangeId === 'string' && payload.targetSessionId === sessionId) {
      const exchangeRecord = ledger.exchanges[payload.exchangeId] ?? null
      if (exchangeRecord !== null) {
        const space = spaceById(exchangeRecord.spaceId)
        assertTargetLive(space, sessionId, exchangeRecord.targetKind === 'executor' ? findExecutionWorktree(exchangeRecord) : null, exchangeRecord.targetKind === 'owner' ? '负责人' : '接收方')
      }
    }
    const text = `${marker} ${JSON.stringify(payload)}`
    try {
      const res = await ctx.sessionController.prompt(
        { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] },
        new AbortController().signal,
      )
      if (res?.accepted === true) return { accepted: true, delivered: true, status: 'delivered', note: null, error: null }
      return { accepted: false, delivered: false, status: 'delivery-rejected', note: null, error: 'native sessionController.prompt returned accepted: false' }
    } catch (error) {
      if (nativeInboxHasRequest(sessionId, requestId)) return { accepted: true, delivered: true, status: 'delivered', note: 'confirmed via durable inbox events after prompt error', error: null }
      return { accepted: false, delivered: false, status: 'delivery-unknown', note: null, error: String(error?.message ?? error) }
    }
  }

  /** Escalations only go to a recorded coordination main session that still lives in the coordination workspace; otherwise stay recorded-only. */
  function escalationTarget(space, exchange) {
    if (intakeStore === null) return null
    const ref = ticketRef(exchange.ticket)
    const candidates = intakeStore.listTakeovers().filter(item => item.spaceId === space.id && typeof item.mainSessionId === 'string' && item.mainSessionId !== '')
    const matches = ref !== null
      ? candidates.filter(item => item.number === ref.number && String(item.repo ?? '').toLowerCase() === ref.repo.toLowerCase() && String(item.owner ?? '').toLowerCase() === ref.owner.toLowerCase())
      : candidates
    const coordinationWorkspaceId = space.homeRepoMode ? space.homeRepo?.workspaceId : space.repo?.workspaceId
    for (const item of matches) {
      if (!coordinationWorkspaceId) break
      const workspace = ctx.workspaceRegistry.get(coordinationWorkspaceId)
      if (matchesBinding(ctx.workspaceRegistry, workspace, space.homeRepoMode ? space.homeRepo : space.repo) && workspace.sessionIds.includes(item.mainSessionId)) {
        return { sessionId: item.mainSessionId, role: 'space-manager' }
      }
    }
    return null
  }

  function sessionLiveInSpace(space, sessionId) {
    if (!sessionId) return false
    const workspace = ctx.workspaceRegistry.list().find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId))
    if (!workspace) return false
    return belongsToSpace(space, workspace, sessionId)
  }

  async function escalateLocked(exchange, reason, detail = {}) {
    const space = spaceById(exchange.spaceId)
    const target = escalationTarget(space, exchange)
    const escalationId = `escalation-${randomUUID()}`
    const record = {
      escalationId, exchangeId: exchange.exchangeId, reason, ticket: exchange.ticket, originTicket: exchange.originTicket,
      originSessionId: exchange.originSessionId, targetSessionId: target?.sessionId ?? null, targetRole: target?.role ?? null,
      toSessionId: target?.sessionId ?? null, delivered: false, status: target ? 'queued' : 'recorded-only',
      detail, createdAt: new Date().toISOString(),
    }
    ledger.escalations.push(record)
    exchange.escalation = { reason, escalationId, toSessionId: target?.sessionId ?? null, delivered: false, status: record.status, at: record.createdAt }
    exchange.status = 'escalated'
    persist()
    if (target) {
      const requestId = `hive:exchange-escalate:${exchange.exchangeId}`
      const outcome = await deliver(requestId, target.sessionId, '[HIVE-EXCHANGE-ESCALATION]', {
        escalationId, exchangeId: exchange.exchangeId, reason, ticket: exchange.ticket, originTicket: exchange.originTicket,
        originSessionId: exchange.originSessionId, targetSessionId: exchange.targetSessionId, targetRole: target.role,
        requestedWrites: exchange.requestedWrites, contract: exchange.contract, detail,
      })
      record.delivered = outcome.delivered
      record.status = outcome.status
      record.deliveryNote = outcome.note
      record.deliveryError = outcome.error
      exchange.escalation.delivered = outcome.delivered
      exchange.escalation.status = outcome.status
      persist()
    }
    return record
  }

  /**
   * Derive the authoritative ticket from the managed source instead of trusting
   * model parameters: executors always use their own registered ticket; owners and
   * managers may only reference a real taken-over ticket in this space whose repo
   * matches the owner's repository identity (for owners) or which is taken over
   * (for managers); plain members can never supply one.
   */
  function resolveTicket(space, source, inputTicket) {
    const provided = nonEmpty(inputTicket)
    if (source.kind === 'executor') {
      if (provided !== null && !sameTicket(provided, source.ticket)) {
        throw new ExchangeError('TICKET_MISMATCH', `发起执行者绑定工单 ${source.ticket}，不能以 ${provided} 发起交流。`)
      }
      return source.ticket
    }
    if (provided === null) throw new ExchangeError('INVALID_TICKET', '负责人或总管发起交流必须显式提供已接管的完整工单 owner/repo#N。')
    const ref = ticketRef(provided)
    if (ref === null) throw new ExchangeError('INVALID_TICKET', '必须提供完整工单引用 owner/repo#N。')
    if (intakeStore === null || typeof intakeStore.listTakeovers !== 'function') throw new ExchangeError('TICKET_NOT_TAKEN_OVER', `没有接管登记可查，不能替工单 ${provided} 发起交流。`)
    const record = intakeStore.listTakeovers().find(item => item.spaceId === space.id && item.number === ref.number && String(item.repo ?? '').toLowerCase() === ref.repo.toLowerCase() && String(item.owner ?? '').toLowerCase() === ref.owner.toLowerCase())
    if (!record) throw new ExchangeError('TICKET_NOT_TAKEN_OVER', `工单 ${provided} 未被本空间接管，不能由非执行者发起交流或标记契约。`)
    if (source.kind === 'owner' && source.repoKey !== null && record.repoKey !== undefined && record.repoKey !== source.repoKey) {
      throw new ExchangeError('TICKET_REPOSITORY_MISMATCH', `负责人身份属于 ${source.repoKey}，不能替工单 ${provided}（${record.repoKey}）发起交流。`)
    }
    return ref.text
  }

  /** Only a request confirmed inside the current native target (by requestId, never by the ledger flag alone) may update the ticket. */
  function requestDeliveredToTarget(exchange) {
    if (exchange.escalation !== null) return false
    if (exchange.status === 'delivery-unverified') return false
    if (exchange.delivered !== true) return false
    try {
      return nativeInboxHasRequest(exchange.targetSessionId, exchange.requestId)
    } catch {
      return false
    }
  }

  function canRecordContract(exchange) {
    if (exchange.contract === null) return false
    if (exchange.escalation !== null) return false
    // Note: this runs inside submitExchangeLocked before the first prompt, so the
    // recorded delivery flag is not yet available; the record-time trace is gated
    // by the durable delivery verification performed in handleTargetAssistant.
    return true
  }

  async function submitExchangeLocked(input, scopeAdjustment = null) {
    const space = spaceById(nonEmpty(input.spaceId))
    const source = sourceInfo(space, nonEmpty(input.fromSessionId))
    const target = resolveTarget(space, input.target, input.repository)
    if (target.sessionId === source.sessionId) throw new ExchangeError('SELF_EXCHANGE', '不能向自己的会话发起联调交流。')
    const ticketText = resolveTicket(space, source, input.ticket)
    const ticket = ticketRef(ticketText).text
    const message = nonEmpty(input.message)
    if (message === null || message.length > MAX_MESSAGE_CHARS) throw new ExchangeError('INVALID_MESSAGE', `message 不能为空且不超过 ${MAX_MESSAGE_CHARS} 个字符。`)
    const kind = nonEmpty(input.kind) ?? 'consult'
    if (!REQUEST_KINDS.has(kind)) throw new ExchangeError('INVALID_KIND', `不支持的交流类型：${kind}`)
    const exchangeId = nonEmpty(input.exchangeId) ?? `exchange-${randomUUID()}`
    const version = normalizeVersion(input.version, source)
    const evidence = normalizeEvidence(input.evidence)
    const contract = normalizeContract(input.contractChange, { ticket, originTicket: source.ticket })
    const existing = ledger.exchanges[exchangeId]
    if (existing !== undefined) {
      if (existing.spaceId !== space.id || existing.originSessionId !== source.sessionId || existing.targetSessionId !== target.sessionId || existing.ticket !== ticket || existing.message !== message
        || existing.kind !== kind || JSON.stringify(existing.version) !== JSON.stringify(version) || JSON.stringify(existing.contract) !== JSON.stringify(contract)) {
        throw new ExchangeError('EXCHANGE_CONFLICT', `交流 ID ${exchangeId} 已被其他来源、接收方、工单、种类、内容、版本或契约占用。`)
      }
      if (JSON.stringify(existing.evidence) !== JSON.stringify(evidence) || JSON.stringify(existing.requestedWrites) !== JSON.stringify(normalizedWrites(input))) {
        throw new ExchangeError('EXCHANGE_CONFLICT', `交流 ID ${exchangeId} 已存在但证据或写范围不同；请换用新的 exchangeId。`)
      }
      if (existing.delivered === true || existing.escalation !== null) return { ...summary(existing), duplicate: true, retried: false }
      const outcome = await deliverLocked(existing)
      return { ...summary(existing), duplicate: false, retried: true, delivered: outcome.delivered }
    }
    if (kind === 'contract-change' && contract === null) throw new ExchangeError('CONTRACT_REQUIRED', 'contract-change 类型必须提供 contractChange。')
    const requestedWrites = normalizedWrites(input)
    const outsideWrites = target.kind === 'executor' && target.worktreePath
      ? requestedWrites.filter(item => !isInside(target.worktreePath, item))
      : requestedWrites
    const record = {
      exchangeId, spaceId: space.id, kind, ticket, originTicket: source.ticket,
      originSessionId: source.sessionId, originKind: source.kind, originLabel: nonEmpty(input.originLabel) ?? source.sessionId, originRepoKey: source.repoKey,
      targetSessionId: target.sessionId, targetKind: target.kind, targetTicket: target.ticket ?? null, targetOwnerId: target.ownerId ?? null, targetRepoKey: target.repoKey,
      message, version, evidence, contract, requestedWrites, outsideWrites,
      status: 'queued', delivered: false, attempts: 0, deliveryError: null, deliveryNote: null,
      requestId: `hive:exchange:${exchangeId}`, replyId: null, escalation: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }
    if (scopeAdjustment) record.scopeAdjustment = scopeAdjustment
    ledger.exchanges[exchangeId] = record
    if (contract !== null && canRecordContract(record)) traceContract(record, 'exchange-contract-change-recorded')
    persist()

    const escalationReasons = []
    if (outsideWrites.length > 0) escalationReasons.push({ reason: 'write-outside-receiver-scope', detail: { outsideWrites, receiverKind: target.kind, receiverWorktree: target.worktreePath ?? null } })
    if (contract !== null && source.repoKey !== null && target.repoKey !== null && source.repoKey !== target.repoKey) escalationReasons.push({ reason: 'cross-repo-contract-change', detail: { originRepo: source.repoKey, targetRepo: target.repoKey } })
    if (kind === 'scope-request') escalationReasons.push({ reason: 'user-decision-required', detail: { verifiedUserDecision: input.userDecisionVerified === true, summary: nonEmpty(input.message)?.slice(0, 300) ?? null } })
    if (escalationReasons.length > 0) {
      const first = escalationReasons[0]
      await escalateLocked(record, first.reason, { reasons: escalationReasons, ...first.detail })
      return { ...summary(record), duplicate: false, retried: false, delivered: false, escalated: true }
    }

    const outcome = await deliverLocked(record)
    return { ...summary(record), duplicate: false, retried: false, delivered: outcome.delivered, escalated: false }
  }

  async function deliverLocked(exchange) {
    exchange.attempts += 1
    const payload = {
      exchangeId: exchange.exchangeId, requestId: exchange.requestId, spaceId: exchange.spaceId, kind: exchange.kind,
      ticket: exchange.ticket, originTicket: exchange.originTicket, originSessionId: exchange.originSessionId, originLabel: exchange.originLabel,
      targetSessionId: exchange.targetSessionId, targetKind: exchange.targetKind, targetTicket: exchange.targetTicket,
      version: exchange.version, evidence: exchange.evidence, contract: exchange.contract, requestedWrites: exchange.requestedWrites,
      message: exchange.message,
      replyHint: '答复时单独输出一行 HIVE-EXCHANGE-REPLY {"exchangeId":"...","answer":"...","verdict":"accepted|rejected|needs-escalation"}；不要合并多个 exchangeId。',
    }
    const outcome = await deliver(exchange.requestId, exchange.targetSessionId, '[HIVE-EXCHANGE-REQUEST]', payload)
    exchange.delivered = outcome.delivered
    exchange.status = outcome.status
    exchange.deliveryError = outcome.error
    exchange.deliveryNote = outcome.note
    exchange.updatedAt = new Date().toISOString()
    persist()
    return outcome
  }

  function summary(exchange) {
    return {
      exchangeId: exchange.exchangeId, spaceId: exchange.spaceId, kind: exchange.kind, ticket: exchange.ticket, originTicket: exchange.originTicket,
      originSessionId: exchange.originSessionId, targetSessionId: exchange.targetSessionId, targetKind: exchange.targetKind,
      status: exchange.status, delivered: exchange.delivered, escalated: exchange.escalation !== null,
      escalationReason: exchange.escalation?.reason ?? null, escalationDelivered: exchange.escalation?.delivered ?? false,
      contract: exchange.contract === null ? null : { field: exchange.contract.field, originalTicket: exchange.contract.originalTicket, status: exchange.contract.status, trace: exchange.contract.trace },
      replyId: exchange.replyId,
    }
  }

  async function routeReplyInner(exchangeId) {
    const reply = ledger.replies[exchangeId]
    if (reply === undefined) throw new ExchangeError('REPLY_NOT_FOUND', `答复记录不存在：${exchangeId}`)
    if (reply.routed === true) return { accepted: true, duplicate: true, routed: true, exchangeId, status: reply.status }
    const exchange = ledger.exchanges[exchangeId]
    const space = spaceById(exchange.spaceId)
    if (!requestDeliveredToTarget(exchange)) {
      reply.routed = false
      reply.status = 'route-forbidden'
      reply.routeError = `原请求 ${exchange.requestId} 未在当前原生发起会话中确认，拒绝回投。`
      exchange.status = 'reply-route-forbidden'
      persist()
      return { accepted: false, duplicate: false, routed: false, exchangeId, status: reply.status, error: reply.routeError }
    }
    let member = false
    try { sessionWorkspace(space, reply.toSessionId); member = true } catch { member = false }
    if (!member || reply.toSessionId === reply.fromSessionId) {
      reply.routed = false
      reply.status = 'route-forbidden'
      reply.routeError = `原发起会话已不在本空间授权工作区内，拒绝回投：${reply.toSessionId}`
      exchange.status = 'reply-route-forbidden'
      persist()
      return { accepted: false, duplicate: false, routed: false, exchangeId, status: reply.status, error: reply.routeError }
    }
    const requestId = `hive:exchange-reply:${exchangeId}`
    const payload = {
      exchangeId, replyId: reply.replyId, requestId, spaceId: exchange.spaceId, ticket: exchange.ticket, originTicket: exchange.originTicket,
      question: exchange.message, answer: reply.answer, verdict: reply.verdict, fromSessionId: reply.fromSessionId, toSessionId: reply.toSessionId,
      contract: exchange.contract, version: exchange.version, evidence: reply.evidence, ownerEventSeq: reply.ownerEventSeq,
    }
    const outcome = await deliver(requestId, reply.toSessionId, '[HIVE-EXCHANGE-REPLY]', payload)
    reply.replyRequestId = requestId
    reply.routed = outcome.delivered
    reply.status = outcome.delivered ? 'routed-to-origin' : outcome.status
    reply.routeError = outcome.error
    reply.routeNote = outcome.note
    reply.routedAt = outcome.delivered ? new Date().toISOString() : null
    if (outcome.delivered) exchange.status = 'reply-routed'
    persist()
    return { accepted: outcome.accepted, duplicate: false, routed: outcome.delivered, exchangeId, status: reply.status, error: outcome.error }
  }

  async function handleTargetAssistant(sessionId, event, envelopes) {
    for (const envelope of envelopes) {
      const exchangeId = typeof envelope.exchangeId === 'string' ? envelope.exchangeId : ''
      const exchange = ledger.exchanges[exchangeId]
      if (exchange === undefined || exchange.targetSessionId !== sessionId) {
        ledger.orphanReplies.push({ observedAt: new Date().toISOString(), spaceId: exchange?.spaceId ?? null, targetSessionId: sessionId, exchangeId, ownerEventSeq: event.seq })
        persist()
        continue
      }
      if (!sessionLiveInSpace(spaceById(exchange.spaceId), sessionId) || !sessionLiveInSpace(spaceById(exchange.spaceId), exchange.originSessionId)) {
        ledger.orphanReplies.push({ observedAt: new Date().toISOString(), spaceId: exchange.spaceId, targetSessionId: sessionId, exchangeId, ownerEventSeq: event.seq, staleEnd: true })
        persist()
        continue
      }
      if (ledger.replies[exchangeId] !== undefined) {
        if (ledger.replies[exchangeId].routed !== true) await routeReplyInner(exchangeId)
        continue
      }
      const verdict = VERDICTS.has(envelope.verdict) ? envelope.verdict : 'unverifiable'
      const reply = {
        replyId: `reply:${exchangeId}`, exchangeId, spaceId: exchange.spaceId,
        fromSessionId: sessionId, toSessionId: exchange.originSessionId,
        answer: typeof envelope.answer === 'string' ? envelope.answer : '',
        verdict, evidence: normalizeEvidence(envelope.evidence),
        ownerEventSeq: event.seq, observedAt: new Date().toISOString(), routed: false, status: 'pending-route',
      }
      ledger.replies[exchangeId] = reply
      exchange.replyId = reply.replyId
      exchange.status = 'replied'
      const contractStatus = typeof envelope.contractStatus === 'string' && ['accepted', 'rejected'].includes(envelope.contractStatus) ? envelope.contractStatus : 'pending'
      const compatible = contractStatus === 'pending' || (verdict === 'accepted' && contractStatus === 'accepted') || (verdict === 'rejected' && contractStatus === 'rejected') || verdict === 'needs-escalation'
      // Only a verified request that reached this native target, with both ends still registered,
      // a clear verdict and a compatible contractStatus, may touch the original ticket.
      const canUpdate = requestDeliveredToTarget(exchange) && sessionLiveInSpace(spaceById(exchange.spaceId), exchange.originSessionId) && verdict !== 'unverifiable' && compatible
      if (exchange.contract !== null) {
        if (!canUpdate) {
          // Keep the evidence but never let an unverifiable/early/stale reply mark the ticket.
          if (exchange.contract.status === 'pending') {
            exchange.contract.resolvedAt = null
          }
        } else {
          exchange.contract.status = contractStatus
          exchange.contract.resolvedAt = new Date().toISOString()
          if (contractStatus !== 'pending') traceContract(exchange, `exchange-contract-change-${contractStatus}`)
        }
      }
      persist()
      if (verdict === 'needs-escalation' || envelope.escalate === true) {
        await escalateLocked(exchange, typeof envelope.escalationReason === 'string' ? envelope.escalationReason : 'receiver-requested-escalation', { answer: reply.answer.slice(0, 1000), verdict })
      }
      await routeReplyInner(exchangeId)
    }
  }

  ctx.on('session/event', (session, event) => {
    const requestIds = event.type === 'user/message' ? [event.data?.source?.rpcId]
      : event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) ? event.data.inserted.map(item => item?.source?.rpcId) : []
    for (const requestId of requestIds) {
      if (typeof requestId !== 'string' || !requestId.startsWith('hive:exchange:scope-notify-')) continue
      const notice = ledger.exchanges[requestId.slice('hive:exchange:'.length)]
      if (notice?.scopeAdjustment && notice.targetSessionId === session.id) schedule(() => recordScopeDelivery(notice))
    }
    if (event.type !== 'assistant/message') return
    const text = messageText(event.data?.message)
    if (!text.includes('HIVE-EXCHANGE-REPLY')) return
    const envelopes = parseEnvelopes(text, 'HIVE-EXCHANGE-REPLY')
    if (envelopes.length > 0) schedule(() => handleTargetAssistant(session.id, event, envelopes))
  })

  function recordScopeDelivery(exchange) {
    if (!exchange.scopeAdjustment || exchange.targetKind !== 'owner' || !requestDeliveredToTarget(exchange)) return false
    const { rootRef, adjustmentId } = exchange.scopeAdjustment
    const root = intakeStore.getTakeover(rootRef)
    if (root?.spaceId !== exchange.spaceId) return false
    const adjustment = root.adjustments?.find(item => item.id === adjustmentId)
    if (!adjustment) return false
    if (adjustment.notification.deliveries?.some(item => item.exchangeId === exchange.exchangeId)) return true
    const repo = allSpaceRepos(spaceById(exchange.spaceId)).find(item => repositoryKey(item) === exchange.targetRepoKey)
    if (!repo?.owner || repo.owner.sessionId !== exchange.targetSessionId || repo.owner.id !== exchange.targetOwnerId) return false
    const workspace = ctx.workspaceRegistry.get(repo.workspaceId)
    if (!matchesBinding(ctx.workspaceRegistry, workspace, repo) || !workspace.sessionIds?.includes(exchange.targetSessionId)) return false
    intakeStore.recordScopeNotificationDelivery({
      rootRef, adjustmentId,
      delivery: { repoKey: exchange.targetRepoKey, ownerId: exchange.targetOwnerId, sessionId: exchange.targetSessionId, exchangeId: exchange.exchangeId, requestId: exchange.requestId },
    })
    return true
  }

  /** Deliver recorded scope-adjustment intents to registered affected owners with native request proof (T59b/#83). */
  async function deliverScopeAdjustmentNotificationsLocked({ spaceId, rootRef, adjustmentId }) {
    if (!intakeStore || typeof intakeStore.getTakeover !== 'function' || typeof intakeStore.recordScopeNotificationDelivery !== 'function') {
      throw new ExchangeError('INTAKE_STORE_REQUIRED', '缺少接管台账，不能投递或登记范围调整通知。')
    }
    const space = spaceById(nonEmpty(spaceId))
    const root = intakeStore.getTakeover(rootRef ?? {})
    if (!root || root.spaceId !== space.id) throw new ExchangeError('ROOT_NOT_FOUND', '本空间内找不到该接管根记录。')
    const adjustment = (root.adjustments ?? []).find(item => item.id === adjustmentId)
    if (!adjustment || !adjustment.notification) throw new ExchangeError('ADJUSTMENT_NOT_FOUND', `调整记录 ${adjustmentId} 不存在。`)
    const intent = Array.isArray(adjustment.notification.intent) ? adjustment.notification.intent : []
    if (!nonEmpty(root.mainSessionId)) throw new ExchangeError('MANAGER_SESSION_MISSING', '根记录未登记总管主会话，拒绝投递范围通知。')
    const parts = String(root.repoKey).split('/')
    const ownerName = root.owner ?? parts[parts.length - 2]
    const repoName = root.repo ?? parts[parts.length - 1]
    const ticketText = `${ownerName}/${repoName}#${root.number}`
    const fromSessionId = root.mainSessionId
    const safeAdjustment = String(adjustmentId).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80)
    const targetKeys = (adjustment.targets ?? []).map(item => typeof item === 'string' ? item : item?.key).filter(Boolean).sort()
    const byRepo = new Map()
    for (const entry of intent) {
      if (!entry || typeof entry.repoKey !== 'string' || !entry.repoKey) continue
      if (!byRepo.has(entry.repoKey)) byRepo.set(entry.repoKey, [])
      byRepo.get(entry.repoKey).push(entry)
    }
    const verified = []
    const pending = []
    for (const [repoKey, intents] of byRepo) {
      const repo = allSpaceRepos(spaceById(space.id)).find(item => repositoryKey(item) === repoKey)
      if (!repo) { pending.push({ repoKey, reason: 'repo-not-bound' }); continue }
      const ownerIds = [...new Set(intents.map(item => item.ownerId).filter(Boolean))]
      if (ownerIds.length !== 1 || ownerIds[0] !== repo.owner?.id) { pending.push({ repoKey, reason: 'owner-identity-changed' }); continue }
      if (!nonEmpty(repo.owner?.sessionId)) { pending.push({ repoKey, reason: 'owner-session-missing' }); continue }
      const exchangeId = `scope-notify-${safeAdjustment}-${createHash('sha256').update(repoKey).digest('hex').slice(0, 12)}`
      const prior = (adjustment.notification.deliveries ?? []).find(item => item.repoKey === repoKey)
      const reasonText = [...new Set(intents.map(item => item.reason).filter(Boolean))].join('；')
      const message = `[HIVE-SCOPE-NOTICE ${adjustmentId}] 主单 ${ticketText} 在途范围调整（${adjustment.action}）：影响工单 ${targetKeys.join(', ')}。${reasonText}`.slice(0, MAX_MESSAGE_CHARS)
      if (prior) {
        const priorEx = ledger.exchanges[prior.exchangeId]
        if (priorEx && priorEx.delivered === true && priorEx.targetSessionId === repo.owner.sessionId && priorEx.targetKind === 'owner' && requestDeliveredToTarget(priorEx)) {
          verified.push({ repoKey, exchangeId: priorEx.exchangeId, requestId: priorEx.requestId, sessionId: priorEx.targetSessionId, ownerId: priorEx.targetOwnerId, reused: true })
          continue
        }
      }
      let res = null
      try {
        res = await submitExchangeLocked({
          spaceId: space.id,
          fromSessionId,
          target: repoKey,
          repository: repoKey,
          ticket: ticketText,
          kind: 'integration',
          message,
          exchangeId,
          originLabel: `scope-adjustment:${adjustmentId}`,
        }, { rootRef: { repoKey: root.repoKey, number: root.number }, adjustmentId })
      } catch (error) {
        pending.push({ repoKey, reason: error?.code ?? String(error?.message ?? error) })
        continue
      }
      const ex = ledger.exchanges[exchangeId]
      if (ex && recordScopeDelivery(ex)) {
        verified.push({ repoKey, exchangeId: ex.exchangeId, requestId: ex.requestId, sessionId: ex.targetSessionId, ownerId: ex.targetOwnerId, reused: res.duplicate === true })
      } else {
        pending.push({ repoKey, reason: ex?.delivered ? 'native-event-pending' : ex?.status ?? 'delivery-unverified' })
      }
    }
    const fresh = intakeStore.getTakeover({ repoKey: root.repoKey, number: root.number })
    const freshAdjustment = (fresh?.adjustments ?? []).find(item => item.id === adjustmentId)
    const deliveredFlag = byRepo.size === 0 ? true : freshAdjustment?.notification?.delivered === true
    return {
      adjustmentId,
      delivered: deliveredFlag,
      deliveries: structuredClone(freshAdjustment?.notification?.deliveries ?? []),
      verifiedThisRun: verified,
      pending: pending.filter(item => !verified.some(v => v.repoKey === item.repoKey)),
    }
  }

  return {
    submitExchange(input) { return enqueue(() => submitExchangeLocked(input)) },
    deliverScopeAdjustmentNotifications(input) { return enqueue(() => deliverScopeAdjustmentNotificationsLocked(input)) },
    retryReply({ spaceId, exchangeId }) {
      if (!ledger.exchanges[exchangeId] || ledger.exchanges[exchangeId].spaceId !== spaceId) throw new ExchangeError('REPLY_NOT_FOUND', `答复记录不存在：${exchangeId}`)
      return enqueue(() => routeReplyInner(exchangeId))
    },
    getStatus(spaceId) {
      const space = spaceById(spaceId)
      const exchanges = Object.values(ledger.exchanges).filter(item => item.spaceId === spaceId)
      const replies = Object.values(ledger.replies).filter(item => item.spaceId === spaceId)
      const sessionIds = new Set(exchanges.flatMap(item => [item.originSessionId, item.targetSessionId]))
      return {
        spaceId,
        repositoryOwners: allSpaceRepos(space).map(repo => ({ workspaceId: repo.workspaceId, displayName: repo.displayName, ownerId: repo.owner?.id ?? null, ownerSessionId: repo.owner?.sessionId ?? null })),
        executors: allExecutions(space).filter(record => record.sessionId).map(record => ({ sessionId: record.sessionId, ticket: record.issueKey, worktreePath: record.worktreePath, seat: record.seats.at(-1)?.status ?? null })),
        pendingCount: exchanges.filter(item => item.status !== 'reply-routed' && item.status !== 'escalated').length,
        escalations: ledger.escalations.filter(item => exchanges.some(exchange => exchange.exchangeId === item.exchangeId)).map(item => structuredClone(item)),
        orphanReplyCount: ledger.orphanReplies.filter(item => item.spaceId === spaceId || sessionIds.has(item.targetSessionId)).length,
        exchanges: structuredClone(exchanges),
        replies: structuredClone(replies),
      }
    },
    async injectStatus({ sessionId, noticeId, text }) {
      const id = nonEmpty(noticeId) ?? `notice-${randomUUID()}`
      const agent = ctx.agents.get(sessionId)
      if (!agent) throw new ExchangeError('SESSION_UNAVAILABLE', `会话不可用：${sessionId}`)
      const payload = { noticeId: id, text: String(text ?? '') }
      agent.inject(noticeMessage([{ type: 'text', text: `[HIVE-STATUS] ${JSON.stringify(payload)}` }], { kind: 'hive-status', form: 'notice', noticeId: id, summary: payload.text.slice(0, 120) || `Hive 状态通知 ${id}` }))
      return { accepted: true, sessionId, noticeId: id, status: agent.status }
    },
  }
}
