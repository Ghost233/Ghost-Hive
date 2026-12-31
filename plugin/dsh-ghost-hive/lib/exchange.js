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
import { withoutQueuedDeliveries } from './consult.js'
import { buildCoalescePrompt } from './coalesce/service.js'
import { matchesBinding, workspaceDirectory, assertExecutionWorkspace, ownsDirectory } from './workspace.js'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { allSpaceRepos, repositoryKey, resolveRepository } from './multi-repo.js'
import { describeSessionRoles, isCurrentExchangeTarget, resolveExchangeOriginSession, resolveCurrentRoleSession, ticketRef, ticketOfExecution, recordMatchesTicket, refMatchesRecordHost, currentManagerSessionId, coordinationWorkspaceIdOf, findRequestEvidence, findReplyEvidence, classifyInFlight, sameTicketReference } from './routing/index.js'
import { EXECUTOR_ROLE_SKILL, executorRolePointer } from './skills/executor-protocol.js'
import { MANAGER_ROLE_SKILL, OWNER_ROLE_SKILL } from './skills/role-names.js'
import { roleSkillPointer } from './skills/role-protocol.js'
import { spaceLifecycleOf } from './store.js'
import { parseTicketReference, isActiveTicketExecution, classifyTicketState } from './collaboration/ticket-exchange.js'

export class ExchangeError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ExchangeError'
    this.code = code
  }
}

const REQUEST_KINDS = new Set(['consult', 'integration', 'contract-change', 'scope-request'])
const VERDICTS = new Set(['accepted', 'rejected', 'needs-escalation'])
const CONTRACT_SCOPES = new Set(['public-contract', 'internal-implementation'])
const ADJUDICATION_DECISIONS = new Set(['accepted', 'rejected', 'escalate-user'])
const MAX_MESSAGE_CHARS = 4000
const MAX_EVIDENCE_ITEMS = 20
const PUBLIC_BASIS_PATTERN = /(?:[A-Za-z0-9_.@~-]+\/)*(?:docs?|documentation|contracts?|specs?|specifications?|protocols?|schemas?|openapi|swagger|asyncapi|api-docs?|oas|rfcs?)\/[A-Za-z0-9_.,@~\/#?=&%+-]+|(?:[A-Za-z0-9_.@~-]+\/)*(?:openapi|public-api|api-docs?|contracts?|interface-spec|api-spec|swagger|asyncapi|json-schema)\.(?:ya?ml|json|md|txt|html?)(?:#[^\s"'）)\]}>]+)?/i
const URL_IN_TEXT_PATTERN = /https?:\/\/[^\s"'）)\]}>]+/gi

/** Role Skill guidance for the session receiving a Hive exchange wake-up (#206). */
function roleGuidanceFor(kind) {
  if (kind === 'executor') return { skill: EXECUTOR_ROLE_SKILL, pointer: executorRolePointer() }
  if (kind === 'owner') return { skill: OWNER_ROLE_SKILL, pointer: roleSkillPointer('owner') }
  if (kind === 'manager') return { skill: MANAGER_ROLE_SKILL, pointer: roleSkillPointer('manager') }
  return { skill: null, pointer: null }
}

export function exchangeRequestPayload(exchange) {
  const recipientRole = roleGuidanceFor(exchange.targetKind)
  const payload = {
    exchangeId: exchange.exchangeId, requestId: exchange.requestId, spaceId: exchange.spaceId, kind: exchange.kind,
    ticket: exchange.ticket, originTicket: exchange.originTicket, targetTicket: exchange.targetTicket ?? null, fallbackReason: exchange.fallbackReason ?? null, originSessionId: exchange.originSessionId, originLabel: exchange.originLabel,
    targetSessionId: exchange.targetSessionId, targetKind: exchange.targetKind,
    version: exchange.version, evidence: exchange.evidence, contract: exchange.contract, requestedWrites: exchange.requestedWrites,
    message: exchange.message,
    roleSkill: recipientRole.skill, rolePointer: recipientRole.pointer,
    replyHint: '答复时单独输出一行 HIVE-EXCHANGE-REPLY {"exchangeId":"...","answer":"...","verdict":"accepted|rejected|needs-escalation"}；核实契约时可加 contractStatus（accepted|rejected|pending）、contractScope（public-contract|internal-implementation）、contractRef（公开契约依据）、requiresUserDecision（超出主管授权时 true）、evidence；不要合并多个 exchangeId。',
  }
  if (exchange.targetKind === 'executor') {
    payload.roleNote = '执行者交流：只按本单 ' + (exchange.targetTicket ?? exchange.ticket) + ' 与本 exchangeId 核对来件版本和证据，并按 replyHint 回复；不为咨询启动开发；对方未开工、等待资源或已完成，或需范围/契约决定时转询本仓负责人（hive_exchange target=owner）；前一单或其他工单的临时要求不得串入。'
  }
  return payload
}

export function exchangeReplyPayload(exchange, reply, requestId) {
  const { exchangeId } = exchange
  const recipientRole = roleGuidanceFor(exchange.originKind)
  const payload = {
    exchangeId, replyId: reply.replyId, requestId, originRequestId: exchange.requestId, spaceId: exchange.spaceId, ticket: exchange.ticket, originTicket: exchange.originTicket, targetTicket: exchange.targetTicket ?? null,
    question: exchange.message, answer: reply.answer, verdict: reply.verdict, fromSessionId: reply.fromSessionId, toSessionId: reply.toSessionId,
    contract: exchange.contract, version: exchange.version, evidence: reply.evidence, ownerEventSeq: reply.ownerEventSeq,
    roleSkill: recipientRole.skill, rolePointer: recipientRole.pointer,
    replyNote: '只按本 exchangeId 与原请求核对来件版本、证据和结论；前一单或其他工单的临时要求、授权与答复不得串入，不合并多个 exchangeId。',
  }
  return payload
}

function escalationPayload(exchange, { escalationId, reason, targetRole, detail }) {
  return {
    escalationId, exchangeId: exchange.exchangeId, reason, ticket: exchange.ticket, originTicket: exchange.originTicket,
    originSessionId: exchange.originSessionId, targetSessionId: exchange.targetSessionId, targetRole,
    requestedWrites: exchange.requestedWrites, contract: exchange.contract, detail,
    ...(reason === 'contract-dispute'
      ? { adjudicationHint: '若分歧属于主管授权内，单独输出一行 HIVE-EXCHANGE-ADJUDICATION {"exchangeId":"...","adjudicationId":"...","decision":"accepted|rejected|escalate-user","basis":"裁决依据","evidence":[{"command":"...","exitCode":0}]}；超出授权时选择 escalate-user 交用户。不要合并多个 exchangeId。' }
      : {}),
  }
}

export function withoutExchangeDeliveries(events, ledger, queue, sessionId, spaceId) {
  const sent = new Map()
  for (const item of Array.isArray(ledger?.escalations) ? ledger.escalations : []) {
    const row = ledger.exchanges?.[item?.exchangeId]
    const proof = row?.escalation
    if (!row || row.spaceId !== spaceId || row.exchangeId !== item.exchangeId || !item.escalationId
      || proof?.escalationId !== item.escalationId || proof.reason !== item.reason || proof.targetRole !== item.targetRole
      || item.originSessionId !== row.originSessionId || item.ticket !== row.ticket || !item.toSessionId
      || proof.toSessionId !== item.toSessionId || item.targetSessionId !== item.toSessionId
      || proof.delivered !== true || item.delivered !== true || item.status !== 'delivered') continue
    sent.set(`hive:exchange-escalate:${row.exchangeId}`, { target: item.toSessionId,
      text: '[HIVE-EXCHANGE-ESCALATION] ' + JSON.stringify(escalationPayload(row, item)) })
  }
  for (const row of Object.values(ledger?.exchanges ?? {})) {
    if (row?.spaceId !== spaceId || !row?.delivered || row.requestId !== `hive:exchange:${row.exchangeId}`) continue
    if (!row.coalesceBatch) sent.set(row.requestId, { target: row.targetSessionId, text: '[HIVE-EXCHANGE-REQUEST] ' + JSON.stringify(exchangeRequestPayload(row)) })
    const reply = ledger.replies?.[row.exchangeId]
    const id = `hive:exchange-reply:${row.exchangeId}`
    if (reply?.routed === true && reply.replyId === row.replyId && reply.status === 'routed-to-origin' && reply.replyRequestId === id
      && reply.exchangeId === row.exchangeId && reply.spaceId === spaceId && Number.isSafeInteger(reply.ownerEventSeq)
      && reply.toSessionId === row.originSessionId && reply.fromSessionId === row.targetSessionId) {
      sent.set(id, { target: reply.toSessionId, text: '[HIVE-EXCHANGE-REPLY] ' + JSON.stringify(exchangeReplyPayload(row, reply, id)) })
    }
  }
  for (const batch of Object.values(queue?.batches ?? {})) {
    if (batch?.status !== 'delivered' || !Array.isArray(batch.itemIds) || !batch.itemIds.length || batch.requestId !== `hive:coalesce:${batch.batchId}`) continue
    const items = batch.itemIds.map(id => queue.items?.[id])
    if (!items.every(item => item && item.status === 'batched' && item.spaceId === spaceId && item.batchId === batch.batchId && item.toSessionId === batch.toSessionId)) continue
    sent.set(batch.requestId, { target: batch.toSessionId, text: buildCoalescePrompt({ batchId: batch.batchId, items }) })
  }
  return withoutQueuedDeliveries(events, sent, sessionId)
}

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

/** Equivalent file paths and links use one rule: a public contract/spec location, never a source file merely because it has a URL. */
function publicBasisPath(pathname) {
  let decoded = pathname
  try { decoded = decodeURIComponent(pathname) } catch { /* keep raw path */ }
  // Host-rendered source views expose the repository file path after their view marker;
  // strip owner/repository names so a repo literally named "docs" cannot make src code public.
  const hosted = decoded.match(/^\/(?:[^/]+\/){1,2}(?:(?:-\/)?(?:blob|raw)\/)(?:[^/]+\/)+?(.+)$/)
  if (hosted) decoded = hosted[1]
  decoded = decoded.replace(/^\/+/, '')
  return PUBLIC_BASIS_PATTERN.test(decoded)
}

function publicBasisFromUrl(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.hostname.toLowerCase() === 'raw.githubusercontent.com') {
      let decoded = url.pathname
      try { decoded = decodeURIComponent(url.pathname) } catch { /* keep raw path */ }
      const hosted = decoded.match(/^\/[^/]+\/[^/]+\/[^/]+\/(.+)$/)
      return hosted && PUBLIC_BASIS_PATTERN.test(hosted[1]) ? raw : null
    }
    return publicBasisPath(url.pathname) ? raw : null
  } catch { return null }
}

/** An explicit public contract locator already present in ordinary fields; internal source paths and unrelated links never qualify. */
function explicitPublicBasis(value) {
  const text = nonEmpty(value)
  if (text === null) return null
  const urls = [...text.matchAll(URL_IN_TEXT_PATTERN)]
  for (const match of urls) {
    const raw = match[0].replace(/[.,;，；。]+$/, '')
    if (publicBasisFromUrl(raw) !== null) return raw.slice(0, 1000)
  }
  const withoutUrls = text.replace(URL_IN_TEXT_PATTERN, ' ')
  const match = withoutUrls.match(PUBLIC_BASIS_PATTERN)
  return match ? match[0].replace(/[.,;，；。]+$/, '').slice(0, 1000) : null
}

function evidencePublicBasis(evidence) {
  for (const item of Array.isArray(evidence) ? evidence : []) {
    for (const value of [item?.path, item?.command, item?.summary]) {
      const basis = explicitPublicBasis(value)
      if (basis !== null) return basis
    }
  }
  return null
}

function contractPublicBasis(contract, evidence = []) {
  if (!contract) return null
  return explicitPublicBasis(contract.contractRef) ?? explicitPublicBasis(contract.field) ?? explicitPublicBasis(contract.reason) ?? evidencePublicBasis(evidence)
}
function sameTicket(a, b) {
  return sameTicketReference(a, b)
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

export function createExchangeService({ ctx, store, stateDir, coalesce = null, executionStore, intakeStore = null, consult = null, assertSpaceActive = null, ownerHandoverStore = null, managerHandoverStore = null }) {
  if (!executionStore || typeof executionStore.list !== 'function') throw new Error('exchange requires the execution store')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const ledgerPath = path.join(stateDir, 'exchanges.json')
  let epoch = 0
  function assertCurrentEpoch(opEpoch) {
    if (opEpoch !== epoch) throw new ExchangeError('CLEARED', 'Hive 数据已清除，取消清理前排队的交流操作。')
  }
  let ledger = fs.existsSync(ledgerPath)
    ? validateLedger(JSON.parse(fs.readFileSync(ledgerPath, 'utf8')))
    : { version: 1, exchanges: {}, replies: {}, escalations: [], orphanReplies: [] }
  if (!Array.isArray(ledger.adjudications)) ledger.adjudications = []
  if (!fs.existsSync(ledgerPath)) persist()

  function persist() {
    const temp = `${ledgerPath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, ledgerPath)
  }

  let tail = Promise.resolve()
  function enqueue(work) {
    const opEpoch = epoch
    const run = tail.then(() => {
      assertCurrentEpoch(opEpoch)
      return work(opEpoch)
    }, () => {
      assertCurrentEpoch(opEpoch)
      return work(opEpoch)
    })
    tail = run.then(() => undefined, () => undefined)
    return run
  }
  function schedule(work) {
    enqueue(work).catch(error => {
      if (error?.code === 'CLEARED') return
      ctx.logger.warn(`dsh-ghost-hive exchange: ${error?.stack ?? error}`)
    })
  }

  function spaceById(spaceId) {
    const space = store.getSpace(spaceId)
    if (!space) throw new ExchangeError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
    return space
  }

  function assertSpaceCanExchange(space) {
    if (spaceLifecycleOf(space) !== 'active' || (typeof assertSpaceActive === 'function' && assertSpaceActive(space.id) !== true)) {
      throw new ExchangeError('SPACE_INACTIVE', `空间「${space.name}」未处于 active 状态或 Hive 生命周期门禁未开放，拒绝发起联调或转询。`)
    }
  }

  function allExecutions(space) {
    return executionStore.list().filter(record => record.spaceId === space.id)
  }

  function executionWorkspaceId(record) {
    if (!record) return null
    const own = (record.sessions ?? []).find(entry => entry?.sessionId === record.sessionId)?.workspaceId
    return own ?? record.sessions?.at(-1)?.workspaceId ?? null
  }

  function workspacesForSession(sessionId) {
    return ctx.workspaceRegistry.list().filter(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId))
  }

  function belongsToSpace(space, workspace, sessionId) {
    const executions = allExecutions(space)
    const involved = executions.filter(record => record.sessionId === sessionId
      || (record.sessions ?? []).some(entry => entry?.sessionId === sessionId))
    for (const record of involved) {
      if (!record.worktreePath) continue
      const entries = (record.sessions ?? []).filter(entry => entry?.sessionId === sessionId)
      const expectedIds = entries.map(entry => entry?.workspaceId).filter(Boolean)
      if (expectedIds.length > 0 && !expectedIds.includes(workspace.id)) continue
      try { assertExecutionWorkspace(ctx.workspaceRegistry, workspace, record.worktreePath); return true } catch { /* try another recorded worktree */ }
    }
    const repos = allSpaceRepos(space)
    const owner = repos.find(repo => repo.owner?.sessionId === sessionId)
    if (owner) return owner.workspaceId === workspace.id && matchesBinding(ctx.workspaceRegistry, workspace, owner)
    const managerId = currentManagerSessionId({ store, intakeStore, space })
    if (managerId === sessionId) {
      const coord = space.multiRepoMode ? space.coordinationRepo : space.repo
      if (coord?.workspaceId === workspace.id) return matchesBinding(ctx.workspaceRegistry, workspace, coord)
    }
    return repos.some(repo => repo.workspaceId === workspace.id && matchesBinding(ctx.workspaceRegistry, workspace, repo))
  }

  function matchesExecutionDirectory(item, sessionId, worktreePath) {
    const directory = workspaceDirectory(ctx.workspaceRegistry, item)
    if (!ownsDirectory(directory, worktreePath)) return false
    if (directory === worktreePath) return true
    const live = ctx.get?.('sessions')?.get?.(sessionId) ?? ctx.sessions?.get?.(sessionId)
    const workingDirectory = ctx.get?.('workingDirectory') ?? ctx.workingDirectory
    return Boolean(live && workingDirectory?.get(live) === worktreePath)
  }

  /** Pick one live workspace of this session, optionally constrained by recorded workspace id and worktree path. */
  function sessionWorkspace(space, sessionId, { workspaceId = null, worktreePath = null } = {}) {
    if (!sessionId) throw new ExchangeError('INVALID_SOURCE', '缺少原生调用会话身份，无法确认来源工作区。')
    const all = workspacesForSession(sessionId)
    if (all.length === 0) throw new ExchangeError('UNKNOWN_SOURCE_WORKSPACE', `发起会话未登记在任何原生工作区：${sessionId}`)
    let candidates = all
    if (workspaceId) candidates = candidates.filter(item => item.id === workspaceId)
    if (worktreePath) {
      candidates = candidates.filter(item => matchesExecutionDirectory(item, sessionId, worktreePath))
    }
    const workspace = candidates.find(item => belongsToSpace(space, item, sessionId))
    if (!workspace) {
      throw new ExchangeError('SOURCE_WORKSPACE_MISMATCH', `发起会话所属工作区不属于空间「${space.name}」或其登记工作树：${sessionId}`)
    }
    return workspace
  }

  function sourceInfo(space, fromSessionId, inputTicket = null) {
    const roles = describeSessionRoles({ store, executionStore, intakeStore, ownerHandoverStore, managerHandoverStore, space, sessionId: fromSessionId })
    if (roles.current.length === 0 && roles.retired.length > 0) {
      throw new ExchangeError('ROLE_RETIRED', `会话 ${fromSessionId} 的原角色已交接，不再以原角色接受或发起新业务交流。`)
    }
    const bindings = allExecutions(space).filter(record => record.sessionId === fromSessionId)
    const active = bindings.filter(isActiveTicketExecution)
    const executions = active.length ? active : bindings
    if (executions.length > 0) {
      const provided = nonEmpty(inputTicket)
      let execution = null
      if (provided !== null) {
        const ref = ticketRef(provided)
        if (ref === null) throw new ExchangeError('INVALID_TICKET', `必须提供完整工单引用 owner/repo#N、host/owner/repo#N 或 Issue URL：${provided}`)
        execution = executions.find(record => recordMatchesTicket(record, ref)) ?? null
        if (!execution) {
          throw new ExchangeError('TICKET_MISMATCH', `发起执行者当前绑定工单 ${executions.map(ticketOfExecution).join('、')}，不能以 ${provided} 发起交流。`)
        }
      } else {
        if (executions.length > 1) {
          throw new ExchangeError('TICKET_REQUIRED', `会话同时负责多张工单（${executions.map(ticketOfExecution).join('、')}），发起交流必须显式提供本次工单 ticket。`)
        }
        execution = executions[0]
      }
      const workspace = sessionWorkspace(space, fromSessionId, { workspaceId: executionWorkspaceId(execution), worktreePath: execution.worktreePath })
      return { kind: 'executor', sessionId: fromSessionId, ticket: ticketOfExecution(execution), repoKey: execution.repoKey, worktreePath: execution.worktreePath, workspaceId: workspace.id, ownerId: null }
    }
    const ownerRepo = allSpaceRepos(space).find(repo => repo.owner?.sessionId === fromSessionId) ?? null
    if (ownerRepo) {
      const workspace = sessionWorkspace(space, fromSessionId, { workspaceId: ownerRepo.workspaceId })
      return { kind: 'owner', sessionId: fromSessionId, ticket: null, repoKey: repositoryKey(ownerRepo), worktreePath: null, workspaceId: workspace.id, ownerId: ownerRepo.owner.id }
    }
    if (roles.current.some(role => role.kind === 'manager')) {
      const coord = space.multiRepoMode ? space.coordinationRepo : space.repo
      const workspace = sessionWorkspace(space, fromSessionId, { workspaceId: coordinationWorkspaceIdOf(space) })
      if (!coord) throw new ExchangeError('SOURCE_WORKSPACE_MISMATCH', '空间缺少协调工作区，拒绝以主管身份交流。')
      return { kind: 'manager', sessionId: fromSessionId, ticket: null, repoKey: null, worktreePath: null, workspaceId: workspace.id, ownerId: null }
    }
    const workspace = sessionWorkspace(space, fromSessionId)
    return { kind: 'member', sessionId: fromSessionId, ticket: null, repoKey: null, worktreePath: null, workspaceId: workspace.id, ownerId: null }
  }

  // A delayed reply stays tied to its original ticket. A formally reassigned role always wins.
  function replyOrigin(space, exchange) {
    const current = resolveExchangeOriginSession({ store, executionStore, intakeStore, space, exchange })
    if (current || exchange.originKind !== 'executor') return current
    const ref = ticketRef(exchange.originTicket)
    if (!ref) return null
    const records = allExecutions(space)
    const previous = records.find(item => recordMatchesTicket(item, ref))
    if (!previous || previous.status !== 'settled' || previous.seats?.at(-1)?.status !== 'released'
      || previous.originalSessionId !== exchange.originSessionId || previous.repoKey !== exchange.originRepoKey) return null
    const active = records.filter(item => item.sessionId === exchange.originSessionId && isActiveTicketExecution(item))
    if (active.length !== 1 || active[0].repoKey !== previous.repoKey) return null
    const next = active[0]
    try {
      assertTargetLive(space, next.sessionId, next.worktreePath, '执行者', executionWorkspaceId(next))
      return next.sessionId
    } catch { return null }
  }

  function findTargetExecution(space, exchange) {
    const executions = allExecutions(space).filter(record => record.sessionId === exchange.targetSessionId)
    const ref = ticketRef(exchange.targetTicket ?? exchange.ticket)
    if (ref !== null) return executions.find(record => recordMatchesTicket(record, ref)) ?? null
    return executions.length === 1 ? executions[0] : null
  }

  /** Re-verify a target session through live workspace membership before any send, so a stale record never routes into another space. */
  function assertTargetLive(space, sessionId, worktreePath, label, expectedWorkspaceId = null) {
    if (!sessionId) throw new ExchangeError('TARGET_SESSION_UNAVAILABLE', `${label}会话未登记。`)
    const all = workspacesForSession(sessionId)
    if (all.length === 0) throw new ExchangeError('TARGET_SESSION_UNAVAILABLE', `${label}会话 ${sessionId} 未登记在任何原生工作区；记录可能已过期，拒绝投递。`)
    let candidates = all
    if (expectedWorkspaceId) candidates = candidates.filter(item => item.id === expectedWorkspaceId)
    if (worktreePath) {
      candidates = candidates.filter(item => matchesExecutionDirectory(item, sessionId, worktreePath))
    }
    const workspace = candidates.find(item => belongsToSpace(space, item, sessionId))
    if (!workspace) {
      throw new ExchangeError('TARGET_SESSION_UNAVAILABLE', `${label}会话 ${sessionId} 不在登记的工作树/工作区${worktreePath ? ` ${worktreePath}` : ''}中；拒绝投递。`)
    }
    return workspace
  }

  function retiredExecutionMatches(space, sessionId, ref) {
    return allExecutions(space).some(record => record.sessionId !== sessionId
      && ((record.sessions ?? []).some(entry => entry?.sessionId === sessionId) || (record.handovers ?? []).some(entry => entry?.fromSessionId === sessionId))
      && recordMatchesTicket(record, ref))
  }

  function findIntakeForTicket(space, ref) {
    if (intakeStore === null || typeof intakeStore.listTakeovers !== 'function') return null
    return intakeStore.listTakeovers().find(item => item.spaceId === space.id && recordMatchesTicket(item, ref)) ?? null
  }

  function boundRepoForTicket(space, ref) {
    // Strict host + owner + repo identity: never fall back to an owner/repo short-name match on another host.
    return allSpaceRepos(space).find(item =>
      String(item.remote?.host ?? 'github.com').toLowerCase() === (ref.host ?? 'github.com').toLowerCase()
      && String(item.remote?.owner ?? '').toLowerCase() === ref.owner.toLowerCase()
      && String(item.remote?.repo ?? '').toLowerCase() === ref.repo.toLowerCase()) ?? null
  }

  /** Pure target planning: never creates sessions, never writes files or ledgers. */
  function planOwnerForRepo(space, repo, { targetTicket, fallbackReason = null }) {
    if (!repo.owner?.id) throw new ExchangeError('OWNER_NOT_CONFIGURED', `仓库 ${repo.displayName ?? repo.repoName} 未配置负责人（owner 为空），无法转询。`)
    const key = repositoryKey(repo)
    const ownerSessionId = repo.owner.sessionId ?? null
    const base = { kind: 'owner', sessionId: ownerSessionId, ticket: null, targetTicket, fallbackReason, repoKey: key, repositoryKey: key, worktreePath: null, ownerId: repo.owner.id, workspaceId: repo.workspaceId }
    if (!ownerSessionId) return { ...base, pendingEnsure: true }
    const inWorkspace = ctx.workspaceRegistry.get(repo.workspaceId)?.sessionIds?.includes(ownerSessionId) === true
    if (inWorkspace) {
      try {
        assertTargetLive(space, ownerSessionId, null, '负责人', repo.workspaceId)
        return { ...base, pendingEnsure: false }
      } catch {
        // Resolve again through the owner service before sending.
      }
    }
    return { ...base, pendingEnsure: true }
  }

  function planTarget(space, target, repository, ticketInput = null) {
    const text = nonEmpty(target)
    if (text === null) throw new ExchangeError('TARGET_REQUIRED', '必须指定接收方：执行者会话 ID、工单引用 owner/repo#N、负责人仓库，或 manager/owner。')
    const inputRef = ticketInput === null ? null : ticketRef(ticketInput)
    const fresh = store.getSpace(space.id) ?? space
    const managerId = currentManagerSessionId({ store, intakeStore, space, ticket: ticketInput })
    if (text === 'manager' || text === 'space-manager' || (managerId !== null && text === managerId)) {
      if (managerId === null) throw new ExchangeError('TARGET_SESSION_UNAVAILABLE', `空间「${space.name}」尚未登记当前项目主管会话。`)
      const coord = space.multiRepoMode ? space.coordinationRepo : space.repo
      if (!coord?.workspaceId) throw new ExchangeError('TARGET_SESSION_UNAVAILABLE', '空间缺少协调工作区，无法投递给项目主管。')
      assertTargetLive(space, managerId, null, '主管', coord.workspaceId)
      return { kind: 'manager', sessionId: managerId, ticket: null, repoKey: null, worktreePath: null, ownerId: null, workspaceId: coord.workspaceId }
    }
    const executions = allExecutions(space).filter(record => typeof record.sessionId === 'string' && record.sessionId !== '')
    const bySession = executions.filter(record => record.sessionId === text)
    const targetRoles = describeSessionRoles({ store, executionStore, intakeStore, ownerHandoverStore, managerHandoverStore, space, sessionId: text })
    if (targetRoles.current.length === 0 && targetRoles.retired.length > 0) {
      throw new ExchangeError('TARGET_ROLE_RETIRED', `会话 ${text} 的原角色已交接，请按仓库或完整工单引用联系当前责任人。`)
    }
    if (bySession.length > 0) {
      if (inputRef !== null && retiredExecutionMatches(space, text, inputRef)) {
        throw new ExchangeError('TARGET_ROLE_RETIRED', `会话 ${text} 已卸任工单 ${inputRef.text}，不能把该工单的新业务投给仅剩其他角色的旧会话。`)
      }
      let execution = inputRef !== null ? (bySession.find(record => recordMatchesTicket(record, inputRef)) ?? null) : null
      if (execution === null) {
        if (bySession.length > 1) throw new ExchangeError('TICKET_REQUIRED', `接收会话 ${text} 同时负责多张工单（${bySession.map(ticketOfExecution).join('、')}），按会话寻址时必须提交通知工单 ticket。`)
        execution = bySession[0]
      }
      assertTargetLive(space, execution.sessionId, execution.worktreePath, '执行者', executionWorkspaceId(execution))
      return { kind: 'executor', sessionId: execution.sessionId, ticket: ticketOfExecution(execution), repoKey: execution.repoKey, worktreePath: execution.worktreePath, ownerId: null, workspaceId: executionWorkspaceId(execution) }
    }
    const repos = allSpaceRepos(fresh)
    const ownerBySession = repos.find(repo => repo.owner?.sessionId === text)
    if (ownerBySession) {
      assertTargetLive(space, ownerBySession.owner.sessionId, null, '负责人', ownerBySession.workspaceId)
      return { kind: 'owner', sessionId: ownerBySession.owner.sessionId, ticket: null, repoKey: repositoryKey(ownerBySession), worktreePath: null, ownerId: ownerBySession.owner.id, workspaceId: ownerBySession.workspaceId }
    }
    const ref = parseTicketReference(text)
    if (ref !== null) {
      const boundRepo = boundRepoForTicket(space, ref)
      if (!boundRepo) throw new ExchangeError('TARGET_NOT_FOUND', `空间「${space.name}」未绑定工单 ${ref.text} 所属仓库 ${ref.host}/${ref.owner}/${ref.repo}。`)
      const repoKey = repositoryKey(boundRepo)
      const ticketRecords = allExecutions(space).filter(record => recordMatchesTicket(record, ref) && (!record.repoKey || record.repoKey === repoKey))
      const targetTicket = ref.text
      const candidates = ticketRecords.filter(isActiveTicketExecution).slice().reverse()
      for (const candidate of candidates) {
        try {
          assertTargetLive(space, candidate.sessionId, candidate.worktreePath, '执行者', executionWorkspaceId(candidate))
          return { kind: 'executor', sessionId: candidate.sessionId, ticket: ticketOfExecution(candidate), targetTicket, repoKey: candidate.repoKey ?? repoKey, worktreePath: candidate.worktreePath, ownerId: null, fallbackReason: null, pendingEnsure: false }
        } catch {
          // Stale or mismatched executor binding: keep checking other candidates, otherwise fall back to owner.
        }
      }
      const fallbackReason = classifyTicketState(ticketRecords, findIntakeForTicket(space, ref)) ?? 'waiting-resource'
      return planOwnerForRepo(space, boundRepo, { targetTicket, fallbackReason })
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
      assertTargetLive(space, repo.owner.sessionId, null, '负责人', repo.workspaceId)
      return { kind: 'owner', sessionId: repo.owner.sessionId, ticket: null, repoKey: repositoryKey(repo), worktreePath: null, ownerId: repo.owner.id, workspaceId: repo.workspaceId }
    }
    throw new ExchangeError('TARGET_NOT_FOUND', `在空间「${space.name}」中找不到接收方：${text}`)
  }

  /** Side-effecting step: only called after every pure parameter, ticket and idempotency check has passed. */
  async function materializeTarget(spaceId, plan) {
    const clean = { ...plan }
    delete clean.pendingEnsure
    delete clean.repositoryKey
    if (!plan.pendingEnsure) return clean
    if (!consult || typeof consult.ensureOwnerForRepo !== 'function') {
      throw new ExchangeError('OWNER_SESSION_UNAVAILABLE', '负责人会话尚未建立且当前未接入负责人会话服务，无法转询。')
    }
    const repoKey = plan.repositoryKey
    let ownerSessionId = plan.sessionId ?? null
    try {
      const ensured = await consult.ensureOwnerForRepo({ spaceId, repository: repoKey })
      ownerSessionId = ensured?.ownerSessionId ?? ownerSessionId
    } catch (error) {
      throw new ExchangeError(error?.code ?? 'OWNER_SESSION_UNAVAILABLE', error?.message ?? String(error))
    }
    const freshSpace = spaceById(spaceId)
    const ownerRepo = allSpaceRepos(freshSpace).find(item => repositoryKey(item) === repoKey)
    if (!ownerRepo?.owner?.id) throw new ExchangeError('OWNER_NOT_CONFIGURED', '目标仓库未配置负责人，无法转询。')
    ownerSessionId = ownerRepo.owner?.sessionId ?? ownerSessionId
    if (!ownerSessionId) throw new ExchangeError('OWNER_SESSION_UNAVAILABLE', `仓库 ${ownerRepo.displayName ?? ownerRepo.repoName} 的负责人会话不可用，无法转询。`)
    assertTargetLive(freshSpace, ownerSessionId, null, '负责人')
    return { ...clean, sessionId: ownerSessionId, ownerId: ownerRepo.owner.id, workspaceId: ownerRepo.workspaceId }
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

  function sameContractPayload(a, b) {
    const strip = c => c == null ? null : JSON.stringify({ field: c.field ?? null, from: c.from ?? null, to: c.to ?? null, reason: c.reason ?? null, originalTicket: c.originalTicket ?? null, changesRequirements: c.changesRequirements === true, requiresUserDecision: c.requiresUserDecision === true })
    return strip(a) === strip(b)
  }

  function normalizeContract(input, { ticket, originTicket, evidence = [] }) {
    if (input === undefined || input === null) return null
    if (typeof input !== 'object' || Array.isArray(input)) throw new ExchangeError('INVALID_CONTRACT', 'contractChange 必须是对象。')
    const field = nonEmpty(input.field)
    const to = nonEmpty(input.to)
    if (field === null || to === null) throw new ExchangeError('INVALID_CONTRACT', 'contractChange 需要 field 与 to。')
    const scope = input.scope === undefined || input.scope === null ? 'public-contract' : nonEmpty(input.scope)
    if (!CONTRACT_SCOPES.has(scope)) throw new ExchangeError('INVALID_CONTRACT', `contractChange.scope 只能是 public-contract 或 internal-implementation：${input.scope}`)
    const originalTicket = nonEmpty(input.originalTicket) ?? ticket
    if (originTicket !== null && !sameTicket(originalTicket, originTicket)) {
      throw new ExchangeError('CONTRACT_ORIGIN_MISMATCH', `契约变更必须追溯到发起执行者自己的原单 ${originTicket}，不能记为 ${originalTicket}。`)
    }
    if (!sameTicket(originalTicket, ticket)) {
      throw new ExchangeError('CONTRACT_ORIGIN_MISMATCH', `契约变更的原单 ${originalTicket} 与本次工单 ${ticket} 不一致。`)
    }
    const reason = nonEmpty(input.reason)?.slice(0, 2000) ?? null
    const explicitRef = explicitPublicBasis(input.contractRef)
    return {
      field: field.slice(0, 200), from: input.from === undefined ? null : input.from, to: to.slice(0, 2000),
      reason, originalTicket,
      contractRef: explicitRef ?? explicitPublicBasis(field) ?? explicitPublicBasis(reason) ?? evidencePublicBasis(evidence),
      scope, changesRequirements: input.changesRequirements === true, requiresUserDecision: input.requiresUserDecision === true,
      status: scope === 'internal-implementation' ? 'implementation-only' : 'pending',
      recorded: false, verifiedBy: null, resolvedBy: null, resolvedByRole: null,
      recordedAt: new Date().toISOString(), resolvedAt: null, trace: null,
    }
  }

  function normalizedWrites(input) {
    if (input.requestedWrites === undefined) return []
    if (!Array.isArray(input.requestedWrites)) throw new ExchangeError('INVALID_WRITE_SCOPE', 'requestedWrites 必须是路径数组。')
    return input.requestedWrites.map(nonEmpty).filter(Boolean).slice(0, 50)
  }

  function recordIntakeActivity(exchange, type, detail = {}) {
    if (intakeStore === null || typeof intakeStore.recordActivity !== 'function') return null
    const ref = ticketRef(exchange.contract?.originalTicket ?? exchange.originTicket ?? exchange.ticket)
    if (ref === null) return null
    const repo = allSpaceRepos(spaceById(exchange.spaceId)).find(item => String(item.remote?.owner ?? '').toLowerCase() === ref.owner.toLowerCase() && String(item.remote?.repo ?? '').toLowerCase() === ref.repo.toLowerCase())
    const repoKey = repo ? repositoryKey(repo) : `github.com/${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}`
    try {
      const result = intakeStore.recordActivity({ repoKey, number: ref.number, type, sessionId: exchange.originSessionId, detail: { exchangeId: exchange.exchangeId, ...detail } })
      return result?.found ? 'intake-activity' : 'intake-not-found'
    } catch (error) {
      return `intake-error:${String(error?.message ?? error).slice(0, 200)}`
    }
  }

  function traceContract(exchange, type, extra = {}) {
    const contract = exchange.contract
    if (contract === null || intakeStore === null || typeof intakeStore.recordActivity !== 'function') return
    const outcome = recordIntakeActivity(exchange, type, {
      field: contract.field, from: contract.from, to: contract.to, status: contract.status,
      originalTicket: contract.originalTicket, contractRef: contract.contractRef ?? null, scope: contract.scope, resolvedBy: contract.resolvedBy ?? null, ...extra,
    })
    if (outcome !== null) contract.trace = outcome
  }

  /** Record once, when a public contract is actually handled. Owner-classified implementation notes never receive this event. */
  function traceRecordedOnce(exchange) {
    const contract = exchange.contract
    if (contract === null || contract.scope !== 'public-contract' || contract.recorded === true) return
    traceContract(exchange, 'exchange-contract-change-recorded')
    if (contract.trace === 'intake-activity') contract.recorded = true
  }

  function nativeInboxHasRequest(sessionId, requestId) {
    const live = ctx.sessions.get(sessionId)
    const events = typeof live?.snapshotEvents === 'function' ? live.snapshotEvents() : []
    return events.some(event =>
      (event.type === 'user/message' && event.data?.source?.rpcId === requestId) ||
      (event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) && event.data.inserted.some(message => message?.source?.rpcId === requestId)),
    )
  }

  function assertDeliveryTarget(exchangeRecord, sessionId) {
    const space = spaceById(exchangeRecord.spaceId)
    if (exchangeRecord.targetKind === 'executor') {
      const execution = findTargetExecution(space, exchangeRecord)
      if (!execution) throw new ExchangeError('TARGET_SESSION_UNAVAILABLE', `原执行者 ${sessionId} 已不再负责工单 ${exchangeRecord.targetTicket ?? exchangeRecord.ticket}；拒绝投递。`)
      assertTargetLive(space, sessionId, execution.worktreePath, '执行者', executionWorkspaceId(execution))
    } else if (exchangeRecord.targetKind === 'owner') {
      const repo = allSpaceRepos(space).find(item => repositoryKey(item) === exchangeRecord.targetRepoKey)
      if (!repo || repo.owner?.sessionId !== sessionId) throw new ExchangeError('TARGET_ROLE_RETIRED', `原负责人会话 ${sessionId} 已卸任；拒绝投递。`)
      assertTargetLive(space, sessionId, null, '负责人', repo.workspaceId)
    } else if (exchangeRecord.targetKind === 'manager') {
      if (currentManagerSessionId({ store, intakeStore, space, ticket: exchangeRecord.ticket }) !== sessionId) throw new ExchangeError('TARGET_ROLE_RETIRED', `原主管会话 ${sessionId} 已卸任；拒绝投递。`)
      const coord = space.multiRepoMode ? space.coordinationRepo : space.repo
      assertTargetLive(space, sessionId, null, '主管', coord?.workspaceId ?? null)
    } else {
      assertTargetLive(space, sessionId, null, '接收方')
    }
  }

  async function deliver(requestId, sessionId, marker, payload) {
    if (payload !== null && typeof payload === 'object' && typeof payload.exchangeId === 'string' && payload.targetSessionId === sessionId) {
      const exchangeRecord = ledger.exchanges[payload.exchangeId] ?? null
      if (exchangeRecord) assertDeliveryTarget(exchangeRecord, sessionId)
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
      const evidence = await findRequestEvidence({
        liveSession: ctx.sessions?.get?.(sessionId) ?? null,
        sessionController: ctx.sessionController,
        sessionId,
        requestId,
      })
      if (evidence.found || nativeInboxHasRequest(sessionId, requestId)) return { accepted: true, delivered: true, status: 'delivered', note: 'confirmed via durable inbox events after prompt error', error: null }
      return { accepted: false, delivered: false, status: 'delivery-unknown', note: null, error: String(error?.message ?? error) }
    }
  }

  /** Escalations only go to a recorded coordination main session that still lives in the coordination workspace; otherwise stay recorded-only. */
  function escalationTarget(space, exchange) {
    const sessionId = currentManagerSessionId({ store, intakeStore, space, ticket: exchange.originTicket ?? exchange.ticket })
    if (!sessionId) return null
    const coordinationWorkspaceId = coordinationWorkspaceIdOf(space)
    if (!coordinationWorkspaceId) return null
    const coordinationRepo = space.multiRepoMode ? space.coordinationRepo : space.repo
    const workspace = ctx.workspaceRegistry.get(coordinationWorkspaceId)
    if (matchesBinding(ctx.workspaceRegistry, workspace, coordinationRepo) && workspace.sessionIds.includes(sessionId)) {
      return { sessionId, role: 'space-manager' }
    }
    return null
  }

  function sessionLiveInSpace(space, sessionId) {
    if (!sessionId) return false
    return workspacesForSession(sessionId).some(item => belongsToSpace(space, item, sessionId))
  }

  async function escalateLocked(exchange, reason, detail = {}, options = {}) {
    const space = spaceById(exchange.spaceId)
    const disposition = options.disposition ?? 'manager'
    const target = disposition === 'user' ? null : escalationTarget(space, exchange)
    const escalationId = `escalation-${randomUUID()}`
    const targetRole = disposition === 'user' ? 'user' : (target?.role ?? null)
    const status = disposition === 'user' ? 'awaiting-user' : (target ? 'queued' : 'recorded-only')
    const record = {
      escalationId, exchangeId: exchange.exchangeId, reason, ticket: exchange.ticket, originTicket: exchange.originTicket,
      originSessionId: exchange.originSessionId, targetSessionId: target?.sessionId ?? null, targetRole, disposition,
      toSessionId: target?.sessionId ?? null, delivered: false, status,
      detail, createdAt: new Date().toISOString(),
    }
    ledger.escalations.push(record)
    exchange.escalation = { reason, escalationId, toSessionId: target?.sessionId ?? null, targetSessionId: target?.sessionId ?? null, targetRole, disposition, delivered: false, status: record.status, at: record.createdAt }
    exchange.status = disposition === 'user' ? 'awaiting-user' : 'escalated'
    persist()
    if (target) {
      const requestId = `hive:exchange-escalate:${exchange.exchangeId}`
      const outcome = await deliver(requestId, target.sessionId, '[HIVE-EXCHANGE-ESCALATION]', escalationPayload(exchange, record))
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

  function escalateToUserLocked(exchange, reason, detail = {}) {
    return escalateLocked(exchange, reason, detail, { disposition: 'user' })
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
    if (!record || !refMatchesRecordHost(ref, record)) throw new ExchangeError('TICKET_NOT_TAKEN_OVER', `工单 ${provided} 未被本空间接管（或 host 与登记仓库不一致），不能由非执行者发起交流或标记契约。`)
    if (source.kind === 'owner' && source.repoKey !== null && record.repoKey !== undefined && record.repoKey !== source.repoKey) {
      throw new ExchangeError('TICKET_REPOSITORY_MISMATCH', `负责人身份属于 ${source.repoKey}，不能替工单 ${provided}（${record.repoKey}）发起交流。`)
    }
    return ref.text
  }

  /** Only a request confirmed inside the current native target (live or durable log/queue, never by the ledger flag alone) may update the ticket. */
  async function verifyRequestDeliveredToTarget(exchange, signal) {
    if (exchange.escalation !== null && !exchange.dispute) return false
    if (exchange.delivered !== true || exchange.status === 'delivery-unverified') return false
    const requestId = exchange.coalesceBatch?.delivered === true ? exchange.coalesceBatch.requestId : exchange.requestId
    try {
      if (nativeInboxHasRequest(exchange.targetSessionId, requestId)) return true
    } catch { /* fall through to durable probe */ }
    const evidence = await findRequestEvidence({
      liveSession: ctx.sessions?.get?.(exchange.targetSessionId) ?? null,
      sessionController: ctx.sessionController,
      sessionId: exchange.targetSessionId,
      requestId,
      signal,
    })
    return evidence.found === true
  }

  function shouldBatch(record) {
    return !record.scopeAdjustment && !record.contract && !record.requestedWrites.length && ['integration', 'consult'].includes(record.kind)
      && !record.lastAttemptSessionId && coalesce?.shouldQueue('exchange', record.exchangeId, record.targetSessionId)
  }

  async function deliverViaCoalesce(exchange) {
    const targetWorkspace = ctx.workspaceRegistry?.list?.().find(w => Array.isArray(w.sessionIds) && w.sessionIds.includes(exchange.targetSessionId))
    const submitted = await coalesce.submit({
      kind: 'exchange', id: exchange.exchangeId, exchangeId: exchange.exchangeId, exchangeKind: exchange.kind,
      toSessionId: exchange.targetSessionId, fromSessionId: exchange.originSessionId, fromLabel: exchange.originLabel,
      ticket: exchange.ticket, message: exchange.message, spaceId: exchange.spaceId,
      repositoryWorkspaceId: targetWorkspace?.id ?? null,
      context: { version: exchange.version, evidence: exchange.evidence, targetTicket: exchange.targetTicket, fallbackReason: exchange.fallbackReason, ...roleGuidanceFor(exchange.targetKind) },
    })
    exchange.status = submitted.status === 'queued' ? 'coalesce-queued' : submitted.status
    exchange.delivered = false
    persist()
    return { accepted: true, delivered: false, status: exchange.status }
  }

  function markCoalescedDelivery(exchangeId, info) {
    const record = ledger.exchanges[exchangeId]
    if (!record || record.escalation !== null || !info?.batchId) return false
    record.delivered = true
    record.status = 'delivered-to-target'
    record.coalesceBatch = { batchId: info.batchId, requestId: info.requestId ?? null, delivered: true, deliveredAt: info.deliveredAt ?? new Date().toISOString() }
    record.deliveryError = null
    persist()
    return true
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
    assertSpaceCanExchange(space)
    // 1. Pure parameter validation (before any target resolution that could create an owner session).
    const message = nonEmpty(input.message)
    if (message === null || message.length > MAX_MESSAGE_CHARS) throw new ExchangeError('INVALID_MESSAGE', `message 不能为空且不超过 ${MAX_MESSAGE_CHARS} 个字符。`)
    const kind = nonEmpty(input.kind) ?? 'consult'
    if (!REQUEST_KINDS.has(kind)) throw new ExchangeError('INVALID_KIND', `不支持的交流类型：${kind}`)
    const requestedWrites = normalizedWrites(input)
    // 2. Pure source/ticket/target planning and idempotency/conflict checks: zero session creation, zero writes.
    const source = sourceInfo(space, nonEmpty(input.fromSessionId), nonEmpty(input.ticket))
    const explicitTicket = nonEmpty(input.ticket)
    const validated = explicitTicket ? resolveTicket(space, source, explicitTicket) : null
    const plan = planTarget(space, input.target, input.repository, input.ticket ?? null)
    if ((plan.sessionId !== null && plan.sessionId === source.sessionId) || (plan.pendingEnsure && source.kind === 'owner' && source.repoKey === plan.repoKey)) {
      throw new ExchangeError('SELF_EXCHANGE', '不能向自己的会话发起联调交流。')
    }
    const ticketText = validated ?? resolveTicket(space, source, source.kind === 'executor' ? null : plan.targetTicket ?? null)
    const ticket = ticketRef(ticketText).text
    const exchangeId = nonEmpty(input.exchangeId) ?? `exchange-${randomUUID()}`
    const version = normalizeVersion(input.version, source)
    const evidence = normalizeEvidence(input.evidence)
    const contract = normalizeContract(input.contractChange, { ticket, originTicket: source.ticket, evidence })
    const existing = ledger.exchanges[exchangeId]
    if (existing !== undefined) {
      const plannedSessionId = plan.sessionId ?? (plan.kind === 'owner' && existing.targetKind === 'owner' && plan.repoKey === existing.targetRepoKey ? existing.targetSessionId : plan.sessionId)
      if (existing.spaceId !== space.id || existing.originSessionId !== source.sessionId || existing.targetSessionId !== plannedSessionId || existing.ticket !== ticket || existing.message !== message
        || existing.targetKind !== plan.kind || existing.targetRepoKey !== plan.repoKey
        || (existing.targetTicket ?? null) !== (plan.targetTicket ?? plan.ticket ?? null)
        || existing.kind !== kind || JSON.stringify(existing.version) !== JSON.stringify(version) || !sameContractPayload(existing.contract, contract)) {
        throw new ExchangeError('EXCHANGE_CONFLICT', `交流 ID ${exchangeId} 已被其他来源、接收方、工单、种类、内容、版本或契约占用。`)
      }
      if (JSON.stringify(existing.evidence) !== JSON.stringify(evidence) || JSON.stringify(existing.requestedWrites) !== JSON.stringify(requestedWrites)) {
        throw new ExchangeError('EXCHANGE_CONFLICT', `交流 ID ${exchangeId} 已存在但证据或写范围不同；请换用新的 exchangeId。`)
      }

    }
    if (kind === 'contract-change' && contract === null) throw new ExchangeError('CONTRACT_REQUIRED', 'contract-change 类型必须提供 contractChange。')
    if (existing !== undefined && (existing.delivered === true || existing.escalation !== null)) return { ...summary(existing), duplicate: true, retried: false }
    // 3. Side-effecting materialization (may create/reuse the target owner session) only after all checks pass.
    const target = await materializeTarget(space.id, plan)
    const liveSpace = spaceById(space.id)
    assertSpaceCanExchange(liveSpace)
    const liveSource = sourceInfo(liveSpace, source.sessionId, input.ticket ?? null)
    if (liveSource.kind !== source.kind || liveSource.ticket !== source.ticket || liveSource.repoKey !== source.repoKey) {
      throw new ExchangeError('ROLE_RETIRED', '目标解析期间发起角色或工单发生变化，取消投递。')
    }
    if (target.sessionId === source.sessionId) throw new ExchangeError('SELF_EXCHANGE', '不能向自己的会话发起联调交流。')
    if (existing !== undefined) {
      const outcome = shouldBatch(existing) ? await deliverViaCoalesce(existing) : await deliverLocked(existing)
      if (outcome.reconciled === true) return { ...summary(existing), duplicate: true, retried: false, delivered: true, reconciled: true }
      return { ...summary(existing), duplicate: false, retried: true, delivered: outcome.delivered, ...(outcome.needsVerification ? { needsVerification: true } : {}) }
    }
    const outsideWrites = target.kind === 'executor' && target.worktreePath
      ? requestedWrites.filter(item => !isInside(target.worktreePath, item))
      : requestedWrites
    const publicContract = contract !== null && contract.scope !== 'internal-implementation'
    const ownerToOwner = source.kind === 'owner' && target.kind === 'owner'
    const beyondAuthority = publicContract && (contract.changesRequirements === true || contract.requiresUserDecision === true)
    const record = {
      exchangeId, spaceId: space.id, kind, ticket, originTicket: source.ticket,
      originSessionId: source.sessionId, originKind: source.kind, originLabel: nonEmpty(input.originLabel) ?? source.sessionId, originRepoKey: source.repoKey,
      targetSessionId: target.sessionId, targetKind: target.kind, targetTicket: target.targetTicket ?? target.ticket ?? null, targetWorktreePath: target.worktreePath ?? null, fallbackReason: target.fallbackReason ?? null, targetOwnerId: target.ownerId ?? null, targetRepoKey: target.repoKey,
      message, version, evidence, contract, requestedWrites, outsideWrites,
      status: 'queued', delivered: false, attempts: 0, deliveryError: null, deliveryNote: null,
      requestId: `hive:exchange:${exchangeId}`, replyId: null, escalation: null, dispute: null, adjudication: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }
    if (scopeAdjustment) record.scopeAdjustment = scopeAdjustment
    ledger.exchanges[exchangeId] = record
    if (contract !== null && canRecordContract(record)) {
      if (contract.scope === 'internal-implementation') traceContract(record, 'exchange-implementation-note-recorded')
      else if (!beyondAuthority && target.kind !== 'owner') traceRecordedOnce(record)
    }
    persist()

    const managerReasons = []
    if (outsideWrites.length > 0) managerReasons.push({ reason: 'write-outside-receiver-scope', detail: { outsideWrites, receiverKind: target.kind, receiverWorktree: target.worktreePath ?? null } })
    if (publicContract && !ownerToOwner && source.repoKey !== null && target.repoKey !== null && source.repoKey !== target.repoKey) managerReasons.push({ reason: 'cross-repo-contract-change', detail: { originRepo: source.repoKey, targetRepo: target.repoKey } })
    const userReasons = []
    if (kind === 'scope-request') userReasons.push({ reason: 'user-decision-required', detail: { verifiedUserDecision: input.userDecisionVerified === true, summary: nonEmpty(input.message)?.slice(0, 300) ?? null } })
    if (beyondAuthority) userReasons.push({ reason: 'beyond-manager-authority', detail: { contractRef: contract.contractRef, changesRequirements: true, reasons: managerReasons.map(item => item.reason) } })
    const escalationReasons = [...(beyondAuthority ? [] : managerReasons), ...userReasons]
    if (escalationReasons.length > 0) {
      const first = beyondAuthority ? userReasons[0] : escalationReasons[0]
      if (beyondAuthority) {
        await escalateLocked(record, first.reason, { reasons: escalationReasons, ...first.detail }, { disposition: 'user' })
      } else {
        await escalateLocked(record, first.reason, { reasons: escalationReasons, ...first.detail })
      }
      if (record.escalation?.disposition === 'user') traceContract(record, 'exchange-user-decision-required')
      return { ...summary(record), duplicate: false, retried: false, delivered: false, escalated: true }
    }

    const outcome = shouldBatch(record) ? await deliverViaCoalesce(record) : await deliverLocked(record)
    return { ...summary(record), duplicate: false, retried: false, delivered: outcome.delivered, escalated: false }
  }

  async function deliverLocked(exchange) {
    const opEpoch = epoch
    const priorAttemptSameTarget = exchange.lastAttemptSessionId === exchange.targetSessionId && (exchange.attempts ?? 0) > 0
    if (exchange.status === 'delivery-unknown' || priorAttemptSameTarget || (!exchange.lastAttemptSessionId && (exchange.attempts ?? 0) > 0)) {
      const evidence = await findRequestEvidence({
        liveSession: ctx.sessions?.get?.(exchange.targetSessionId) ?? null,
        sessionController: ctx.sessionController,
        sessionId: exchange.targetSessionId,
        requestId: exchange.requestId,
      })
      assertCurrentEpoch(opEpoch)
      if (evidence.found) {
        exchange.delivered = true
        exchange.status = 'delivered'
        exchange.deliveryError = null
        exchange.deliveryNote = 'confirmed via native request evidence without redelivery'
        exchange.updatedAt = new Date().toISOString()
        persist()
        return { accepted: true, delivered: true, status: 'delivered', reconciled: true, note: exchange.deliveryNote, error: null }
      }
      if (evidence.unreadable) {
        exchange.delivered = false
        exchange.status = 'delivery-unknown'
        exchange.deliveryError = evidence.eventsError ?? evidence.stateError ?? 'native request evidence unreadable'
        exchange.deliveryNote = 'native probe unreadable; redelivery deferred'
        exchange.updatedAt = new Date().toISOString()
        persist()
        return { accepted: false, delivered: false, status: 'delivery-unknown', needsVerification: true, note: exchange.deliveryNote, error: exchange.deliveryError }
      }
    }
    exchange.attempts += 1
    exchange.lastAttemptSessionId = exchange.targetSessionId
    const payload = exchangeRequestPayload(exchange)
    const outcome = await deliver(exchange.requestId, exchange.targetSessionId, '[HIVE-EXCHANGE-REQUEST]', payload)
    assertCurrentEpoch(opEpoch)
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
      exchangeId: exchange.exchangeId, spaceId: exchange.spaceId, kind: exchange.kind, ticket: exchange.ticket, originTicket: exchange.originTicket, targetTicket: exchange.targetTicket ?? null, fallbackReason: exchange.fallbackReason ?? null,
      originSessionId: exchange.originSessionId, targetSessionId: exchange.targetSessionId, targetKind: exchange.targetKind,
      status: exchange.status, delivered: exchange.delivered, escalated: exchange.escalation !== null,
      escalationReason: exchange.escalation?.reason ?? null, escalationDelivered: exchange.escalation?.delivered ?? false,
      contract: exchange.contract === null ? null : { field: exchange.contract.field, originalTicket: exchange.contract.originalTicket, status: exchange.contract.status, scope: exchange.contract.scope, contractRef: exchange.contract.contractRef, resolvedBy: exchange.contract.resolvedBy ?? null, trace: exchange.contract.trace },
      dispute: !exchange.dispute ? null : { status: exchange.dispute.status, resolution: exchange.dispute.resolution ?? null },
      adjudication: exchange.adjudication ?? null,
      replyId: exchange.replyId,
    }
  }

  async function routeReplyInner(exchangeId) {
    const opEpoch = epoch
    const reply = ledger.replies[exchangeId]
    if (reply === undefined) throw new ExchangeError('REPLY_NOT_FOUND', `答复记录不存在：${exchangeId}`)
    if (reply.routed === true) return { accepted: true, duplicate: true, routed: true, exchangeId, status: reply.status }
    const exchange = ledger.exchanges[exchangeId]
    const space = spaceById(exchange.spaceId)
    if (!(await verifyRequestDeliveredToTarget(exchange))) {
      assertCurrentEpoch(opEpoch)
      reply.routed = false
      reply.status = 'route-forbidden'
      reply.routeError = `原请求 ${exchange.requestId} 未在当前原生接收会话中确认，拒绝回投。`
      exchange.status = 'reply-route-forbidden'
      persist()
      return { accepted: false, duplicate: false, routed: false, exchangeId, status: reply.status, error: reply.routeError }
    }
    if (!isCurrentExchangeTarget({ store, executionStore, intakeStore, space, exchange, sessionId: reply.fromSessionId })) {
      reply.routed = false
      reply.status = 'route-forbidden'
      reply.routeError = `答复会话 ${reply.fromSessionId} 已不再担任原接收角色，拒绝把旧身份答复回投。`
      exchange.status = 'reply-route-forbidden'
      persist()
      return { accepted: false, duplicate: false, routed: false, exchangeId, status: reply.status, error: reply.routeError }
    }
    const currentOrigin = replyOrigin(space, exchange)
    if (!currentOrigin) {
      reply.routed = false
      reply.status = 'route-forbidden'
      reply.routeError = `原发起角色已交接且没有当前有效会话，拒绝回投：${reply.toSessionId}`
      exchange.status = 'reply-route-forbidden'
      persist()
      return { accepted: false, duplicate: false, routed: false, exchangeId, status: reply.status, error: reply.routeError }
    }
    if (reply.toSessionId !== currentOrigin) reply.reroutedFromSessionId = reply.toSessionId
    reply.toSessionId = currentOrigin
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
    const payload = exchangeReplyPayload(exchange, reply, requestId)
    const priorRouteSameTarget = reply.lastTargetSessionId === reply.toSessionId && (reply.routeAttempts ?? 0) > 0
    if (reply.status === 'delivery-unknown' || priorRouteSameTarget) {
      const evidence = await findRequestEvidence({
        liveSession: ctx.sessions?.get?.(reply.toSessionId) ?? null,
        sessionController: ctx.sessionController,
        sessionId: reply.toSessionId,
        requestId,
      })
      assertCurrentEpoch(opEpoch)
      if (evidence.found) {
        reply.replyRequestId = requestId
        reply.routed = true
        reply.status = 'routed-to-origin'
        reply.routeError = null
        reply.routeNote = 'confirmed via native request evidence without redelivery'
        reply.routedAt = new Date().toISOString()
        if (!exchange.dispute) exchange.status = 'reply-routed'
        persist()
        return { accepted: true, duplicate: true, routed: true, reconciled: true, exchangeId, status: reply.status, error: null }
      }
      if (evidence.unreadable) {
        reply.routed = false
        reply.status = 'delivery-unknown'
        reply.routeError = evidence.eventsError ?? evidence.stateError ?? 'native reply evidence unreadable'
        persist()
        return { accepted: false, duplicate: false, routed: false, needsVerification: true, exchangeId, status: reply.status, error: reply.routeError }
      }
    }
    reply.routeAttempts = (reply.routeAttempts ?? 0) + 1
    reply.lastTargetSessionId = reply.toSessionId
    const outcome = await deliver(requestId, reply.toSessionId, '[HIVE-EXCHANGE-REPLY]', payload)
    assertCurrentEpoch(opEpoch)
    reply.replyRequestId = requestId
    reply.routed = outcome.delivered
    reply.status = outcome.delivered ? 'routed-to-origin' : outcome.status
    reply.routeError = outcome.error
    reply.routeNote = outcome.note
    reply.routedAt = outcome.delivered ? new Date().toISOString() : null
    if (outcome.delivered && !exchange.dispute) exchange.status = 'reply-routed'
    persist()
    return { accepted: outcome.accepted, duplicate: false, routed: outcome.delivered, exchangeId, status: reply.status, error: outcome.error }
  }

  async function handleTargetAssistant(sessionId, event, envelopes) {
    const opEpoch = epoch
    for (const envelope of envelopes) {
      assertCurrentEpoch(opEpoch)
      const exchangeId = typeof envelope.exchangeId === 'string' ? envelope.exchangeId : ''
      const exchange = ledger.exchanges[exchangeId]
      if (exchange === undefined || exchange.targetSessionId !== sessionId || !isCurrentExchangeTarget({ store, executionStore, intakeStore, space: spaceById(exchange.spaceId), exchange, sessionId })) {
        ledger.orphanReplies.push({ observedAt: new Date().toISOString(), spaceId: exchange?.spaceId ?? null, targetSessionId: sessionId, exchangeId, ownerEventSeq: event.seq })
        persist()
        continue
      }
      if (typeof envelope.ticket === 'string' && envelope.ticket.trim() !== '' && !sameTicket(envelope.ticket, exchange.ticket) && !(exchange.targetTicket && sameTicket(envelope.ticket, exchange.targetTicket))) {
        ledger.orphanReplies.push({ observedAt: new Date().toISOString(), spaceId: exchange.spaceId, targetSessionId: sessionId, exchangeId, ownerEventSeq: event.seq, reason: 'ticket-mismatch', expectedTicket: exchange.ticket, receivedTicket: envelope.ticket.slice(0, 200) })
        persist()
        continue
      }
      const exchangeSpace = spaceById(exchange.spaceId)
      const currentOrigin = replyOrigin(exchangeSpace, exchange)
      if (!sessionLiveInSpace(exchangeSpace, sessionId) || !currentOrigin || !sessionLiveInSpace(exchangeSpace, currentOrigin)) {
        ledger.orphanReplies.push({ observedAt: new Date().toISOString(), spaceId: exchange.spaceId, targetSessionId: sessionId, exchangeId, ownerEventSeq: event.seq, staleEnd: true })
        persist()
        continue
      }
      const replyCommit = typeof envelope.version?.commit === 'string' && envelope.version.commit.trim() !== '' ? envelope.version.commit.trim() : null
      const expectedCommit = typeof exchange.version?.commit === 'string' && exchange.version.commit.trim() !== '' ? exchange.version.commit.trim() : null
      if (replyCommit !== null && expectedCommit !== null && replyCommit !== expectedCommit) {
        ledger.orphanReplies.push({ observedAt: new Date().toISOString(), spaceId: exchange.spaceId, targetSessionId: sessionId, exchangeId, ownerEventSeq: event.seq, reason: 'version-mismatch' })
        persist()
        continue
      }
      if (typeof envelope.answer !== 'string' || envelope.answer.trim() === '') {
        ledger.orphanReplies.push({ observedAt: new Date().toISOString(), spaceId: exchange.spaceId, targetSessionId: sessionId, exchangeId, ownerEventSeq: event.seq, reason: 'empty-answer' })
        persist()
        continue
      }
      if (ledger.replies[exchangeId] !== undefined) {
        if (ledger.replies[exchangeId].fromSessionId !== sessionId) {
          ledger.orphanReplies.push({ observedAt: new Date().toISOString(), spaceId: exchange.spaceId, targetSessionId: sessionId, exchangeId, ownerEventSeq: event.seq, reason: 'reply-sender-mismatch' })
          persist()
          continue
        }
        if (ledger.replies[exchangeId].routed !== true) await routeReplyInner(exchangeId)
        continue
      }
      const verdict = VERDICTS.has(envelope.verdict) ? envelope.verdict : 'unverifiable'
      const evidence = normalizeEvidence(envelope.evidence)
      const contractStatus = typeof envelope.contractStatus === 'string' && ['accepted', 'rejected'].includes(envelope.contractStatus) ? envelope.contractStatus : 'pending'
      const contractScope = envelope.contractScope === 'internal-implementation' ? 'internal-implementation' : 'public-contract'
      const contractRef = nonEmpty(envelope.contractRef)?.slice(0, 1000) ?? null
      const requiresUserDecision = envelope.requiresUserDecision === true
      // Reuse an explicit public locator already present in the request or the owner's verification evidence.
      // A bare verbal acceptance, or a reply citing only internal source, never becomes a contract by itself.
      const replyBasis = explicitPublicBasis(contractRef) ?? evidencePublicBasis(evidence)
      const verifiedBasis = replyBasis ?? (contractRef === null ? contractPublicBasis(exchange.contract, exchange.evidence) : null)
      const verificationMissing = exchange.contract !== null && exchange.contract.scope !== 'internal-implementation' && exchange.targetKind === 'owner'
        && (contractStatus === 'accepted' || contractStatus === 'rejected') && verifiedBasis === null && contractScope === 'public-contract'
        ? 'public-basis-required' : null
      const reply = {
        replyId: `reply:${exchangeId}`, exchangeId, spaceId: exchange.spaceId,
        fromSessionId: sessionId, toSessionId: currentOrigin,
        answer: typeof envelope.answer === 'string' ? envelope.answer : '',
        verdict, evidence, contractStatus, contractScope, contractRef, publicBasis: verifiedBasis, requiresUserDecision, verificationMissing,
        ownerEventSeq: event.seq, observedAt: new Date().toISOString(), routed: false, status: 'pending-route',
      }
      ledger.replies[exchangeId] = reply
      exchange.replyId = reply.replyId
      exchange.status = 'replied'
      const proposedContract = exchange.contract === null ? null : structuredClone(exchange.contract)
      const compatible = contractStatus === 'pending' || (verdict === 'accepted' && contractStatus === 'accepted') || (verdict === 'rejected' && contractStatus === 'rejected') || verdict === 'needs-escalation'
      // Only a verified request that reached this native target, with both ends still registered,
      // a clear verdict and a compatible contractStatus, may touch the original ticket.
      const verifiedDelivery = await verifyRequestDeliveredToTarget(exchange)
      assertCurrentEpoch(opEpoch)
      const canUpdate = verifiedDelivery && sessionLiveInSpace(exchangeSpace, currentOrigin) && verdict !== 'unverifiable' && compatible && verificationMissing === null
      const now = new Date().toISOString()
      if (exchange.contract !== null) {
        if (!canUpdate) {
          // Keep the evidence but never let an unverifiable/early/stale reply mark the ticket.
          if (exchange.contract.status === 'pending') exchange.contract.resolvedAt = null
        } else if (exchange.contract.scope === 'internal-implementation' || exchange.contract.status === 'implementation-only') {
          // Internal implementation is never a contract, even when the reply uses contract wording.
          exchange.contract.status = 'implementation-only'
          exchange.contract.resolvedAt = now
          exchange.contract.resolvedBy = sessionId
        } else if (contractScope === 'internal-implementation') {
          exchange.contract.scope = 'internal-implementation'
          exchange.contract.status = 'implementation-only'
          exchange.contract.resolvedAt = now
          exchange.contract.resolvedBy = sessionId
          exchange.contract.verifiedBy = { sessionId, role: exchange.targetKind, contractRef, evidence, at: now }
          traceContract(exchange, 'exchange-implementation-note-classified')
        } else {
          exchange.contract.status = contractStatus
          exchange.contract.resolvedAt = contractStatus === 'pending' ? null : now
          if (contractStatus !== 'pending') {
            traceRecordedOnce(exchange)
            exchange.contract.resolvedBy = sessionId
            if (verifiedBasis !== null) exchange.contract.contractRef = verifiedBasis
            exchange.contract.verifiedBy = { sessionId, role: exchange.targetKind, contractRef: verifiedBasis, evidence, at: now }
            traceContract(exchange, `exchange-contract-change-${contractStatus}`)
          }
        }
      }
      const isPublicDispute = proposedContract !== null && proposedContract.scope !== 'internal-implementation'
        && exchange.contract.status !== 'implementation-only' && canUpdate && (verdict === 'rejected' || contractStatus === 'rejected')
      if (isPublicDispute) {
        exchange.dispute = {
          status: requiresUserDecision ? 'awaiting-user' : 'open', openedAt: now, escalationId: null, resolution: null, userReferral: null,
          positions: {
            proposer: {
              sessionId: exchange.originSessionId, role: exchange.originKind, ticket: exchange.ticket,
              message: exchange.message, contract: proposedContract, evidence: structuredClone(exchange.evidence),
            },
            responder: {
              sessionId, role: exchange.targetKind, answer: reply.answer, verdict, contractStatus, contractRef,
              requiresUserDecision, evidence: structuredClone(reply.evidence), observedAt: now,
            },
          },
        }
        reply.dispute = true
        if (requiresUserDecision) {
          exchange.dispute.userReferral = { bySessionId: sessionId, basis: reply.answer, evidence: reply.evidence, requiresUserDecision: true, at: now }
          await escalateLocked(exchange, 'beyond-manager-authority', { answer: reply.answer.slice(0, 1000), verdict, requiresUserDecision: true, dispute: structuredClone(exchange.dispute) }, { disposition: 'user' })
          traceContract(exchange, 'exchange-user-decision-required')
        } else {
          const record = await escalateLocked(exchange, 'contract-dispute', { answer: reply.answer.slice(0, 1000), verdict, dispute: structuredClone(exchange.dispute) })
          exchange.dispute.escalationId = record.escalationId
        }
      } else if (verdict === 'needs-escalation' || envelope.escalate === true) {
        await escalateLocked(exchange, typeof envelope.escalationReason === 'string' ? envelope.escalationReason : 'receiver-requested-escalation', { answer: reply.answer.slice(0, 1000), verdict })
      }
      persist()
      await routeReplyInner(exchangeId)
    }
  }

  async function handleManagerAdjudication(sessionId, event, envelopes) {
    const opEpoch = epoch
    for (const envelope of envelopes) {
      const exchangeId = typeof envelope.exchangeId === 'string' ? envelope.exchangeId : ''
      const exchange = ledger.exchanges[exchangeId]
      if (exchange === undefined || exchange.dispute?.status !== 'open' || exchange.adjudication !== null) continue
      const space = spaceById(exchange.spaceId)
      const target = escalationTarget(space, exchange)
      const escalation = ledger.escalations.find(item => item.exchangeId === exchangeId && item.reason === 'contract-dispute' && item.disposition === 'manager' && item.targetSessionId === sessionId && item.delivered === true)
      if (!target || target.sessionId !== sessionId || !escalation) continue
      if (!nativeInboxHasRequest(sessionId, `hive:exchange-escalate:${exchangeId}`)) continue
      const decision = envelope.decision
      if (!ADJUDICATION_DECISIONS.has(decision)) continue
      const basis = nonEmpty(envelope.basis)
      if (basis === null) continue
      const evidence = normalizeEvidence(envelope.evidence)
      const now = new Date().toISOString()
      const adjudication = {
        adjudicationId: nonEmpty(envelope.adjudicationId) ?? `adjudication-${randomUUID()}`,
        exchangeId, spaceId: exchange.spaceId, managerSessionId: sessionId, decision, basis, evidence,
        status: decision === 'escalate-user' ? 'referred-to-user' : 'resolved',
        createdAt: now, resolvedAt: now, deliveries: [],
      }
      exchange.adjudication = adjudication
      ledger.adjudications.push(adjudication)
      if (decision === 'escalate-user') {
        exchange.dispute.status = 'awaiting-user'
        exchange.dispute.userReferral = { bySessionId: sessionId, basis, evidence, at: now, adjudicationId: adjudication.adjudicationId }
        await escalateToUserLocked(exchange, 'manager-referred-to-user', { basis, evidence, adjudicationId: adjudication.adjudicationId, dispute: structuredClone(exchange.dispute) })
        exchange.status = 'awaiting-user'
        exchange.contract.resolvedBy = sessionId
        exchange.contract.resolvedByRole = 'space-manager'
        traceContract(exchange, 'exchange-user-decision-required')
        persist()
        continue
      }
      exchange.contract.status = decision
      exchange.contract.resolvedAt = now
      exchange.contract.resolvedBy = sessionId
      exchange.contract.resolvedByRole = 'space-manager'
      exchange.dispute.status = 'resolved-manager'
      exchange.dispute.resolution = { decision, basis, evidence, bySessionId: sessionId, at: now, adjudicationId: adjudication.adjudicationId }
      traceContract(exchange, `exchange-contract-change-${decision}`)
      const noticePayload = {
        exchangeId, adjudicationId: adjudication.adjudicationId, decision, basis, evidence,
        ticket: exchange.ticket, contract: exchange.contract, dispute: exchange.dispute, bySessionId: sessionId,
      }
      for (const role of ['origin', 'target']) {
        assertCurrentEpoch(opEpoch)
        const live = spaceById(exchange.spaceId)
        const targetSessionId = role === 'origin'
          ? resolveExchangeOriginSession({ store, executionStore, intakeStore, space: live, exchange })
          : resolveCurrentRoleSession({ store, executionStore, intakeStore, space: live, role: exchange.targetKind, repoKey: exchange.targetRepoKey, ticket: exchange.targetTicket ?? exchange.ticket })
        const requestId = `hive:exchange-adjudication:${exchangeId}:${role}`
        if (escalationTarget(live, exchange)?.sessionId !== sessionId || !sessionLiveInSpace(live, targetSessionId)) {
          adjudication.deliveries.push({ role, sessionId: targetSessionId, requestId, delivered: false, status: 'session-unavailable', error: null, at: new Date().toISOString() })
          continue
        }
        const outcome = await deliver(requestId, targetSessionId, '[HIVE-EXCHANGE-ADJUDICATION-RESULT]', { ...noticePayload, toSessionId: targetSessionId, role })
        assertCurrentEpoch(opEpoch)
        adjudication.deliveries.push({ role, sessionId: targetSessionId, requestId, delivered: outcome.delivered, status: outcome.status, error: outcome.error, at: new Date().toISOString() })
      }
      exchange.status = 'adjudicated'
      persist()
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
    const adjudications = text.includes('HIVE-EXCHANGE-ADJUDICATION') ? parseEnvelopes(text, 'HIVE-EXCHANGE-ADJUDICATION') : []
    if (adjudications.length > 0) schedule(() => handleManagerAdjudication(session.id, event, adjudications))
    if (!text.includes('HIVE-EXCHANGE-REPLY')) return
    const envelopes = parseEnvelopes(text, 'HIVE-EXCHANGE-REPLY')
    if (envelopes.length > 0) schedule(() => handleTargetAssistant(session.id, event, envelopes))
  })

  async function recordScopeDelivery(exchange) {
    if (!exchange.scopeAdjustment || exchange.targetKind !== 'owner' || !(await verifyRequestDeliveredToTarget(exchange))) return false
    const { rootRef, adjustmentId } = exchange.scopeAdjustment
    const root = intakeStore.getTakeover(rootRef)
    if (root?.spaceId !== exchange.spaceId) return false
    const adjustment = root.adjustments?.find(item => item.id === adjustmentId)
    if (!adjustment) return false
    const repo = allSpaceRepos(spaceById(exchange.spaceId)).find(item => repositoryKey(item) === exchange.targetRepoKey)
    if (!repo?.owner || repo.owner.sessionId !== exchange.targetSessionId || repo.owner.id !== exchange.targetOwnerId) return false
    const workspace = ctx.workspaceRegistry.get(repo.workspaceId)
    if (!matchesBinding(ctx.workspaceRegistry, workspace, repo) || !workspace.sessionIds?.includes(exchange.targetSessionId)) return false
    if (adjustment.notification.deliveries?.some(item => item.exchangeId === exchange.exchangeId)) return true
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
        if (priorEx && priorEx.delivered === true && priorEx.targetSessionId === repo.owner.sessionId && priorEx.targetKind === 'owner' && await recordScopeDelivery(priorEx)) {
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
      if (ex && await recordScopeDelivery(ex)) {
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
    withoutDeliveries(events, sessionId, spaceId) {
      const batch = coalesce?.status?.(sessionId)
      const queue = batch && { batches: batch.batches, items: Object.fromEntries(batch.items.map(item => [item.id, item])) }
      return withoutExchangeDeliveries(events, ledger, queue, sessionId, spaceId)
    },
    validateItem(item) {
      const record = ledger.exchanges[item.exchangeId]
      if (!record || record.delivered || record.spaceId !== item.spaceId || record.originSessionId !== item.fromSessionId || record.targetSessionId !== item.toSessionId) return false
      const space = spaceById(item.spaceId)
      assertSpaceCanExchange(space)
      const source = sourceInfo(space, record.originSessionId, record.ticket)
      if (source.kind !== record.originKind || source.ticket !== record.originTicket || source.repoKey !== record.originRepoKey) return false
      assertDeliveryTarget(record, item.toSessionId)
      return isCurrentExchangeTarget({ store, executionStore, intakeStore, space, exchange: record, sessionId: item.toSessionId })
    },
    markCoalescedDelivery,
    clearAll() {
      epoch += 1
      ledger = { version: 1, exchanges: {}, replies: {}, escalations: [], orphanReplies: [], adjudications: [] }
      persist()
    },
    async reconcileInFlight({ spaceId, signal } = {}) {
      const opEpoch = epoch
      const space = spaceById(spaceId)
      const exchanges = Object.values(ledger.exchanges).filter(item => item.spaceId === spaceId)
      const items = []
      let mutated = false
      for (const exchange of exchanges) {
        const evidence = await findRequestEvidence({
          liveSession: ctx.sessions?.get?.(exchange.targetSessionId) ?? null,
          sessionController: ctx.sessionController,
          sessionId: exchange.targetSessionId,
          requestId: exchange.coalesceBatch?.requestId ?? exchange.requestId,
          signal,
        })
        if (opEpoch !== epoch) break
        if (evidence.found && exchange.delivered !== true) {
          exchange.delivered = true
          if (exchange.status !== 'replied' && exchange.status !== 'reply-routed') exchange.status = 'delivered'
          exchange.deliveryError = null
          exchange.deliveryNote = 'reconciled via native request evidence'
          exchange.updatedAt = new Date().toISOString()
          mutated = true
        }
        const targetCurrent = isCurrentExchangeTarget({ store, executionStore, intakeStore, space, exchange, sessionId: exchange.targetSessionId })
        const currentOrigin = replyOrigin(space, exchange)
        const reply = ledger.replies[exchange.exchangeId] ?? null
        let replyEvidence = null
        let observedUnrecordedReply = false
        if (reply) {
          const replyReqId = reply.replyRequestId ?? `hive:exchange-reply:${exchange.exchangeId}`
          replyEvidence = await findRequestEvidence({
            liveSession: ctx.sessions?.get?.(reply.toSessionId) ?? null,
            sessionController: ctx.sessionController,
            sessionId: reply.toSessionId,
            requestId: replyReqId,
            signal,
          })
          if (opEpoch !== epoch) break
          if (replyEvidence.found && reply.routed !== true) {
            reply.replyRequestId = replyReqId
            reply.routed = true
            reply.status = 'routed-to-origin'
            reply.routeError = null
            reply.routeNote = 'reconciled via native reply evidence'
            reply.routedAt = reply.routedAt ?? new Date().toISOString()
            if (!exchange.dispute) exchange.status = 'reply-routed'
            mutated = true
          }
        } else {
          const foundReply = await findReplyEvidence({
            liveSession: ctx.sessions?.get?.(exchange.targetSessionId) ?? null,
            sessionController: ctx.sessionController,
            sessionId: exchange.targetSessionId,
            marker: 'HIVE-EXCHANGE-REPLY',
            idField: 'exchangeId',
            idValue: exchange.exchangeId,
            signal,
            validate: ({ envelope, event, seq }) => {
              if (!envelope || typeof envelope !== 'object') return { valid: false, reason: 'invalid-envelope' }
              if (typeof envelope.answer !== 'string' || envelope.answer.trim() === '') return { valid: false, reason: 'empty-answer' }
              const replyTicket = typeof envelope.ticket === 'string' ? envelope.ticket.trim() : ''
              if (replyTicket !== '' && !sameTicket(replyTicket, exchange.ticket) && !(exchange.targetTicket && sameTicket(replyTicket, exchange.targetTicket))) return { valid: false, reason: 'ticket-mismatch' }
              const replyCommit = typeof envelope.version?.commit === 'string' && envelope.version.commit.trim() !== '' ? envelope.version.commit.trim() : null
              const expectedCommit = typeof exchange.version?.commit === 'string' && exchange.version.commit.trim() !== '' ? exchange.version.commit.trim() : null
              if (replyCommit !== null && expectedCommit !== null && replyCommit !== expectedCommit) return { valid: false, reason: 'version-mismatch' }
              if (ledger.orphanReplies.some(item => item.exchangeId === exchange.exchangeId && item.ownerEventSeq === (seq ?? event?.seq))) return { valid: false, reason: 'rejected-orphan' }
              if (!targetCurrent) return { valid: false, reason: 'target-not-current' }
              return { valid: true }
            },
          })
          observedUnrecordedReply = foundReply.found === true
        }
        const deliveryFound = exchange.delivered === true || evidence.found === true
        const replyFound = Boolean(reply?.routed === true || replyEvidence?.found === true || observedUnrecordedReply)
        const state = classifyInFlight({
          deliveryFound,
          deliveryProvenAbsent: evidence.provenAbsent === true,
          replyFound,
        })
        items.push({
          kind: 'exchange',
          id: exchange.exchangeId,
          ticket: exchange.ticket,
          requestId: exchange.requestId,
          replyRequestId: reply ? (reply.replyRequestId ?? `hive:exchange-reply:${exchange.exchangeId}`) : null,
          originSessionId: exchange.originSessionId,
          currentOriginSessionId: currentOrigin ?? null,
          targetSessionId: exchange.targetSessionId,
          targetCurrent,
          retiredTarget: !targetCurrent,
          observedUnrecordedReply,
          status: exchange.status,
          ...state,
          canResend: state.canResend && targetCurrent,
          evidence,
          replyEvidence,
        })
      }
      if (mutated && opEpoch === epoch) persist()
      return {
        spaceId,
        checkedAt: new Date().toISOString(),
        counts: {
          undelivered: items.filter(i => i.stage === 'undelivered').length,
          awaitingReply: items.filter(i => i.stage === 'awaiting-reply').length,
          answered: items.filter(i => i.stage === 'answered').length,
          needsVerification: items.filter(i => i.needsVerification === true).length,
        },
        items,
      }
    },
    submitExchange(input) { return enqueue(() => submitExchangeLocked(input)).catch(err => { if (err?.code === 'CLEARED') return { accepted: false, cleared: true, delivered: false, escalated: false, status: 'cleared' }; throw err }) },
    deliverScopeAdjustmentNotifications(input) { return enqueue(() => deliverScopeAdjustmentNotificationsLocked(input)).catch(err => { if (err?.code === 'CLEARED') return { cleared: true, delivered: [], errors: [], pending: [] }; throw err }) },
    retryReply({ spaceId, exchangeId }) {
      if (!ledger.exchanges[exchangeId] || ledger.exchanges[exchangeId].spaceId !== spaceId) throw new ExchangeError('REPLY_NOT_FOUND', `答复记录不存在：${exchangeId}`)
      return enqueue(() => routeReplyInner(exchangeId)).catch(err => { if (err?.code === 'CLEARED') return { accepted: false, cleared: true, routed: false, status: 'cleared' }; throw err })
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
        adjudications: ledger.adjudications.filter(item => item.spaceId === spaceId).map(item => structuredClone(item)),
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
