// Ghost Hive repository-owner consultation (T26a / Q37–Q43).
//
// Reuses the single owner identity persisted by hive_bind_workspace:
// - The owner's native root Session is created lazily on the first consultation
//   inside the already-bound native workspace, renamed to the owner identity,
//   and its sessionId is persisted so later consults and Host restarts reuse it.
// - Multiple sources queue through native sessionController.prompt(requestId=consultId).
// - Duplicate consultIds from the same source are no-ops; conflicting reuse fails closed.
// - Owner replies ([HIVE-REPLY]) route individually to each originating session.
// - Non-waking status notices reuse native Agent.inject (next-step inbox).
// - Consultations are investigation/advice only: they never take a formal ticket
//   slot or modify the repository checkout; formal new work goes to the space manager.

import { isDeepStrictEqual } from 'node:util'
import fs from 'node:fs'
import { matchesBinding } from './workspace.js'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { allSpaceRepos, resolveRepository, repositoryKey } from './multi-repo.js'
import { ownerCharterRoleLines, OWNER_ROLE_GUIDANCE_VERSION } from './owner/role-guidance.js'
import { resolveOwnerConfigTarget, spaceLifecycleOf } from './store.js'
import { isBusinessRepo } from './standalone/model.js'
import { describeSessionRoles, resolveCurrentRoleSession, ticketRef, findRequestEvidence, findReplyEvidence, classifyInFlight, sameTicketReference } from './routing/index.js'
import { OWNER_WRITE_CONFIG_ENTRY, checkConsultWriteCapability, formatBatchPreflightSummary } from './consult-capability.js'
import { REPLY_BATCH_REQUEST_PREFIX, normalizeReplyBatchConfig, formatReplyEnvelope, formatReplyBatchEnvelope, chunkReplyItems } from './consult-receipts.js'

const isNonEmptyString = value => typeof value === 'string' && value.trim() !== ''

export class ConsultError extends Error {
  constructor(code, message, details = null) {
    super(message)
    this.name = 'ConsultError'
    this.code = code
    if (details !== null && details !== undefined) this.details = details
  }
}

const STATUS_KIND = 'hive-status'
// Per-repository plan handoffs carry per-issue scope plus the receipt contract, so the
// existing consultation channel accepts a larger structured handoff (still bounded).
const MAX_QUESTION_CHARS = 32000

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

function ownerProfile(owner) {
  return {
    displayName: owner.displayName,
    avatar: owner.avatar ?? '',
    responsibility: owner.responsibility ?? '',
    supplement: owner.supplement ?? '',
    revision: Number.isInteger(owner.revision) ? owner.revision : 0,
  }
}

function ownerCharterMessage(space, repo, profile) {
  const charter = {
    spaceId: space.id,
    ownerId: repo.owner.id,
    role: 'repo-owner',
    ownerName: profile.displayName,
    avatar: profile.avatar || null,
    responsibility: profile.responsibility || null,
    supplement: profile.supplement || null,
    profileRevision: profile.revision,
    repoName: repo.repoName,
    workspaceId: repo.workspaceId,
    devBranch: repo.devBranch?.name ?? null,
    formalSlotUsed: false,
    roleSkill: 'hive-repo-owner',
    roleGuidanceVersion: OWNER_ROLE_GUIDANCE_VERSION,
  }
  const duty = profile.responsibility || '回答需求与技术咨询、分析模块边界与测试策略；可委派临时子代理做只读调查。'
  const supplement = profile.supplement ? `\n补充提示：${profile.supplement}` : ''
  const standaloneDuty = isBusinessRepo(space, repo)
    ? '本仓独立单可经用户明确指令交办：你可在本仓工作区接管该单，以业务仓负责人身份管理并发起独立审查，结果回到你；无需协调主单，不接替空间主管，也不取得其他仓库操作权。其他正式新增开发工作仍须交空间总管通过 GitHub Issue 接管。'
    : '正式新增开发工作须交空间总管通过 GitHub Issue 接管。'
  const text = `[HIVE-OWNER-CHARTER] ${JSON.stringify(charter)}\n你是仓库「${repo.repoName}」的永久负责人（同一原生会话），显示名「${profile.displayName}」。职责：${duty}${supplement}\n不直接承担正式开发、不修改主检出、不占用正式工单名额；${standaloneDuty}\n${ownerCharterRoleLines().join('\n')}\n答复每条咨询时单独输出一行 HIVE-REPLY {"consultId":"...","answer":"..."}。`
  return noticeMessage(
    [{ type: 'text', text }],
    { kind: STATUS_KIND, form: 'notice', summary: `Hive 负责人身份与咨询边界：${repo.repoName}` },
  )
}

// Shared native-workspace authorization: the calling Session must belong to
// the workspace bound to this space. Used by consultations and owner config.
export function assertSourceWorkspace(ctx, space, fromSessionId) {
  if (!fromSessionId) throw new ConsultError('INVALID_SOURCE', '缺少原生调用会话身份，无法确认来源工作区。')
  const primary = space.multiRepoMode ? space.coordinationRepo : space.repo
  if (!primary) throw new ConsultError('SPACE_NOT_BOUND', `空间「${space.name}」尚未绑定工作区。`)
  const sourceWorkspace = ctx.workspaceRegistry.list().find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(fromSessionId))
  if (!sourceWorkspace) throw new ConsultError('UNKNOWN_SOURCE_WORKSPACE', `发起会话未登记在任何原生工作区：${fromSessionId}`)
  if (!matchesBinding(ctx.workspaceRegistry, sourceWorkspace, primary)) {
    throw new ConsultError('SOURCE_WORKSPACE_MISMATCH', `发起会话所属工作区 ${sourceWorkspace.id} 与空间绑定的 ${primary.workspaceId} 不一致；跨空间/跨仓授权尚未启用。`)
  }
  return sourceWorkspace
}

async function isOwnerDescendant(ctx, ownerSessionId, fromSessionId) {
  if (!ownerSessionId || typeof ctx.sessionController?.list !== 'function') return false
  const value = await ctx.sessionController.list({}, new AbortController().signal)
  const parents = new Map()
  for (const item of value?.items ?? []) {
    if (item && typeof item.sessionId === 'string') {
      parents.set(item.sessionId, typeof item.parentSessionId === 'string' ? item.parentSessionId : null)
    }
  }
  let current = fromSessionId
  const seen = new Set()
  while (current && !seen.has(current)) {
    if (current === ownerSessionId) return true
    seen.add(current)
    current = parents.get(current) ?? null
  }
  return false
}

// Authorize an owner-config edit before any store mutation. Target selection is
// shared with the store mutation. Ordinary sessions in the coordination
// workspace may configure any bound repository; ordinary sessions in a business
// workspace may edit only that repository. Cross-space sources, managed owner
// Sessions, and owner descendants are refused.
export async function assertOwnerConfigSource({ ctx, space, fromSessionId, ownerHandoverStore = null, repository, workspaceId }) {
  const repos = allSpaceRepos(space ?? {})
  const primary = space?.multiRepoMode ? space?.coordinationRepo : space?.repo
  if (!primary || repos.length === 0) throw new ConsultError('SPACE_NOT_BOUND', '空间尚未绑定工作区，无法配置负责人。')
  if (repository === undefined && workspaceId === undefined && !primary.owner) {
    throw new ConsultError('OWNER_NOT_APPLICABLE', '协调仓库不设负责人，不能修改负责人配置。')
  }
  if (ownerHandoverStore) {
    const roles = describeSessionRoles({ store: { getSpace: () => space }, ownerHandoverStore, space, sessionId: fromSessionId })
    if (roles.current.length === 0 && roles.retired.some(item => item.kind === 'owner')) {
      throw new ConsultError('ROLE_RETIRED', '原负责人已交接，不能再以负责人身份修改配置或发起新业务请求。')
    }
  }
  if (!fromSessionId) throw new ConsultError('INVALID_SOURCE', '缺少原生调用会话身份，无法确认来源工作区。')
  let target
  try { target = resolveOwnerConfigTarget(space, { repository, workspaceId }) } catch (error) {
    throw new ConsultError(error?.code ?? 'INVALID_OWNER_SETTINGS', error?.message ?? '负责人目标无效。')
  }
  for (const repo of repos) {
    if (repo.owner?.sessionId === fromSessionId) {
      throw new ConsultError('OWNER_SELF_CONFIG', '负责人不能修改自身或同空间其他负责人的配置，避免自调用循环。')
    }
  }
  for (const repo of repos) {
    if (await isOwnerDescendant(ctx, repo.owner?.sessionId, fromSessionId)) {
      throw new ConsultError('OWNER_DESCENDANT_CONFIG', '负责人的下层执行者不能修改负责人配置。')
    }
  }
  const workspaces = ctx.workspaceRegistry?.list?.() ?? []
  const sourceWorkspace = workspaces.find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(fromSessionId))
  if (!sourceWorkspace) throw new ConsultError('UNKNOWN_SOURCE_WORKSPACE', `发起会话未登记在任何原生工作区：${fromSessionId}`)
  const sourceRepo = repos.find(repo => matchesBinding(ctx.workspaceRegistry, sourceWorkspace, repo))
  if (!sourceRepo) {
    throw new ConsultError('SOURCE_WORKSPACE_MISMATCH', `发起会话所属工作区 ${sourceWorkspace.id} 不是空间「${space.name}」的绑定工作区；跨空间/跨仓授权尚未启用。`)
  }
  const coordination = space.multiRepoMode ? space.coordinationRepo : space.repo
  if (coordination && matchesBinding(ctx.workspaceRegistry, sourceWorkspace, coordination)) return
  if (sourceRepo.workspaceId !== target.workspaceId) {
    throw new ConsultError('SOURCE_WORKSPACE_MISMATCH', `发起会话所属业务仓工作区 ${sourceWorkspace.id} 只能配置本仓负责人，不能改写目标仓库 ${target.workspaceId}。`)
  }
}

function validateLedger(ledger) {
  if (!ledger || ledger.version !== 1 || typeof ledger.consults !== 'object' || typeof ledger.replies !== 'object') {
    throw new Error('dsh-ghost-hive: unsupported consult ledger format')
  }
  if (ledger.ownerCharters === undefined) ledger.ownerCharters = {}
  if (ledger.ownerCharters === null || typeof ledger.ownerCharters !== 'object' || Array.isArray(ledger.ownerCharters)) {
    throw new Error('dsh-ghost-hive: unsupported owner charter ledger')
  }
  if (ledger.replyBatches === undefined) ledger.replyBatches = {}
  if (ledger.replyBatches === null || typeof ledger.replyBatches !== 'object' || Array.isArray(ledger.replyBatches)) {
    throw new Error('dsh-ghost-hive: unsupported reply batch ledger')
  }
  return ledger
}

function replyEnvelope(reply, consultRecord, replyId, replyRequestId) {
  return formatReplyEnvelope(reply, consultRecord, replyId, replyRequestId)
}

// Native queued prompts use source.kind=user too. Exclude exactly one observed
// message per durable delivery, never a prefix, an entire turn or a session.
export function withoutConsultDeliveries(events, ledger, sessionId, spaceId) {
  if (!ledger || !Array.isArray(events)) return events
  const sent = new Map()
  for (const row of Object.values(ledger.consults ?? {})) {
    if (row?.delivered !== true || (spaceId && row.spaceId !== spaceId)) continue
    if (row.ownerRequestId !== `hive:consult:${row.consultId}` || !row.envelope) continue
    sent.set(row.ownerRequestId, { target: row.ownerSessionId, text: row.envelope })
  }
  for (const reply of Object.values(ledger.replies ?? {})) {
    if (reply?.replyBatch?.requestId) continue
    const row = ledger.consults?.[reply?.consultId]
    if (!row || row.delivered !== true || reply.routed !== true || reply.status !== 'routed-to-origin'
      || row.spaceId !== reply.spaceId || (spaceId && row.spaceId !== spaceId)
      || reply.fromSessionId !== row.ownerSessionId || reply.toSessionId !== row.fromSessionId
      || !Number.isSafeInteger(reply.ownerEventSeq) || reply.replyRequestId !== `hive:${reply.replyId}`) continue
    sent.set(reply.replyRequestId, { target: reply.toSessionId, text: replyEnvelope(reply, row, reply.replyId, reply.replyRequestId) })
  }
  for (const batch of Object.values(ledger.replyBatches ?? {})) {
    if (batch?.status !== 'delivered' || (spaceId && batch.spaceId !== spaceId)) continue
    if (typeof batch.requestId !== 'string' || !batch.requestId.startsWith(REPLY_BATCH_REQUEST_PREFIX) || !batch.envelope) continue
    sent.set(batch.requestId, { target: batch.toSessionId, text: batch.envelope })
  }
  return withoutQueuedDeliveries(events, sent, sessionId)
}

export function withoutQueuedDeliveries(events, sent, sessionId) {
  const queued = new Map()
  return events.filter(event => {
    const target = event?.sessionId ?? sessionId
    if (!target || (sessionId && sessionId !== target) || !Number.isSafeInteger(event.seq)) return true
    if (event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted)) {
      for (const message of event.data.inserted) {
        const delivery = sent.get(message?.source?.rpcId)
        if (delivery?.target === target && message.id && message.content?.length === 1
          && message.content[0]?.type === 'text' && (delivery.matches ? delivery.matches(message.content[0].text) : message.content[0].text === delivery.text)) {
          queued.set(message.id, { seq: event.seq, message })
        }
      }
    }
    if (event.type !== 'user/message' || event.data?.source?.kind !== 'user') return true
    const id = event.data.source.rpcId
    const entry = queued.get(event.data.id)
    if (sent.get(id)?.target !== target || !entry || entry.seq >= event.seq || !isDeepStrictEqual(entry.message, event.data)) return true
    const proof = sent.get(id)
    if (proof.inboxSeq !== undefined && proof.inboxSeq !== entry.seq) return true
    if (proof.userSeq !== undefined && proof.userSeq !== event.seq) return true
    if (proof.after !== undefined && !(entry.seq > proof.after && event.seq <= proof.through)) return true
    sent.delete(id)
    return false
  })
}

export function createConsultService({ ctx, store, stateDir, coalesce = null, replyBatch = null, assertCoordinator = null, resolveManagerClaim = null, ownerHandoverStore = null, managerHandoverStore = null, intakeStore = null, executionStore = null, onReplyRouted = null, assertSpaceActive = null }) {
  const replyBatchConfig = normalizeReplyBatchConfig({ replyBatch, coalesce })
  function assertSpaceCanConsult(space) {
    if (spaceLifecycleOf(space) !== 'active' || (typeof assertSpaceActive === 'function' && assertSpaceActive(space.id) !== true)) {
      throw new ConsultError('SPACE_INACTIVE', `空间「${space.name}」未处于 active 状态或 Hive 生命周期门禁未开放，拒绝发起负责人咨询。`)
    }
  }
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const ledgerPath = path.join(stateDir, 'consults.json')
  let ledger = fs.existsSync(ledgerPath)
    ? validateLedger(JSON.parse(fs.readFileSync(ledgerPath, 'utf8')))
    : { version: 1, consults: {}, replies: {}, replyBatches: {}, notices: {}, orphanReplies: [], ownerCharters: {} }
  // A lost native receipt across restart is never permission to resend.
  let recoveredDirty = false
  for (const batch of Object.values(ledger.replyBatches)) {
    if (batch.status === 'sending') { batch.status = 'delivery-unknown'; recoveredDirty = true }
  }
  for (const reply of Object.values(ledger.replies)) {
    if (reply.status === 'reply-batching') { reply.status = 'delivery-unknown'; recoveredDirty = true }
  }
  if (!fs.existsSync(ledgerPath) || recoveredDirty) persist()

  function persist(value = ledger) {
    const temp = `${ledgerPath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, ledgerPath)
  }

  const ownerSessions = new Map()
  const ownerSpaceBySession = new Map()
  const ownerRepoBySession = new Map()
  function rememberOwnerSession(sessionId, spaceId, repo = null) {
    if (repo) ownerRepoBySession.set(sessionId, repositoryKey(repo))
    ownerSpaceBySession.set(sessionId, spaceId)
  }
  function forgetOwnerSession(sessionId) {
    const id = String(sessionId ?? '')
    ownerSessions.delete(id)
    ownerSpaceBySession.delete(id)
    ownerRepoBySession.delete(id)
  }
  for (const space of store.listSpaces()) {
    for (const repo of allSpaceRepos(space)) {
      if (!repo.owner?.sessionId) continue
      ownerSessions.set(repo.owner.sessionId, space.id)
      rememberOwnerSession(repo.owner.sessionId, space.id, repo)
    }
  }

  let tail = Promise.resolve()
  let epoch = 0
  let disposed = false
  const replyBatchTimers = new Map()
  function clearReplyBatchTimers() {
    for (const timer of replyBatchTimers.values()) clearTimeout(timer)
    replyBatchTimers.clear()
  }
  function scheduleReplyBatchFlush(sessionId) {
    if (!replyBatchConfig.enabled || disposed) return
    // Real owner turns can take minutes. Keep the first deadline while a large
    // consultation is outstanding and release promptly when its replies arrive.
    const active = Object.values(ledger.consults).filter(c => c.fromSessionId === sessionId && c.status !== 'answered' && c.status !== 'delivery-rejected')
    const collecting = active.length >= 4 && active.some(c => !c.replyId)
    const pending = replyBatchTimers.get(sessionId)
    if (pending && collecting) return
    if (pending) clearTimeout(pending)
    const timer = setTimeout(() => {
      replyBatchTimers.delete(sessionId)
      if (disposed) return
      schedule(opEpoch => flushReplyBatchesLocked(sessionId, opEpoch))
    }, collecting ? Math.max(60000, replyBatchConfig.debounceMs) : replyBatchConfig.debounceMs)
    timer.unref?.()
    replyBatchTimers.set(sessionId, timer)
  }
  function assertCurrentEpoch(opEpoch) {
    if (opEpoch !== epoch) throw new ConsultError('CLEARED', 'Hive 数据已清除，本次在途操作已作废')
  }
  function enqueue(work) {
    const jobEpoch = epoch
    const invoke = () => {
      if (jobEpoch !== epoch) return { accepted: false, cleared: true, status: 'cleared' }
      return work(jobEpoch)
    }
    const run = tail.then(invoke, invoke)
    tail = run.then(() => undefined, () => undefined)
    return run
  }
  function schedule(work) {
    enqueue(work).catch(err => { if (err?.code !== 'CLEARED') ctx.logger.warn('dsh-ghost-hive consult: ' + (err?.stack ?? err)) })
  }



  async function ensureLiveAgent(sessionId) {
    const live = ctx.agents.get(sessionId)
    if (live !== undefined) return live
    const found = await ctx.sessionController.resolveAgent(sessionId)
    if (found !== null && typeof found === 'object' && 'error' in found) throw found.error
    if (found?.agent === undefined) throw new ConsultError('OWNER_SESSION_UNAVAILABLE', `无法恢复负责人原生会话：${sessionId}`)
    return found.agent
  }

  /**
   * Pick the repo whose owner is consulted. Single-repo spaces keep the sole repo;
   * multi-repo spaces require an explicit workspaceId/owner-repo selector resolved
   * against this space's own bindings, never another space's.
   */
  function requireTargetOwner(repo) {
    if (repo.owner) return repo
    const label = repo.repoName ?? repo.displayName ?? repo.workspaceId
    throw new ConsultError('OWNER_NOT_CONFIGURED', `仓库「${label}」缺少有效负责人登记，无法咨询。`)
  }
  function targetRepo(space, selector) {
    if (!space.multiRepoMode) {
      if (!space.repo) throw new ConsultError('SPACE_NOT_BOUND', `空间「${space.name}」尚未绑定工作区，请先执行 hive_bind_workspace。`)
      if (typeof selector === 'string' && selector.trim() !== '') {
        const picked = resolveRepository(space, selector)
        if (picked.workspaceId !== space.repo.workspaceId) {
          throw new ConsultError('TARGET_REPOSITORY_MISMATCH', `空间「${space.name}」仅绑定了 ${space.repo.displayName}，不能咨询其他仓库的负责人。`)
        }
      }
      return requireTargetOwner(space.repo)
    }
    if (typeof selector !== 'string' || selector.trim() === '') {
      throw new ConsultError('TARGET_REPOSITORY_REQUIRED', `多仓协作空间「${space.name}」咨询负责人时必须指定仓库（workspaceId 或完整 owner/repo）。`)
    }
    const target = resolveRepository(space, selector)
    if (target.workspaceId === space.coordinationRepo?.workspaceId) {
      throw new ConsultError(target.owner === null ? 'REPO_OWNER_NOT_APPLICABLE' : 'TARGET_COORDINATION_REPOSITORY', `「${target.repoName ?? target.displayName ?? target.workspaceId}」是空间「${space.name}」的协调仓（主管工作区），没有可咨询的业务负责人；请显式指定一个业务仓库。`)
    }
    return requireTargetOwner(target)
  }

  // Re-inject the owner charter only when the persisted profile revision
  // changed. The ledger, not spaces.json, records what was applied so ordinary
  // consultations never rewrite the space binding. multi-repo spaces key the
  // ledger per repository workspace so each repository owner charter is
  // tracked separately.
  async function applyOwnerCharter(space, repo, ownerSessionId, { strict, opEpoch, checkDelivery }) {
    const profile = ownerProfile(repo.owner)
    const charterKey = `${space.id}:${repo.workspaceId}`
    const applied = ledger.ownerCharters[charterKey]
    if (applied?.ownerId === repo.owner.id && applied?.revision === profile.revision && applied?.ownerSessionId === ownerSessionId
      && applied.roleGuidanceVersion === OWNER_ROLE_GUIDANCE_VERSION) return false
    try {
      const agent = await ensureLiveAgent(ownerSessionId)
      assertCurrentEpoch(opEpoch)
      checkDelivery?.()
      agent.inject(ownerCharterMessage(space, repo, profile))
      ledger.ownerCharters[charterKey] = { ownerId: repo.owner.id, revision: profile.revision, roleGuidanceVersion: OWNER_ROLE_GUIDANCE_VERSION, ownerSessionId, appliedAt: new Date().toISOString() }
      persist()
      return true
    } catch (error) {
      if (strict || error?.code === 'CLEARED') throw error
      ctx.logger.warn(`dsh-ghost-hive consult: owner charter refresh skipped: ${error?.stack ?? error}`)
      return false
    }
  }

  function listOwnerConsultations({ spaceId, repositoryWorkspaceId } = {}) {
    return Object.values(ledger.consults)
      .filter(item => item.spaceId === spaceId && (!repositoryWorkspaceId || item.repositoryWorkspaceId === repositoryWorkspaceId))
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .map(item => structuredClone(item))
  }

  function buildReassignedEnvelope(record, repo, ownerSessionId) {
    const envelope = {
      consultId: record.consultId,
      spaceId: record.spaceId,
      repoName: repo.repoName,
      repositoryWorkspaceId: repo.workspaceId,
      question: record.question,
      ticket: record.ticket ?? null,
      fromSessionId: record.fromSessionId,
      fromLabel: record.fromLabel,
      toSessionId: ownerSessionId,
      ownerId: repo.owner.id,
    }
    record.envelope = '[HIVE-CONSULT-REQUEST] ' + JSON.stringify(envelope)
  }

  /** Preflight before the durable identity commit: an in-flight consult from another owner cannot be silently swept. */
  function preflightOwnerSessionReassignment({ spaceId, repositoryWorkspaceId, fromSessionId, toSessionId } = {}) {
    const space = store.getSpace(spaceId)
    if (!space) throw new ConsultError('SPACE_NOT_FOUND', '空间不存在：' + spaceId)
    const repo = allSpaceRepos(space).find(item => item.workspaceId === repositoryWorkspaceId)
    if (!repo) throw new ConsultError('REPOSITORY_NOT_FOUND', '空间未绑定仓库工作区：' + repositoryWorkspaceId)
    if (repo.owner?.sessionId !== fromSessionId) throw new ConsultError('OWNER_SESSION_CHANGED', '仓库负责人已变化，拒绝交接。')
    if (!isNonEmptyString(toSessionId) || toSessionId === fromSessionId) throw new ConsultError('OWNER_SESSION_INVALID', '接任负责人会话无效。')
    for (const record of Object.values(ledger.consults)) {
      if (record.spaceId !== spaceId || record.repositoryWorkspaceId !== repositoryWorkspaceId) continue
      if (record.status === 'answered' || record.status === 'reply-pending' || ledger.replies['reply:' + record.consultId] !== undefined) continue
      if (record.ownerSessionId && record.ownerSessionId !== fromSessionId) {
        throw new ConsultError('OWNER_REASSIGN_CONFLICT', '未决咨询归属与现任负责人不一致，拒绝交接：' + record.consultId)
      }
    }
    return { ok: true }
  }

  // Move unanswered consultations and the owner routing map to the new owner in
  // the same serialized lane as submissions and replies. Delivered questions are
  // reset so the new owner actually receives them; answered or already-replying
  // consultations keep their original reply history. Idempotent for recovery.
  async function adoptOwnerSessionLocked({ spaceId, repositoryWorkspaceId, fromSessionId, toSessionId, handoverId = null }, opEpoch = epoch) {
    assertCurrentEpoch(opEpoch)
    const space = store.getSpace(spaceId)
    if (!space) throw new ConsultError('SPACE_NOT_FOUND', '空间不存在：' + spaceId)
    const repo = allSpaceRepos(space).find(item => item.workspaceId === repositoryWorkspaceId)
    if (!repo) throw new ConsultError('REPOSITORY_NOT_FOUND', '空间「' + space.name + '」未绑定仓库工作区 ' + repositoryWorkspaceId + '。')
    if (repo.owner?.sessionId !== toSessionId) throw new ConsultError('OWNER_NOT_CURRENT', '仓库负责人会话尚未切换到接任会话，拒绝迁移咨询路由。')
    const resetAt = new Date().toISOString()
    const next = structuredClone(ledger)
    const reassigned = []
    for (const record of Object.values(next.consults)) {
      if (record.spaceId !== spaceId || record.repositoryWorkspaceId !== repositoryWorkspaceId) continue
      if (record.status === 'answered' || record.status === 'reply-pending' || ledger.replies['reply:' + record.consultId] !== undefined) continue
      if (record.ownerSessionId === toSessionId) continue
      if (record.ownerSessionId !== fromSessionId) {
        throw new ConsultError('OWNER_REASSIGN_CONFLICT', '未决咨询归属与原负责人不一致，拒绝迁移：' + record.consultId)
      }
      record.ownerReassignments = Array.isArray(record.ownerReassignments) ? record.ownerReassignments : []
      record.ownerReassignments.push({
        at: resetAt, fromSessionId, toSessionId, handoverId,
        fromOwnerId: record.ownerId,
        previous: {
          ownerId: record.ownerId, delivered: record.delivered === true, deliveredAt: record.deliveredAt ?? null,
          coalesceBatch: record.coalesceBatch, status: record.status, deliveryError: record.deliveryError ?? null, deliveryNote: record.deliveryNote ?? null,
        },
      })
      record.ownerSessionId = toSessionId
      record.ownerId = repo.owner.id
      delete record.coalesceBatch
      record.delivered = false
      record.status = 'queued'
      delete record.deliveryError
      delete record.deliveryNote
      buildReassignedEnvelope(record, repo, toSessionId)
      reassigned.push(record.consultId)
    }
    const oldStillOwner = store.listSpaces().some(item => allSpaceRepos(item).some(bound => bound.owner?.sessionId === fromSessionId))
    if (!oldStillOwner) {
      ownerSessions.delete(fromSessionId)
      ownerSpaceBySession.delete(fromSessionId)
      ownerRepoBySession.delete(fromSessionId)
    }
    ownerSessions.set(toSessionId, spaceId)
    rememberOwnerSession(toSessionId, spaceId, repo)
    persist(next)
    ledger = next
    return { reassigned, ownerSessionId: toSessionId, ownerId: repo.owner.id }
  }

  /** Compensate a failed live identity sync; only records moved by this handover are restored. */
  async function revertOwnerSessionLocked({ spaceId, repositoryWorkspaceId, fromSessionId, toSessionId, handoverId = null }, opEpoch = epoch) {
    assertCurrentEpoch(opEpoch)
    const space = store.getSpace(spaceId)
    if (!space) throw new ConsultError('SPACE_NOT_FOUND', '空间不存在：' + spaceId)
    const repo = allSpaceRepos(space).find(item => item.workspaceId === repositoryWorkspaceId)
    if (!repo) throw new ConsultError('REPOSITORY_NOT_FOUND', '空间未绑定仓库工作区：' + repositoryWorkspaceId)
    if (repo.owner?.sessionId !== fromSessionId) throw new ConsultError('OWNER_NOT_CURRENT', '仓库负责人尚未回滚，无法撤销咨询迁移。')
    const next = structuredClone(ledger)
    const reverted = []
    for (const record of Object.values(next.consults)) {
      if (record.spaceId !== spaceId || record.repositoryWorkspaceId !== repositoryWorkspaceId) continue
      if (record.ownerSessionId !== toSessionId) continue
      const entries = Array.isArray(record.ownerReassignments) ? record.ownerReassignments : []
      const last = entries.at(-1)
      if (!last || last.fromSessionId !== fromSessionId || last.toSessionId !== toSessionId || (handoverId && last.handoverId !== handoverId)) continue
      const previous = last.previous ?? {}
      record.ownerSessionId = fromSessionId
      record.ownerId = previous.ownerId ?? last.fromOwnerId ?? repo.owner.id
      record.delivered = previous.delivered === true
      if (previous.deliveredAt) record.deliveredAt = previous.deliveredAt; else delete record.deliveredAt
      record.status = previous.status ?? 'queued'
      if (previous.coalesceBatch) record.coalesceBatch = previous.coalesceBatch; else delete record.coalesceBatch
      if (previous.deliveryError !== null && previous.deliveryError !== undefined) record.deliveryError = previous.deliveryError; else delete record.deliveryError
      if (previous.deliveryNote !== null && previous.deliveryNote !== undefined) record.deliveryNote = previous.deliveryNote; else delete record.deliveryNote
      entries.pop()
      if (entries.length) record.ownerReassignments = entries; else delete record.ownerReassignments
      buildReassignedEnvelope(record, repo, fromSessionId)
      reverted.push(record.consultId)
    }
    const newStillOwner = store.listSpaces().some(item => allSpaceRepos(item).some(bound => bound.owner?.sessionId === toSessionId))
    if (!newStillOwner) {
      ownerSessions.delete(toSessionId)
      ownerSpaceBySession.delete(toSessionId)
      ownerRepoBySession.delete(toSessionId)
    }
    ownerSessions.set(fromSessionId, spaceId)
    rememberOwnerSession(fromSessionId, spaceId, repo)
    persist(next)
    ledger = next
    return { reverted, spaceId, repositoryWorkspaceId, fromSessionId, toSessionId, handoverId }
  }

  function isDeliverableConsult(record) {
    return record.status !== 'answered' && record.status !== 'reply-pending' && record.status !== 'coalesce-queued'
      && ledger.replies['reply:' + record.consultId] === undefined && record.delivered !== true
  }

  async function deliverPendingOwnerConsultationsLocked({ spaceId, repositoryWorkspaceId, canActSpace }, opEpoch = epoch) {
    assertCurrentEpoch(opEpoch)
    const checkDelivery = canActSpace && (() => {
      assertCurrentEpoch(opEpoch)
      if (!canActSpace(spaceId)) throw new ConsultError('DELIVERY_PAUSED', '交接恢复已暂停。')
    })
    checkDelivery?.()
    const space = store.getSpace(spaceId)
    if (!space) throw new ConsultError('SPACE_NOT_FOUND', '空间不存在：' + spaceId)
    const repo = allSpaceRepos(space).find(item => item.workspaceId === repositoryWorkspaceId)
    if (!repo) throw new ConsultError('REPOSITORY_NOT_FOUND', '空间「' + space.name + '」未绑定仓库工作区 ' + repositoryWorkspaceId + '。')
    const ownerSessionId = repo.owner?.sessionId
    if (!ownerSessionId) throw new ConsultError('OWNER_SESSION_UNAVAILABLE', '仓库负责人尚未登记现任原生会话，无法投递未决咨询。')
    const pending = Object.values(ledger.consults)
      .filter(item => item.spaceId === spaceId && item.repositoryWorkspaceId === repositoryWorkspaceId && item.ownerSessionId === ownerSessionId && isDeliverableConsult(item))
    if (!pending.length) return { delivered: [], errors: [], pending: 0, ownerSessionId }
    const workspace = ctx.workspaceRegistry.get(repo.workspaceId)
    if (!matchesBinding(ctx.workspaceRegistry, workspace, repo)) throw new ConsultError('OWNER_SESSION_UNAVAILABLE', '负责人工作区已变更，拒绝投递未决咨询。')
    assertCurrentEpoch(opEpoch)
    await applyOwnerCharter(space, repo, ownerSessionId, { strict: false, opEpoch, checkDelivery })
    assertCurrentEpoch(opEpoch)
    const delivered = []
    const errors = []
    for (const record of pending) {
      assertCurrentEpoch(opEpoch)
      checkDelivery?.()
      record.ownerId = repo.owner.id
      buildReassignedEnvelope(record, repo, ownerSessionId)
      try {
        const outcome = await deliverConsultLocked(record, opEpoch, checkDelivery)
        delivered.push({ consultId: record.consultId, ownerSessionId, status: record.status, accepted: outcome.accepted === true })
      } catch (error) {
        if (error?.code === 'CLEARED') throw error
        errors.push({ consultId: record.consultId, error: String(error?.message ?? error) })
      }
    }
    const remaining = Object.values(ledger.consults)
      .filter(item => item.spaceId === spaceId && item.repositoryWorkspaceId === repositoryWorkspaceId && item.ownerSessionId === ownerSessionId && isDeliverableConsult(item)).length
    return { delivered, errors, pending: remaining, ownerSessionId }
  }


  function assertAuthorizedSource(space, fromSessionId, repo) {
    if (!fromSessionId) throw new ConsultError('INVALID_SOURCE', '缺少原生调用会话身份，无法确认来源工作区。')
    if (repo.owner?.sessionId === fromSessionId) {
      throw new ConsultError('OWNER_SELF_CONSULT', '负责人不能对自身发起咨询，避免自调用循环。')
    }
    const sources = ctx.workspaceRegistry.list().filter(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(fromSessionId))
    const sourceWorkspace = sources.find(item => matchesBinding(ctx.workspaceRegistry, item, repo)) ?? sources.find(item => matchesBinding(ctx.workspaceRegistry, item, space.coordinationRepo)) ?? sources[0]
    if (!sourceWorkspace) throw new ConsultError('UNKNOWN_SOURCE_WORKSPACE', `发起会话未登记在任何原生工作区：${fromSessionId}`)
    if (matchesBinding(ctx.workspaceRegistry, sourceWorkspace, repo)) return
    // The space manager is registered in spaces.json and pinned to the coordination
    // workspace at creation. Only that exact live session may consult a selected
    // business repository; ordinary sessions in the same workspace retain the
    // single-repository boundary above.
    const coordination = space.multiRepoMode ? space.coordinationRepo : null
    if (coordination && matchesBinding(ctx.workspaceRegistry, sourceWorkspace, coordination)) {
      const claim = typeof resolveManagerClaim === 'function'
        ? resolveManagerClaim(space)
        : (space.managerSessionId ? { claimCount: 1, sessionId: space.managerSessionId } : { claimCount: 0, sessionId: null })
      if (claim?.claimCount > 1) {
        throw new ConsultError('MANAGER_SESSION_CONFLICT', `空间「${space.name}」的主管声明冲突（存在多个不同的主管），拒绝跨仓咨询；请先核对唯一主管。`)
      }
      if (claim?.claimCount === 1 && claim.sessionId === fromSessionId) return
    }
    throw new ConsultError('SOURCE_WORKSPACE_MISMATCH', `发起会话所属工作区 ${sourceWorkspace.id} 与目标仓库工作区 ${repo.workspaceId} 不一致；跨空间/跨仓授权尚未启用。`)
  }

  /**
   * Coordination entry (#33): the space manager's registered main session may hand a
   * whole batch to each repository owner. Normal per-source workspace matching is
   * replaced by the registered-main-session check; the owner session, queue, dedup and
   * reply routing are exactly the #31 machinery.
   */
  function assertCoordinatorSource(space, fromSessionId, repo) {
    if (!fromSessionId) throw new ConsultError('INVALID_SOURCE', '缺少原生调用会话身份，无法确认来源工作区。')
    if (repo.owner?.sessionId === fromSessionId) {
      throw new ConsultError('OWNER_SELF_CONSULT', '负责人不能对自身发起咨询，避免自调用循环。')
    }
    if (!assertCoordinator || assertCoordinator(space.id, fromSessionId) !== true) {
      throw new ConsultError('COORDINATOR_SESSION_REQUIRED', `仅空间「${space.name}」已登记的协调主会话可以发起批量计划交接。`)
    }
  }

  async function ensureOwnerSessionLocked(space, repo, opEpoch = epoch) {
    if (!repo?.owner?.id) throw new ConsultError('OWNER_NOT_CONFIGURED', `仓库「${repo?.displayName ?? repo?.repoName ?? repo?.workspaceId ?? '未知'}」未配置负责人（owner 为空），拒绝创建或恢复负责人会话。`)
    const spaceId = space.id
    const workspace = ctx.workspaceRegistry.get(repo.workspaceId)
    if (!matchesBinding(ctx.workspaceRegistry, workspace, repo)) throw new ConsultError('SOURCE_WORKSPACE_MISMATCH', '负责人工作区已变更，请核对仓库绑定。')
    const existing = repo.owner.sessionId
    if (existing !== null) {
      if (!workspace.sessionIds?.includes(existing)) throw new ConsultError('OWNER_SESSION_UNAVAILABLE', '负责人会话已不属于绑定工作区，请先核对。')
      ownerSessions.set(existing, spaceId)
      rememberOwnerSession(existing, spaceId, repo)
      await applyOwnerCharter(space, repo, existing, { strict: false, opEpoch })
      return { space, ownerSessionId: existing, createdSession: false }
    }
    const created = await ctx.sessionController.create({ workspaceId: repo.workspaceId })
    assertCurrentEpoch(opEpoch)
    const ownerSessionId = created.sessionId
    await ctx.sessionController.rename({ sessionId: ownerSessionId, title: repo.owner.displayName })
    assertCurrentEpoch(opEpoch)
    const liveSession = ctx.sessions.get(ownerSessionId)
    if (liveSession === undefined) throw new ConsultError('OWNER_SESSION_UNAVAILABLE', `新建负责人会话未处于活跃状态：${ownerSessionId}`)
    ctx.permissionPresets.set(liveSession, 'read-only')
    await applyOwnerCharter(space, repo, ownerSessionId, { strict: true, opEpoch })
    store.setOwnerSession({ spaceId, sessionId: ownerSessionId, workspaceId: repo.workspaceId })
    ownerSessions.set(ownerSessionId, spaceId)
    rememberOwnerSession(ownerSessionId, spaceId, repo)
    persist()
    return { space, ownerSessionId, createdSession: true }
  }

  function nativeInboxHasRequest(sessionId, requestId) {
    const live = ctx.sessions.get(sessionId)
    const events = typeof live?.snapshotEvents === 'function' ? live.snapshotEvents() : []
    return events.some(event =>
      (event.type === 'user/message' && event.data?.source?.rpcId === requestId) ||
      (event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) && event.data.inserted.some(message => message?.source?.rpcId === requestId)),
    )
  }

  async function deliverConsultLocked(record, opEpoch = epoch, checkDelivery = null) {
    const owner = currentOwnerRepo(record.ownerSessionId)
    if (!owner || owner.owner?.id !== record.ownerId || owner.workspaceId !== record.repositoryWorkspaceId) {
      throw new ConsultError('OWNER_SESSION_UNAVAILABLE', '负责人工作区或会话归属已变更，拒绝投递。')
    }
    const priorAttemptSameOwner = record.lastAttemptOwnerSessionId === record.ownerSessionId && (record.attempts ?? 0) > 0
    if (record.status === 'delivery-unknown' || priorAttemptSameOwner) {
      const evidence = await findRequestEvidence({
        liveSession: ctx.sessions?.get?.(record.ownerSessionId) ?? null,
        sessionController: ctx.sessionController,
        sessionId: record.ownerSessionId,
        requestId: record.ownerRequestId,
      })
      assertCurrentEpoch(opEpoch)
      checkDelivery?.()
      if (evidence.found) {
        record.delivered = true
        record.status = record.status === 'answered' || record.status === 'reply-pending' ? record.status : 'delivered-to-owner'
        record.deliveryNote = 'confirmed via native request evidence without redelivery'
        delete record.deliveryError
        persist()
        return { accepted: true, delivered: true, status: record.status, reconciled: true }
      }
      if (evidence.unreadable || (checkDelivery && record.status === 'delivery-unknown')) {
        record.delivered = false
        record.status = 'delivery-unknown'
        record.deliveryError = evidence.eventsError ?? evidence.stateError ?? 'native request evidence unreadable'
        persist()
        throw new ConsultError('DELIVERY_UNVERIFIED', `原请求 ${record.ownerRequestId} 在原生会话 ${record.ownerSessionId} 的投递证据暂不可读，已暂缓重投。`)
      }
    }
    checkDelivery?.()
    record.attempts = (record.attempts ?? 0) + 1
    record.lastAttemptOwnerSessionId = record.ownerSessionId
    if (checkDelivery) {
      record.status = 'delivery-unknown'
      persist()
    }
    try {
      const res = await ctx.sessionController.prompt(
        { requestId: record.ownerRequestId, sessionId: record.ownerSessionId, mode: 'queue', content: [{ type: 'text', text: record.envelope }] },
        new AbortController().signal,
      )
      checkDelivery?.()
      if (res?.accepted === true) {
        record.delivered = true
        record.status = 'delivered-to-owner'
        delete record.deliveryError
      } else {
        record.delivered = false
        record.status = 'delivery-rejected'
        record.deliveryError = 'native sessionController.prompt returned accepted: false'
      }
    } catch (error) {
      checkDelivery?.()
      const evidence = await findRequestEvidence({
        liveSession: ctx.sessions?.get?.(record.ownerSessionId) ?? null,
        sessionController: ctx.sessionController,
        sessionId: record.ownerSessionId,
        requestId: record.ownerRequestId,
      })
      checkDelivery?.()
      if (evidence.found || nativeInboxHasRequest(record.ownerSessionId, record.ownerRequestId)) {
        record.delivered = true
        record.status = 'delivered-to-owner'
        record.deliveryNote = 'confirmed via durable inbox events after prompt error'
      } else {
        record.delivered = false
        record.status = 'delivery-unknown'
        record.deliveryError = String(error?.message ?? error)
        assertCurrentEpoch(opEpoch)
        persist()
        throw error
      }
    }
    assertCurrentEpoch(opEpoch)
    persist()
    return { accepted: record.delivered, delivered: record.delivered, status: record.status }
  }

  // Normal (non-coordinator) consults may be buffered by the coalesce service so a
  // busy owner receives one consolidated batch turn instead of many separate
  // prompts. Reply routing is unchanged: each HIVE-REPLY still routes by consultId.
  async function deliverConsultViaCoalesce(record) {
    const submitted = await coalesce.submit({
      kind: 'consult', id: record.consultId, consultId: record.consultId,
      toSessionId: record.ownerSessionId, fromSessionId: record.fromSessionId, fromLabel: record.fromLabel,
      ticket: record.ticket, question: record.question, spaceId: record.spaceId,
      repositoryWorkspaceId: record.repositoryWorkspaceId,
    })
    record.status = submitted.status === 'queued' ? 'coalesce-queued' : submitted.status
    record.delivered = false
    persist()
    return { accepted: true, delivered: false, status: record.status }
  }

  function markCoalescedDelivery(consultId, info) {
    const record = ledger.consults[consultId]
    if (!record || (info?.toSessionId && record.ownerSessionId !== info.toSessionId) || !info?.batchId) return false
    record.delivered = true
    record.status = 'delivered-to-owner'
    record.coalesceBatch = { batchId: info.batchId, requestId: info.requestId ?? null, deliveredAt: info.deliveredAt ?? new Date().toISOString() }
    delete record.deliveryError
    persist()
    return true
  }

  async function submitConsultationLocked(input, opEpoch = epoch) {
    const question = typeof input.question === 'string' ? input.question.trim() : ''
    if (!question || question.length > MAX_QUESTION_CHARS) {
      throw new ConsultError('INVALID_QUESTION', `咨询内容不能为空且不超过 ${MAX_QUESTION_CHARS} 个字符。`)
    }
    const fromSessionId = typeof input.fromSessionId === 'string' ? input.fromSessionId.trim() : ''
    const space = store.getSpace(input.spaceId)
    if (!space) throw new ConsultError('SPACE_NOT_FOUND', `空间不存在：${input.spaceId}`)
    assertSpaceCanConsult(space)
    const repo = targetRepo(space, input.repository)
    const roles = describeSessionRoles({ store, executionStore, intakeStore, ownerHandoverStore, managerHandoverStore, space, sessionId: fromSessionId })
    if (roles.current.length === 0 && roles.retired.length > 0) {
      const labels = roles.retired.map(item => item.kind === 'executor' ? `执行者(${item.ticket})` : item.kind === 'owner' ? `负责人(${item.repoKey})` : '主管').join('、')
      throw new ConsultError('ROLE_RETIRED', `会话 ${fromSessionId} 的原角色已交接（${labels}），不再以旧身份发起新业务咨询。`)
    }
    if (input.coordinator) assertCoordinatorSource(space, fromSessionId, repo)
    else assertAuthorizedSource(space, fromSessionId, repo)
    const consultId = typeof input.consultId === 'string' && input.consultId.trim() !== '' ? input.consultId.trim() : `consult-${randomUUID()}`
    const ownerRequestId = `hive:consult:${consultId}`
    const existing = ledger.consults[consultId]
    if (existing !== undefined) {
      const existingTarget = existing.repositoryWorkspaceId ?? space.repo?.workspaceId ?? null
      if ((existing.ticket ?? null) !== (input.ticket?.trim() || null) || existing.spaceId !== input.spaceId || existing.fromSessionId !== fromSessionId || existing.question !== question || existingTarget !== repo.workspaceId) {
        throw new ConsultError('CONSULT_CONFLICT', `咨询 ID ${consultId} 已被其他来源、目标仓库或问题占用。`)
      }
      if (existing.delivered === true) {
        return { accepted: true, duplicate: true, retried: false, delivered: true, consultId, ownerRequestId: existing.ownerRequestId, ownerSessionId: existing.ownerSessionId, ownerId: existing.ownerId, createdSession: false, status: existing.status, formalSlotUsed: false }
      }
      const retryCapCheck = checkConsultWriteCapability({ ctx, repo, question, input })
      if (!retryCapCheck.allowed) throw new ConsultError(retryCapCheck.code, retryCapCheck.message, retryCapCheck.details)
      const outcome = !input.coordinator && !existing.lastAttemptOwnerSessionId && coalesce?.shouldQueue('consult', consultId, existing.ownerSessionId) ? await deliverConsultViaCoalesce(existing) : await deliverConsultLocked(existing, opEpoch)
      if (outcome.reconciled === true) {
        return { accepted: true, duplicate: true, retried: false, delivered: true, reconciled: true, consultId, ownerRequestId: existing.ownerRequestId, ownerSessionId: existing.ownerSessionId, ownerId: existing.ownerId, createdSession: false, status: existing.status, formalSlotUsed: false }
      }
      return { ...outcome, duplicate: false, retried: true, consultId, ownerRequestId, ownerSessionId: existing.ownerSessionId, ownerId: existing.ownerId, createdSession: false, status: outcome.status, formalSlotUsed: false }
    }

    const capCheck = checkConsultWriteCapability({ ctx, repo, question, input })
    if (!capCheck.allowed) throw new ConsultError(capCheck.code, capCheck.message, capCheck.details)

    const { ownerSessionId, createdSession } = await ensureOwnerSessionLocked(space, repo, opEpoch)
    assertCurrentEpoch(opEpoch)
    const currentSpace = store.getSpace(input.spaceId)
    if (!currentSpace || spaceLifecycleOf(currentSpace) !== 'active') throw new ConsultError('SPACE_NOT_ACTIVE', '咨询期间空间已不可用。')
    const currentRepo = targetRepo(currentSpace, input.repository)
    if (currentRepo.workspaceId !== repo.workspaceId || currentRepo.owner.id !== repo.owner.id || currentRepo.owner.sessionId !== ownerSessionId) {
      throw new ConsultError('OWNER_SESSION_UNAVAILABLE', '咨询期间负责人归属发生变化，取消投递。')
    }
    if (input.coordinator) assertCoordinatorSource(currentSpace, fromSessionId, currentRepo)
    else assertAuthorizedSource(currentSpace, fromSessionId, currentRepo)
    const memberships = ctx.workspaceRegistry.list().filter(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(fromSessionId))
    const sourceWorkspace = memberships.find(item => matchesBinding(ctx.workspaceRegistry, item, repo)) ?? memberships.find(item => matchesBinding(ctx.workspaceRegistry, item, currentSpace.coordinationRepo))
    const fromLabel = typeof input.fromLabel === 'string' && input.fromLabel.trim() !== '' ? input.fromLabel.trim() : fromSessionId
    const ticket = typeof input.ticket === 'string' && input.ticket.trim() !== '' ? input.ticket.trim() : null
    const fromRole = (() => {
      if (input.coordinator) return { kind: 'manager', sessionId: fromSessionId }
      const ownerRole = roles.current.find(item => item.kind === 'owner' && item.repoKey === repositoryKey(repo))
      if (ownerRole) return { kind: 'owner', sessionId: fromSessionId, repoKey: ownerRole.repoKey }
      const managerRole = roles.current.find(item => item.kind === 'manager')
      if (managerRole) return { kind: 'manager', sessionId: fromSessionId }
      const executorRoles = roles.current.filter(item => item.kind === 'executor')
      if (executorRoles.length > 0) {
        const provided = ticket
        if (provided !== null) {
          const inputRef = ticketRef(provided)
          const matched = inputRef === null ? null : executorRoles.find(role => {
            const roleRef = ticketRef(role.ticket)
            if (roleRef === null) return false
            if (roleRef.owner.toLowerCase() !== inputRef.owner.toLowerCase() || roleRef.repo.toLowerCase() !== inputRef.repo.toLowerCase() || roleRef.number !== inputRef.number) return false
            if (inputRef.host !== null && role.repoKey) {
              const host = String(role.repoKey).split('/')[0]
              if (host.toLowerCase() !== inputRef.host.toLowerCase()) return false
            }
            return true
          }) ?? null
          if (matched === null) throw new ConsultError('TICKET_MISMATCH', `会话 ${fromSessionId} 当前不负责工单 ${provided}，不能以该执行者身份发起咨询。`)
          return { kind: 'executor', sessionId: fromSessionId, ticket: matched.ticket }
        }
        if (executorRoles.length > 1) {
          throw new ConsultError('TICKET_REQUIRED', `会话 ${fromSessionId} 同时负责多张工单（${executorRoles.map(item => item.ticket).join('、')}），发起咨询必须显式提供本次工单 ticket。`)
        }
        return { kind: 'executor', sessionId: fromSessionId, ticket: executorRoles[0].ticket }
      }
      return { kind: 'member', sessionId: fromSessionId }
    })()
    const envelope = '[HIVE-CONSULT-REQUEST] ' + JSON.stringify({
      consultId,
      spaceId: space.id,
      repoName: repo.repoName,
      repositoryWorkspaceId: repo.workspaceId,
      question,
      ticket,
      fromSessionId,
      fromLabel,
      toSessionId: ownerSessionId,
      ownerId: repo.owner.id,
    })
    const record = {
      consultId, ownerRequestId, spaceId: space.id, ownerId: repo.owner.id, ownerSessionId, repositoryWorkspaceId: repo.workspaceId,
      targetWorkspaceId: sourceWorkspace?.id ?? repo.workspaceId, fromRole,
      fromSessionId, fromLabel, question, ticket, envelope,
      createdAt: new Date().toISOString(), status: 'queued', delivered: false, attempts: 0, replyId: null,
    }
    ledger.consults[consultId] = record
    persist()
    const outcome = !input.coordinator && !record.lastAttemptOwnerSessionId && coalesce?.shouldQueue('consult', consultId, record.ownerSessionId) ? await deliverConsultViaCoalesce(record) : await deliverConsultLocked(record, opEpoch)
    return { ...outcome, duplicate: false, retried: false, consultId, ownerRequestId, ownerSessionId, ownerId: record.ownerId, createdSession, status: outcome.status, formalSlotUsed: false }
  }

  function defaultReplyRequestId(reply, replyId) {
    const legacyReplyId = `reply:${reply.consultId}`
    return reply.replyRequestId
      ?? (replyId === legacyReplyId ? `hive:reply:${reply.consultId}` : `hive:${replyId}`)
  }

  function prepareReplyTarget(reply) {
    const space = store.getSpace(reply.spaceId)
    // Older pending replies predate repositoryWorkspaceId; the consult record is authoritative.
    // Coordinator handoffs (#33) reply to the calling coordination workspace, not the consulted repo's.
    const consultRecord = ledger.consults[reply.consultId]
    const replyingOwner = currentOwnerRepo(reply.fromSessionId)
    if (!replyingOwner || (consultRecord?.ownerId && replyingOwner.owner?.id !== consultRecord.ownerId)
      || (consultRecord?.repositoryWorkspaceId && replyingOwner.workspaceId !== consultRecord.repositoryWorkspaceId)) {
      throw new ConsultError('OWNER_SESSION_UNAVAILABLE', '原负责人会话已失效或其仓库归属已变化，拒绝路由答复。')
    }
    const targetWorkspaceId = consultRecord?.targetWorkspaceId ?? reply.repositoryWorkspaceId ?? consultRecord?.repositoryWorkspaceId ?? space?.repo?.workspaceId
    const targetRepo = space && allSpaceRepos(space).find(item => item.workspaceId === targetWorkspaceId)
    const originRole = reply.fromRole ?? consultRecord?.fromRole ?? null
    if (originRole && originRole.kind !== 'member') {
      const currentOrigin = resolveCurrentRoleSession({
        store, executionStore, intakeStore, space,
        role: originRole.kind,
        ticket: originRole.ticket ?? consultRecord?.ticket ?? reply.ticket,
        repoKey: originRole.repoKey ?? null,
      })
      if (!currentOrigin) {
        reply.routed = false
        reply.status = 'route-forbidden'
        reply.routeError = `原发起角色（${originRole.kind}）已交接且没有当前有效会话，拒绝回投。`
        persist()
        return { ok: false, result: { accepted: false, duplicate: false, routed: false, replyId: reply.replyId, status: reply.status, error: reply.routeError } }
      }
      if (reply.toSessionId !== currentOrigin) reply.reroutedFromSessionId = reply.toSessionId
      reply.toSessionId = currentOrigin
    }
    const target = targetRepo && ctx.workspaceRegistry.get(targetWorkspaceId)
    const liveWorkspaces = ctx.workspaceRegistry.list().filter(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(reply.toSessionId))
    const boundRepos = space ? allSpaceRepos(space) : []
    const stillMember = (matchesBinding(ctx.workspaceRegistry, target, targetRepo) && target.sessionIds?.includes(reply.toSessionId))
      || liveWorkspaces.some(liveW => boundRepos.some(repo => matchesBinding(ctx.workspaceRegistry, liveW, repo)))
    if (!stillMember || reply.toSessionId === reply.fromSessionId) {
      reply.routed = false
      reply.status = 'route-forbidden'
      reply.routeError = `原发起会话已不在绑定工作区内，拒绝回投：${reply.toSessionId}`
      persist()
      return { ok: false, result: { accepted: false, duplicate: false, routed: false, replyId: reply.replyId, status: reply.status, error: reply.routeError } }
    }
    return { ok: true, consultRecord, replyRequestId: defaultReplyRequestId(reply, reply.replyId) }
  }

  function applyReplyRoutedState(reply, replyId, replyRequestId, { note = null, routedAt = new Date().toISOString() } = {}) {
    reply.replyRequestId = replyRequestId
    reply.routed = true
    reply.status = 'routed-to-origin'
    reply.routedAt = routedAt
    delete reply.routeError
    if (note) reply.routeNote = note
    const consult = ledger.consults[reply.consultId]
    if (consult) {
      consult.status = 'answered'
      const ids = Array.isArray(consult.replyIds) ? consult.replyIds : (consult.replyId ? [consult.replyId] : [])
      if (!ids.includes(replyId)) consult.replyIds = [...ids, replyId]
      if (!consult.replyId) consult.replyId = replyId
    }
  }

  function notifyReplyRouted(reply, replyId) {
    // A routed formal receipt is new persisted confirmation evidence even
    // when the intake record itself was not rewritten. Let production wiring
    // re-evaluate the same dispatch gate; tests and callers without capacity
    // observe no extra side effect, and an observer failure never reverses
    // or duplicates an already routed reply.
    try { if (reply.planReceipt && typeof onReplyRouted === 'function') onReplyRouted({ replyId, consultId: reply.consultId, routed: true }) } catch { /* notification only */ }
  }

  async function routeReplyLocked(replyId, opEpoch = epoch) {
    const reply = ledger.replies[replyId]
    if (reply === undefined) throw new ConsultError('REPLY_NOT_FOUND', `答复记录不存在：${replyId}`)
    if (reply.routed === true) return { accepted: true, duplicate: true, routed: true, replyId, status: reply.status }
    const prep = prepareReplyTarget(reply)
    if (!prep.ok) return prep.result
    const { consultRecord, replyRequestId } = prep
    const markRouted = note => {
      assertCurrentEpoch(opEpoch)
      applyReplyRoutedState(reply, replyId, replyRequestId, { note })
      persist()
      notifyReplyRouted(reply, replyId)
      return { accepted: true, duplicate: false, routed: true, replyId, status: reply.status }
    }
    // Reconcile any previous batched delivery before ever retrying a single reply.
    if (reply.replyBatch?.requestId) {
      const batchEvidence = await findRequestEvidence({
        liveSession: ctx.sessions?.get?.(reply.toSessionId) ?? null,
        sessionController: ctx.sessionController,
        sessionId: reply.toSessionId,
        requestId: reply.replyBatch.requestId,
      })
      assertCurrentEpoch(opEpoch)
      if (batchEvidence.found) {
        const batch = ledger.replyBatches[reply.replyBatch.batchId]
        const routedAt = new Date().toISOString()
        if (batch && batch.status !== 'delivered') {
          batch.status = 'delivered'
          batch.deliveredAt = batch.deliveredAt ?? routedAt
          delete batch.error
        }
        return { ...markRouted('confirmed via native batch request evidence without redelivery'), duplicate: true, reconciled: true }
      }
      if (batchEvidence.unreadable || !batchEvidence.provenAbsent) {
        reply.routed = false
        reply.status = 'delivery-unknown'
        reply.routeError = `批量答复投递 ${reply.replyBatch.requestId} 在原生会话 ${reply.toSessionId} 的证据暂不可读，已暂缓重投。`
        persist()
        return { accepted: false, duplicate: false, routed: false, needsVerification: true, replyId, status: reply.status, error: reply.routeError }
      }
      delete reply.replyBatch
    }
    const envelope = replyEnvelope(reply, consultRecord, replyId, replyRequestId)
    const priorRouteSameTarget = reply.lastTargetSessionId === reply.toSessionId && (reply.routeAttempts ?? 0) > 0
    if (reply.status === 'route-failed' || reply.status === 'delivery-unknown' || priorRouteSameTarget) {
      const evidence = await findRequestEvidence({
        liveSession: ctx.sessions?.get?.(reply.toSessionId) ?? null,
        sessionController: ctx.sessionController,
        sessionId: reply.toSessionId,
        requestId: replyRequestId,
      })
      assertCurrentEpoch(opEpoch)
      if (evidence.found) return { ...markRouted('confirmed via native request evidence without redelivery'), duplicate: true, reconciled: true }
      if (evidence.unreadable) {
        reply.routed = false
        reply.status = 'route-failed'
        reply.routeError = `答复投递 ${replyRequestId} 在原生会话 ${reply.toSessionId} 的证据暂不可读，已暂缓重投。`
        persist()
        return { accepted: false, duplicate: false, routed: false, needsVerification: true, replyId, status: reply.status, error: reply.routeError }
      }
    }
    reply.routeAttempts = (reply.routeAttempts ?? 0) + 1
    reply.lastTargetSessionId = reply.toSessionId
    try {
      const res = await ctx.sessionController.prompt(
        { requestId: replyRequestId, sessionId: reply.toSessionId, mode: 'queue', content: [{ type: 'text', text: envelope }] },
        new AbortController().signal,
      )
      if (res?.accepted === true) return markRouted()
      reply.routed = false
      reply.status = 'route-rejected'
      reply.routeError = 'native sessionController.prompt returned accepted: false'
    } catch (error) {
      const evidence = await findRequestEvidence({
        liveSession: ctx.sessions?.get?.(reply.toSessionId) ?? null,
        sessionController: ctx.sessionController,
        sessionId: reply.toSessionId,
        requestId: replyRequestId,
      })
      if (evidence.found || nativeInboxHasRequest(reply.toSessionId, replyRequestId)) return markRouted('confirmed via durable inbox events after prompt error')
      reply.routed = false
      reply.status = 'route-failed'
      reply.routeError = String(error?.message ?? error)
    }
    assertCurrentEpoch(opEpoch)
    persist()
    return { accepted: false, duplicate: false, routed: false, replyId, status: reply.status, error: reply.routeError }
  }

  async function queueReplyForBatchLocked(replyId, opEpoch = epoch) {
    const reply = ledger.replies[replyId]
    if (reply === undefined) throw new ConsultError('REPLY_NOT_FOUND', `答复记录不存在：${replyId}`)
    if (reply.routed === true) return { accepted: true, duplicate: true, routed: true, replyId, status: reply.status }
    if (reply.status === 'delivery-unknown' || reply.status === 'reply-batching') {
      const probeId = reply.replyBatch?.requestId ?? defaultReplyRequestId(reply, replyId)
      const evidence = await findRequestEvidence({
        liveSession: ctx.sessions?.get?.(reply.toSessionId) ?? null,
        sessionController: ctx.sessionController,
        sessionId: reply.toSessionId,
        requestId: probeId,
      })
      assertCurrentEpoch(opEpoch)
      if (evidence.found) {
        const routedAt = new Date().toISOString()
        if (reply.replyBatch?.batchId) {
          const batch = ledger.replyBatches[reply.replyBatch.batchId]
          if (batch && batch.status !== 'delivered') {
            batch.status = 'delivered'
            batch.deliveredAt = batch.deliveredAt ?? routedAt
            delete batch.error
          }
        }
        applyReplyRoutedState(reply, replyId, defaultReplyRequestId(reply, replyId), { note: 'confirmed via native request evidence without redelivery', routedAt })
        persist()
        notifyReplyRouted(reply, replyId)
        return { accepted: true, duplicate: true, routed: true, reconciled: true, replyId, status: reply.status }
      }
      return { accepted: false, duplicate: false, routed: false, needsVerification: true, replyId, status: reply.status }
    }
    const prep = prepareReplyTarget(reply)
    if (!prep.ok) return prep.result
    reply.replyRequestId = prep.replyRequestId
    if (reply.status === 'reply-queued') {
      scheduleReplyBatchFlush(reply.toSessionId)
      return { accepted: true, duplicate: true, routed: false, queued: true, replyId, status: 'reply-queued' }
    }
    reply.status = 'reply-queued'
    reply.routed = false
    reply.queuedAt = new Date().toISOString()
    persist()
    scheduleReplyBatchFlush(reply.toSessionId)
    return { accepted: true, duplicate: false, routed: false, queued: true, replyId, status: 'reply-queued' }
  }

  function shouldBatchReply(reply, toSessionId = reply?.toSessionId) {
    if (!replyBatchConfig.enabled || !reply || !toSessionId) return false
    if (replyBatchConfig.alwaysBatch) return true
    if (ctx.agents?.get?.(toSessionId)?.status === 'running') return true
    const hasQueued = Object.values(ledger.replies).some(item =>
      item?.replyId !== reply.replyId
      && item.spaceId === reply.spaceId
      && item.toSessionId === toSessionId
      && (item.status === 'reply-queued' || item.status === 'reply-batching')
      && item.routed !== true,
    )
    if (hasQueued) return true
    const consultRecord = ledger.consults[reply.consultId]
    const originIsManager = (reply.fromRole ?? consultRecord?.fromRole)?.kind === 'manager'
    const activeConsults = Object.values(ledger.consults).filter(item =>
      item?.spaceId === reply.spaceId
      && item.status !== 'answered'
      && (
        item.fromSessionId === toSessionId
        || (consultRecord?.fromSessionId && item.fromSessionId === consultRecord.fromSessionId)
        || (originIsManager && item.fromRole?.kind === 'manager')
      ),
    ).length
    if (activeConsults > 1) return true
    const activeReplies = Object.values(ledger.replies).filter(item =>
      item?.spaceId === reply.spaceId
      && item.toSessionId === toSessionId
      && item.routed !== true,
    ).length
    return activeReplies > 1
  }

  async function dispatchReplyLocked(replyId, opEpoch = epoch) {
    const reply = ledger.replies[replyId]
    if (reply && shouldBatchReply(reply)) {
      return queueReplyForBatchLocked(replyId, opEpoch)
    }
    return routeReplyLocked(replyId, opEpoch)
  }

  async function flushReplyBatchesLocked(targetSessionId = null, opEpoch = epoch) {
    assertCurrentEpoch(opEpoch)
    const summary = { deliveredBatches: 0, deliveredReplies: 0, failedBatches: 0, unknownBatches: 0, singleDelivered: 0 }
    if (disposed) return summary
    const queued = Object.values(ledger.replies).filter(reply =>
      reply?.status === 'reply-queued' && reply.routed !== true && (!targetSessionId || reply.toSessionId === targetSessionId),
    )
    if (queued.length === 0) return summary
    const groups = new Map()
    for (const reply of queued) {
      let prep
      try {
        prep = prepareReplyTarget(reply)
      } catch (error) {
        reply.routed = false
        reply.status = 'route-forbidden'
        reply.routeError = String(error?.message ?? error)
        persist()
        continue
      }
      if (!prep.ok) continue
      const key = `${reply.spaceId}::${reply.toSessionId}`
      if (!groups.has(key)) groups.set(key, { spaceId: reply.spaceId, toSessionId: reply.toSessionId, items: [] })
      groups.get(key).items.push({ reply, consultRecord: prep.consultRecord, replyId: reply.replyId, replyRequestId: prep.replyRequestId })
    }
    for (const group of groups.values()) {
      assertCurrentEpoch(opEpoch)
      const chunks = chunkReplyItems(group.items, replyBatchConfig)
      for (const chunk of chunks) {
        assertCurrentEpoch(opEpoch)
        // Queued replies survive pause and unload. Recheck before each native prompt.
        const space = store.getSpace(group.spaceId)
        if (disposed || !space || spaceLifecycleOf(space) !== 'active' || (assertSpaceActive && !assertSpaceActive(group.spaceId))) break
        if (chunk.length === 1) {
          const outcome = await routeReplyLocked(chunk[0].replyId, opEpoch)
          if (outcome?.routed === true) {
            summary.singleDelivered += 1
            summary.deliveredReplies += 1
          } else if (outcome?.needsVerification === true || chunk[0].reply.status === 'delivery-unknown') {
            summary.unknownBatches += 1
          } else {
            summary.failedBatches += 1
          }
          continue
        }
        const nowIso = new Date().toISOString()
        const batchId = 'rbatch-' + randomUUID()
        const requestId = REPLY_BATCH_REQUEST_PREFIX + batchId
        const envelope = formatReplyBatchEnvelope({ batchId, requestId, spaceId: group.spaceId, toSessionId: group.toSessionId, items: chunk })
        const batch = {
          batchId,
          requestId,
          spaceId: group.spaceId,
          toSessionId: group.toSessionId,
          replyIds: chunk.map(item => item.replyId),
          consultIds: chunk.map(item => item.reply.consultId),
          count: chunk.length,
          status: 'sending',
          attempts: 1,
          createdAt: nowIso,
          deliveredAt: null,
          error: null,
          envelope,
        }
        ledger.replyBatches[batchId] = batch
        for (const item of chunk) {
          const { reply, replyRequestId } = item
          reply.replyRequestId = replyRequestId
          reply.status = 'reply-batching'
          reply.routeAttempts = (reply.routeAttempts ?? 0) + 1
          reply.lastTargetSessionId = group.toSessionId
          reply.replyBatch = { batchId, requestId, count: chunk.length }
        }
        persist()
        let res = null
        let sendError = null
        try {
          res = await ctx.sessionController.prompt(
            { requestId, sessionId: group.toSessionId, mode: 'queue', content: [{ type: 'text', text: envelope }] },
            new AbortController().signal,
          )
        } catch (error) {
          sendError = error
        }
        assertCurrentEpoch(opEpoch)
        if (sendError === null && res?.accepted === true) {
          const deliveredAt = new Date().toISOString()
          batch.status = 'delivered'
          batch.deliveredAt = deliveredAt
          batch.error = null
          for (const item of chunk) {
            item.reply.replyBatch = { batchId, requestId, count: chunk.length, deliveredAt }
            applyReplyRoutedState(item.reply, item.replyId, item.replyRequestId, { routedAt: deliveredAt })
          }
          persist()
          summary.deliveredBatches += 1
          summary.deliveredReplies += chunk.length
          for (const item of chunk) notifyReplyRouted(item.reply, item.replyId)
        } else if (sendError !== null) {
          const evidence = await findRequestEvidence({
            liveSession: ctx.sessions?.get?.(group.toSessionId) ?? null,
            sessionController: ctx.sessionController,
            sessionId: group.toSessionId,
            requestId,
          })
          assertCurrentEpoch(opEpoch)
          if (evidence.found || nativeInboxHasRequest(group.toSessionId, requestId)) {
            const deliveredAt = new Date().toISOString()
            batch.status = 'delivered'
            batch.deliveredAt = deliveredAt
            batch.error = null
            for (const item of chunk) {
              item.reply.replyBatch = { batchId, requestId, count: chunk.length, deliveredAt }
              applyReplyRoutedState(item.reply, item.replyId, item.replyRequestId, { note: 'confirmed via durable inbox events after prompt error', routedAt: deliveredAt })
            }
            persist()
            summary.deliveredBatches += 1
            summary.deliveredReplies += chunk.length
            for (const item of chunk) notifyReplyRouted(item.reply, item.replyId)
          } else {
            batch.status = 'delivery-unknown'
            batch.error = String(sendError?.message ?? sendError)
            for (const item of chunk) {
              item.reply.routed = false
              item.reply.status = 'delivery-unknown'
              item.reply.routeError = batch.error
            }
            persist()
            summary.unknownBatches += 1
          }
        } else {
          batch.status = 'delivery-failed'
          batch.error = 'native sessionController.prompt returned accepted: false'
          for (const item of chunk) {
            delete item.reply.replyBatch
            item.reply.routed = false
            item.reply.status = 'route-rejected'
            item.reply.routeError = batch.error
          }
          persist()
          summary.failedBatches += 1
        }
      }
    }
    return summary
  }

  async function handleOwnerAssistant(sessionId, event, envelopes, opEpoch = epoch) {
    if (!currentOwnerRepo(sessionId)) {
      forgetOwnerSession(sessionId)
      return
    }
    for (const [envelopeIndex, envelope] of envelopes.entries()) {
      assertCurrentEpoch(opEpoch)
      const consultId = typeof envelope.consultId === 'string' ? envelope.consultId : ''
      const consult = ledger.consults[consultId]
      if (consult === undefined || consult.ownerSessionId !== sessionId) {
        ledger.orphanReplies.push({ observedAt: new Date().toISOString(), ownerSessionId: sessionId, consultId, ownerEventSeq: event.seq })
        persist()
        continue
      }
      if (consult.status === 'coalesce-queued' || consult.coalesceBatch) {
        const requestId = consult.coalesceBatch?.requestId
        const proof = requestId && await findRequestEvidence({ liveSession: ctx.sessions?.get?.(sessionId), sessionController: ctx.sessionController, sessionId, requestId })
        assertCurrentEpoch(opEpoch)
        if (!proof?.found || !currentOwnerRepo(sessionId)) {
          ledger.orphanReplies.push({ observedAt: new Date().toISOString(), ownerSessionId: sessionId, consultId, ownerEventSeq: event.seq, reason: 'batch-not-confirmed' })
          persist()
          continue
        }
      }
      const replyTicket = typeof envelope.ticket === 'string' ? envelope.ticket.trim() : ''
      if (replyTicket !== '' && consult.ticket && !sameTicketReference(replyTicket, consult.ticket)) {
        ledger.orphanReplies.push({ observedAt: new Date().toISOString(), ownerSessionId: sessionId, consultId, ownerEventSeq: event.seq, reason: 'ticket-mismatch' })
        persist()
        continue
      }
      if (typeof envelope.answer !== 'string' || envelope.answer.trim() === '') {
        ledger.orphanReplies.push({ observedAt: new Date().toISOString(), ownerSessionId: sessionId, consultId, ownerEventSeq: event.seq, reason: 'empty-answer' })
        persist()
        continue
      }
      const answer = typeof envelope.answer === 'string' ? envelope.answer : ''
      const receipt = envelope.planReceipt !== null && typeof envelope.planReceipt === 'object' && !Array.isArray(envelope.planReceipt)
        ? structuredClone(envelope.planReceipt)
        : null
      const samePriorReply = Object.values(ledger.replies).find(item => item.consultId === consultId
        && item.fromSessionId === sessionId && item.answer === answer
        && JSON.stringify(item.planReceipt ?? null) === JSON.stringify(receipt))
      if (samePriorReply) {
        // Native events can be replayed after reconnect/recovery. The same owner
        // answer is one durable consultation reply; only an actual new answer or
        // a changed formal receipt becomes the next history entry.
        if (samePriorReply.routed !== true) {
          await dispatchReplyLocked(samePriorReply.replyId, opEpoch)
        }
        assertCurrentEpoch(opEpoch)
        continue
      }
      const legacyReplyId = `reply:${consultId}`
      // Each consult independently owns its legacy first-reply id. A single owner
      // turn may carry replies for several consults in any envelope order.
      const replyId = ledger.replies[legacyReplyId] === undefined
        ? legacyReplyId
        : `reply:${consultId}:event:${event.seq}:${envelopeIndex}`
      const reply = {
        replyId, consultId, spaceId: consult.spaceId,
        fromSessionId: sessionId, toSessionId: consult.fromSessionId,
        question: consult.question, ticket: consult.ticket,
        repositoryWorkspaceId: consult.repositoryWorkspaceId ?? null,
        answer,
        ...(receipt ? { planReceipt: receipt } : {}),
        ownerEventSeq: event.seq, observedAt: new Date().toISOString(), routed: false, status: 'pending-route',
      }
      ledger.replies[replyId] = reply
      consult.status = 'reply-pending'
      // Keep insertion history immutable; replyId/replyIds point to the latest
      // recorded reply for compatibility, never replace an earlier ledger row.
      consult.replyId = replyId
      consult.replyIds = [...(Array.isArray(consult.replyIds) ? consult.replyIds : []), replyId]
      persist()
      await dispatchReplyLocked(replyId, opEpoch)
      assertCurrentEpoch(opEpoch)
    }
  }

  ctx.on('session/event', (session, event) => {
    const spaceId = ownerSessions.get(session.id)
    if (spaceId === undefined || event.type !== 'assistant/message') return
    if (!currentOwnerRepo(session.id)) {
      forgetOwnerSession(session.id)
      return
    }
    const text = messageText(event.data?.message)
    if (!text.includes('HIVE-REPLY')) return
    const envelopes = parseEnvelopes(text, 'HIVE-REPLY')
    if (envelopes.length > 0) schedule(opEpoch => handleOwnerAssistant(session.id, event, envelopes, opEpoch))
  })

  function currentOwnerRepo(sessionId) {
    const space = store.getSpace(ownerSpaceBySession.get(sessionId))
    if (!space) { forgetOwnerSession(sessionId); return null }
    const repos = allSpaceRepos(space)
    const byKey = ownerRepoBySession.get(sessionId)
    const repo = repos.find(item => byKey && repositoryKey(item) === byKey) ?? repos.find(item => item.owner?.sessionId === sessionId)
    // While a newly created owner session is still being prepared, its profile
    // exists before setOwnerSession persists the native ID. A converted or
    // removed owner has no owner profile at all and is always invalid.
    if (!repo?.owner || (repo.owner.sessionId !== null && repo.owner.sessionId !== sessionId)) { forgetOwnerSession(sessionId); return null }
    const workspace = ctx.workspaceRegistry.get(repo.workspaceId)
    if (!matchesBinding(ctx.workspaceRegistry, workspace, repo) || !workspace.sessionIds?.includes(sessionId)) {
      forgetOwnerSession(sessionId)
      return null
    }
    return repo
  }


  if (replyBatchConfig.enabled) {
    for (const reply of Object.values(ledger.replies)) {
      if (reply?.status === 'reply-queued' && reply.routed !== true && reply.toSessionId) scheduleReplyBatchFlush(reply.toSessionId)
    }
  }

  function preflightConsultations({ requests = [] } = {}) {
    const items = []
    const allowed = []
    const blocked = []
    let readOnlyWriteBlockedCount = 0
    const list = Array.isArray(requests) ? requests : []
    for (let index = 0; index < list.length; index += 1) {
      const input = list[index] ?? {}
      const question = typeof input.question === 'string' ? input.question.trim() : ''
      const fromSessionId = typeof input.fromSessionId === 'string' ? input.fromSessionId.trim() : ''
      const base = { index, spaceId: input.spaceId ?? null, repository: input.repository ?? null, consultId: input.consultId ?? null, ticket: input.ticket ?? null }
      try {
        if (!question || question.length > MAX_QUESTION_CHARS) {
          throw new ConsultError('INVALID_QUESTION', `咨询内容不能为空且不超过 ${MAX_QUESTION_CHARS} 个字符。`)
        }
        const space = store.getSpace(input.spaceId)
        if (!space) throw new ConsultError('SPACE_NOT_FOUND', `空间不存在：${input.spaceId}`)
        assertSpaceCanConsult(space)
        const repo = targetRepo(space, input.repository)
        const roles = describeSessionRoles({ store, executionStore, intakeStore, ownerHandoverStore, managerHandoverStore, space, sessionId: fromSessionId })
        if (roles.current.length === 0 && roles.retired.length > 0) {
          const labels = roles.retired.map(item => item.kind === 'executor' ? `执行者(${item.ticket})` : item.kind === 'owner' ? `负责人(${item.repoKey})` : '主管').join('、')
          throw new ConsultError('ROLE_RETIRED', `会话 ${fromSessionId} 的原角色已交接（${labels}），不再以旧身份发起新业务咨询。`)
        }
        if (input.coordinator) assertCoordinatorSource(space, fromSessionId, repo)
        else assertAuthorizedSource(space, fromSessionId, repo)
        const capCheck = checkConsultWriteCapability({ ctx, repo, question, input })
        if (!capCheck.allowed) {
          readOnlyWriteBlockedCount += 1
          const entry = { ...base, allowed: false, code: capCheck.code, message: capCheck.message, details: capCheck.details }
          items.push(entry)
          blocked.push(entry)
          continue
        }
        const entry = { ...base, allowed: true, repositoryWorkspaceId: repo.workspaceId, ownerId: repo.owner.id, ownerSessionId: repo.owner.sessionId, capability: capCheck.capability, detection: capCheck.detection }
        items.push(entry)
        allowed.push(entry)
      } catch (error) {
        const entry = { ...base, allowed: false, code: error?.code ?? 'PREFLIGHT_FAILED', message: String(error?.message ?? error), ...(error?.details ? { details: error.details } : {}) }
        items.push(entry)
        blocked.push(entry)
      }
    }
    const total = items.length
    const allowedCount = allowed.length
    const blockedCount = blocked.length
    const summary = formatBatchPreflightSummary({ total, allowedCount, blockedCount, readOnlyWriteBlockedCount })
    return { ok: blockedCount === 0, total, allowedCount, blockedCount, readOnlyWriteBlockedCount, configEntry: OWNER_WRITE_CONFIG_ENTRY, summary, allowed, blocked, items }
  }

  function submitConsultationBatch({ requests = [], allowPartial = false, throwOnPreflightFailure = false } = {}) {
    return enqueue(async opEpoch => {
      const preflight = preflightConsultations({ requests })
      if (!allowPartial && preflight.blockedCount > 0) {
        if (throwOnPreflightFailure) {
          const firstCode = preflight.blocked[0]?.code ?? 'OWNER_READ_ONLY_WRITE_REQUEST'
          throw new ConsultError(firstCode, preflight.summary, { preflight })
        }
        return { accepted: false, preflightFailed: true, status: 'preflight-blocked', sentCount: 0, queuedCount: 0, deliveredCount: 0, failedCount: 0, ...preflight, deliveries: [] }
      }
      const deliveries = []
      let sentCount = 0
      let queuedCount = 0
      let deliveredCount = 0
      let failedCount = 0
      for (const item of preflight.allowed) {
        assertCurrentEpoch(opEpoch)
        const input = requests[item.index]
        try {
          const outcome = await submitConsultationLocked(input, opEpoch)
          sentCount += 1
          if (outcome.delivered === true) deliveredCount += 1
          else if (outcome.accepted === true) queuedCount += 1
          deliveries.push({ index: item.index, consultId: outcome.consultId, ok: true, ...outcome })
        } catch (error) {
          if (error?.code === 'CLEARED') throw error
          failedCount += 1
          deliveries.push({ index: item.index, consultId: input?.consultId ?? null, ok: false, code: error?.code ?? 'SUBMIT_FAILED', error: String(error?.message ?? error) })
        }
      }
      const accepted = sentCount > 0 && failedCount === 0 && (allowPartial || preflight.blockedCount === 0)
      const status = preflight.blockedCount > 0 && sentCount > 0
        ? 'partial-delivered'
        : failedCount > 0
          ? 'partial-failed'
          : deliveredCount > 0 || queuedCount > 0
            ? 'submitted'
            : 'preflight-blocked'
      return { accepted, preflightFailed: false, status, sentCount, queuedCount, deliveredCount, failedCount, ...preflight, deliveries }
    }).catch(err => { if (err?.code === 'CLEARED') return { accepted: false, cleared: true, status: 'cleared', deliveries: [] }; throw err })
  }

  return {
    withoutDeliveries: (events, sessionId) => withoutConsultDeliveries(events, ledger, sessionId),
    /**
     * Explicit human-confirmed clear: resets ledger and owner session routing map
     * in memory and on disk, and invalidates queued/in-flight pre-clear jobs.
     */
    clearAll() {
      epoch += 1
      clearReplyBatchTimers()
      ledger = { version: 1, consults: {}, replies: {}, replyBatches: {}, notices: {}, orphanReplies: [], ownerCharters: {} }
      ownerSessions.clear()
      ownerSpaceBySession.clear()
      ownerRepoBySession.clear()
      persist()
    },
    dispose() {
      disposed = true
      clearReplyBatchTimers()
    },
    submitConsultation(input) { return enqueue(opEpoch => submitConsultationLocked(input, opEpoch)).catch(err => { if (err?.code === 'CLEARED') return { accepted: false, cleared: true, status: 'cleared' }; throw err }) },
    preflightConsultations,
    submitConsultationBatch,
    flushReplyBatches(targetSessionId = null) {
      if (targetSessionId) {
        const timer = replyBatchTimers.get(targetSessionId)
        if (timer) { clearTimeout(timer); replyBatchTimers.delete(targetSessionId) }
      } else {
        clearReplyBatchTimers()
      }
      return enqueue(opEpoch => flushReplyBatchesLocked(targetSessionId, opEpoch)).catch(err => { if (err?.code === 'CLEARED') return { cleared: true, deliveredBatches: 0, deliveredReplies: 0, failedBatches: 0, unknownBatches: 0, singleDelivered: 0 }; throw err })
    },
    getReplyBatchStatus(targetSessionId = null) {
      const replies = Object.values(ledger.replies).filter(item => !targetSessionId || item.toSessionId === targetSessionId)
      const batches = Object.values(ledger.replyBatches).filter(item => !targetSessionId || item.toSessionId === targetSessionId)
      return {
        enabled: replyBatchConfig.enabled,
        debounceMs: replyBatchConfig.debounceMs,
        maxBatchSize: replyBatchConfig.maxBatchSize,
        maxBatchChars: replyBatchConfig.maxBatchChars,
        queuedReplyCount: replies.filter(item => item.status === 'reply-queued').length,
        batchingReplyCount: replies.filter(item => item.status === 'reply-batching').length,
        unknownReplyCount: replies.filter(item => item.status === 'delivery-unknown').length,
        batches: structuredClone(batches),
      }
    },
    validateItem(item) {
      const record = ledger.consults[item.consultId]
      const space = store.getSpace(item.spaceId)
      if (!record || !space || record.delivered || record.spaceId !== space.id || record.ownerSessionId !== item.toSessionId || record.fromSessionId !== item.fromSessionId) return false
      assertSpaceCanConsult(space)
      const repo = currentOwnerRepo(item.toSessionId)
      if (!repo || repo.owner.id !== record.ownerId || repo.workspaceId !== record.repositoryWorkspaceId || repo.owner.sessionId !== item.toSessionId) return false
      assertAuthorizedSource(space, record.fromSessionId, repo)
      const role = record.fromRole
      return role?.kind === 'member' || resolveCurrentRoleSession({ store, executionStore, intakeStore, space, role: role?.kind, ticket: role?.ticket ?? record.ticket, repoKey: role?.repoKey }) === record.fromSessionId
    },
    markCoalescedDelivery,
    /**
     * Internal entry for on-demand repository descriptions (#132): reuse the
     * space's single read-only owner session through the same serialized owner
     * creation path as consultations. Never exposed as a model tool.
     */
    ensureOwnerForRepo({ spaceId, repository } = {}) {
      return enqueue(async opEpoch => {
        const id = typeof spaceId === 'string' ? spaceId.trim() : ''
        if (!id) throw new ConsultError('SPACE_ID_REQUIRED', '必须提供空间 ID。')
        const space = store.getSpace(id)
        if (!space) throw new ConsultError('SPACE_NOT_FOUND', `空间不存在：${id}`)
        if (spaceLifecycleOf(space) !== 'active') throw new ConsultError('SPACE_NOT_ACTIVE', `空间「${space.name}」当前不可执行操作。`)
        const repo = targetRepo(space, repository)
        if (space.multiRepoMode && space.coordinationRepo && repo.workspaceId === space.coordinationRepo.workspaceId) {
          throw new ConsultError('COORDINATION_REPO_SKIPPED', `协调仓库「${repo.repoName ?? repo.workspaceId}」不生成仓库说明。`)
        }
        const workspace = ctx.workspaceRegistry.get(repo.workspaceId)
        if (!workspace || !matchesBinding(ctx.workspaceRegistry, workspace, repo)) {
          throw new ConsultError('REPOSITORY_WORKSPACE_MISMATCH', `仓库「${repo.repoName ?? repo.workspaceId}」与已绑定工作区不一致，拒绝创建负责人会话。`)
        }
        const ensured = await ensureOwnerSessionLocked(space, repo, opEpoch)
        assertCurrentEpoch(opEpoch)
        return {
          ownerId: repo.owner.id,
          ownerSessionId: ensured.ownerSessionId,
          createdSession: ensured.createdSession === true,
          workspaceId: repo.workspaceId,
          workspacePath: repo.workspacePath,
          repoName: repo.repoName,
          ownerDisplayName: repo.owner.displayName,
        }
      }).then(result => {
        if (result && result.accepted === false && result.cleared === true) throw new ConsultError('CLEARED', 'Hive 数据已清除，负责人会话创建已取消。')
        return result
      })
    },
    /**
     * Ensure the permanent native owner session exists in a bound business repo
     * before a standalone handoff is assigned to that owner. Reuses the same
     * single-session creation, read-only preset and charter path as consultations;
     * it never consults, dispatches work or grants development permissions.
     */
    ensureStandaloneOwnerSession(input) {
      return enqueue(async opEpoch => {
        const space = store.getSpace(input?.spaceId)
        if (!space) throw new ConsultError('SPACE_NOT_FOUND', `空间不存在：${input?.spaceId}`)
        const repo = allSpaceRepos(space).find(item => item.workspaceId === input?.workspaceId)
        if (!repo || !isBusinessRepo(space, repo)) throw new ConsultError('NOT_BUSINESS_REPO', '只有已绑定的业务仓负责人可接管业务仓独立单。')
        const { ownerSessionId, createdSession } = await ensureOwnerSessionLocked(space, repo, opEpoch)
        rememberOwnerSession(ownerSessionId, space.id, repo)
        assertCurrentEpoch(opEpoch)
        persist()
        return {
          accepted: true, ownerSessionId, createdSession, ownerId: repo.owner.id,
          spaceId: space.id, workspaceId: repo.workspaceId, formalSlotUsed: false,
        }
      }).catch(err => { if (err?.code === 'CLEARED') return { accepted: false, cleared: true, status: 'cleared' }; throw err })
    },
    spaceForOwnerSession(sessionId) {
      const id = String(sessionId ?? '')
      return currentOwnerRepo(id) ? ownerSpaceBySession.get(id) ?? null : null
    },
    listOwnerConsultations(input) { return listOwnerConsultations(input) },
    adoptOwnerSession(input) {
      return enqueue(opEpoch => adoptOwnerSessionLocked(input, opEpoch)).catch(err => {
        if (err?.code === 'CLEARED') return { cleared: true, reassigned: [], status: 'cleared' }
        throw err
      })
    },
    preflightOwnerSessionReassignment(input) { return preflightOwnerSessionReassignment(input) },
    revertOwnerSession(input) {
      return enqueue(opEpoch => revertOwnerSessionLocked(input, opEpoch)).catch(err => {
        if (err?.code === 'CLEARED') return { cleared: true, reverted: [], status: 'cleared' }
        throw err
      })
    },
    deliverPendingOwnerConsultations(input) {
      return enqueue(opEpoch => deliverPendingOwnerConsultationsLocked(input, opEpoch)).catch(err => {
        if (err?.code === 'CLEARED') return { cleared: true, delivered: [], errors: [], pending: 0 }
        throw err
      })
    },
    async reconcileInFlight({ spaceId, signal } = {}) {
      const opEpoch = epoch
      const space = store.getSpace(spaceId)
      if (!space) throw new ConsultError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
      const consults = Object.values(ledger.consults).filter(item => item.spaceId === spaceId)
      const items = []
      const batchEvidenceCache = new Map()
      let mutated = false
      for (const record of consults) {
        const evidence = await findRequestEvidence({
          liveSession: ctx.sessions?.get?.(record.ownerSessionId) ?? null,
          sessionController: ctx.sessionController,
          sessionId: record.ownerSessionId,
          requestId: record.coalesceBatch?.requestId ?? record.ownerRequestId,
          signal,
        })
        assertCurrentEpoch(opEpoch)
        if (evidence.found && record.delivered !== true) {
          record.delivered = true
          if (record.status !== 'answered' && record.status !== 'reply-pending') record.status = 'delivered-to-owner'
          record.deliveryNote = 'reconciled via native request evidence'
          delete record.deliveryError
          mutated = true
        }
        const currentRepo = allSpaceRepos(space).find(item => item.workspaceId === record.repositoryWorkspaceId) ?? null
        const targetCurrent = Boolean(currentRepo && currentRepo.owner?.sessionId === record.ownerSessionId)
        const reply = ledger.replies['reply:' + record.consultId] ?? null
        let replyEvidence = null
        let observedUnrecordedReply = false
        if (reply) {
          const replyReqId = reply.replyBatch?.requestId ?? reply.replyRequestId ?? `hive:reply:${record.consultId}`
          if (reply.replyBatch?.requestId && batchEvidenceCache.has(replyReqId)) {
            replyEvidence = batchEvidenceCache.get(replyReqId)
          } else {
            replyEvidence = await findRequestEvidence({
              liveSession: ctx.sessions?.get?.(reply.toSessionId) ?? null,
              sessionController: ctx.sessionController,
              sessionId: reply.toSessionId,
              requestId: replyReqId,
              signal,
            })
            if (reply.replyBatch?.requestId) batchEvidenceCache.set(replyReqId, replyEvidence)
          }
          assertCurrentEpoch(opEpoch)
          if (replyEvidence.found && reply.routed !== true) {
            const routedAt = reply.routedAt ?? new Date().toISOString()
            reply.replyRequestId = reply.replyRequestId ?? `hive:reply:${record.consultId}`
            reply.routed = true
            reply.status = 'routed-to-origin'
            reply.routeNote = reply.replyBatch?.requestId ? 'reconciled via native reply batch evidence' : 'reconciled via native reply evidence'
            reply.routedAt = routedAt
            delete reply.routeError
            if (reply.replyBatch?.batchId) {
              const batch = ledger.replyBatches[reply.replyBatch.batchId]
              if (batch && batch.status !== 'delivered') {
                batch.status = 'delivered'
                batch.deliveredAt = batch.deliveredAt ?? routedAt
                delete batch.error
              }
            }
            record.status = 'answered'
            mutated = true
          }
        } else {
          const foundReply = await findReplyEvidence({
            liveSession: ctx.sessions?.get?.(record.ownerSessionId) ?? null,
            sessionController: ctx.sessionController,
            sessionId: record.ownerSessionId,
            marker: 'HIVE-REPLY',
            idField: 'consultId',
            idValue: record.consultId,
            signal,
            validate: ({ envelope, event, seq }) => {
              if (!envelope || typeof envelope !== 'object') return { valid: false, reason: 'invalid-envelope' }
              if (typeof envelope.answer !== 'string' || envelope.answer.trim() === '') return { valid: false, reason: 'empty-answer' }
              const replyTicket = typeof envelope.ticket === 'string' ? envelope.ticket.trim() : ''
              if (replyTicket !== '' && record.ticket && !sameTicketReference(replyTicket, record.ticket)) return { valid: false, reason: 'ticket-mismatch' }
              if (ledger.orphanReplies.some(item => item.consultId === record.consultId && item.ownerEventSeq === (seq ?? event?.seq))) return { valid: false, reason: 'rejected-orphan' }
              if (!targetCurrent) return { valid: false, reason: 'owner-not-current' }
              return { valid: true }
            },
          })
          observedUnrecordedReply = foundReply.found === true
        }
        const deliveryFound = record.delivered === true || evidence.found === true
        const replyFound = Boolean(reply?.routed === true || replyEvidence?.found === true || observedUnrecordedReply)
        const state = classifyInFlight({
          deliveryFound,
          deliveryProvenAbsent: evidence.provenAbsent === true,
          replyFound,
        })
        items.push({
          kind: 'consult',
          id: record.consultId,
          ticket: record.ticket ?? null,
          requestId: record.ownerRequestId,
          replyRequestId: reply ? (reply.replyRequestId ?? `hive:reply:${record.consultId}`) : null,
          originSessionId: record.fromSessionId,
          targetSessionId: record.ownerSessionId,
          targetCurrent,
          observedUnrecordedReply,
          status: record.status,
          ...state,
          canResend: state.canResend && targetCurrent,
          evidence,
          replyEvidence,
        })
      }
      if (mutated) persist()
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
    retryReply({ spaceId, replyId }) {
      return enqueue(opEpoch => {
        const reply = ledger.replies[replyId]
        if (reply === undefined || reply.spaceId !== spaceId) throw new ConsultError('REPLY_NOT_FOUND', `答复记录不存在：${replyId}`)
        return routeReplyLocked(replyId, opEpoch)
      }).catch(err => { if (err?.code === 'CLEARED') return { accepted: false, cleared: true, status: 'cleared' }; throw err })
    },
    pendingOwnerConsults() {
      return Object.values(ledger.consults).filter(isDeliverableConsult)
        .map(({ spaceId, ownerId, repositoryWorkspaceId, ownerSessionId }) => ({ spaceId, ownerId, repositoryWorkspaceId, ownerSessionId }))
    },
    getStatus(spaceId) {
      const space = store.getSpace(spaceId)
      if (!space) throw new ConsultError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
      const consults = Object.values(ledger.consults).filter(item => item.spaceId === spaceId)
      const replies = Object.values(ledger.replies).filter(item => item.spaceId === spaceId)
      const replyBatches = Object.values(ledger.replyBatches).filter(item => item.spaceId === spaceId)
      const primary = space.multiRepoMode ? space.coordinationRepo : space.repo
      return {
        spaceId,
        ownerId: primary?.owner?.id ?? null,
        ownerSessionId: primary?.owner?.sessionId ?? null,
        owner: primary?.owner
          ? { id: primary.owner.id, sessionId: primary.owner.sessionId, ...ownerProfile(primary.owner) }
          : null,
        repositories: allSpaceRepos(space).map(repo => ({ workspaceId: repo.workspaceId, displayName: repo.displayName, ownerId: repo.owner?.id ?? null, ownerSessionId: repo.owner?.sessionId ?? null })),
        formalSlotUsed: false,
        pendingCount: consults.filter(item => item.status !== 'answered').length,
        pendingReplyCount: replies.filter(item => item.routed !== true).length,
        pendingReplyBatchCount: replyBatches.filter(item => item.status !== 'delivered').length,
        consults: structuredClone(consults),
        replies: structuredClone(replies),
        replyBatches: structuredClone(replyBatches),
        orphanReplyCount: ledger.orphanReplies.length,
      }
    },
    async injectStatus({ sessionId, noticeId, text, beforeInject = null }) {
      const opEpoch = epoch
      const id = typeof noticeId === 'string' && noticeId.trim() !== '' ? noticeId.trim() : `notice-${randomUUID()}`
      if (ledger.notices[id] !== undefined) return { accepted: true, duplicate: true, waking: false, sessionId, noticeId: id }
      const agent = await ensureLiveAgent(sessionId)
      assertCurrentEpoch(opEpoch)
      beforeInject?.()
      const payload = { noticeId: id, text: String(text ?? '') }
      agent.inject(noticeMessage(
        [{ type: 'text', text: `[HIVE-STATUS] ${JSON.stringify(payload)}` }],
        { kind: STATUS_KIND, form: 'notice', noticeId: id, summary: payload.text.slice(0, 120) || `Hive 状态通知 ${id}` },
      ))
      ledger.notices[id] = { noticeId: id, sessionId, text: payload.text, createdAt: new Date().toISOString(), waking: false }
      persist()
      return { accepted: true, duplicate: false, waking: false, sessionId, noticeId: id, status: agent.status }
    },
  }
}
