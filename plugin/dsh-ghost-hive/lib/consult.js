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
// - External memory is gated per space: no adapter-attested scope exists, so a
//   managed owner session is always pinned to `off` (resolver plus verified
//   override) and the consultation says long-term memory is degraded. Hive
//   never implements a memory store of its own.

import fs from 'node:fs'
import { matchesBinding } from './workspace.js'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { allSpaceRepos, resolveRepository, repositoryKey } from './multi-repo.js'
import { resolveOwnerConfigTarget } from './store.js'
import { assessMemoryScope, memoryCharterText, memoryEnvelope, registerMemoryPolicyResolver } from './memory.js'
import { spaceLifecycleOf } from './store.js'

export class ConsultError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ConsultError'
    this.code = code
  }
}

const STATUS_KIND = 'hive-status'
const MAX_QUESTION_CHARS = 4000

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

function ownerCharterMessage(space, repo, profile, memory) {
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
    memory: memoryEnvelope(memory.assessment, memory.enforcement),
  }
  const duty = profile.responsibility || '回答需求与技术咨询、分析模块边界与测试策略；可委派临时子代理做只读调查。'
  const supplement = profile.supplement ? `\n补充提示：${profile.supplement}` : ''
  const text = `[HIVE-OWNER-CHARTER] ${JSON.stringify(charter)}\n你是仓库「${repo.repoName}」的永久负责人（同一原生会话），显示名「${profile.displayName}」。职责：${duty}${supplement}\n不直接承担正式开发、不修改主检出、不占用正式工单名额；正式新增开发工作须交空间总管通过 GitHub Issue 接管。${memoryCharterText(memory.assessment, memory.enforcement)}答复每条咨询时单独输出一行 HIVE-REPLY {"consultId":"...","answer":"..."}。`
  return noticeMessage(
    [{ type: 'text', text }],
    { kind: STATUS_KIND, form: 'notice', summary: `Hive 负责人身份与咨询边界：${repo.repoName}` },
  )
}

// Shared native-workspace authorization: the calling Session must belong to
// the workspace bound to this space. Used by consultations and owner config.
export function assertSourceWorkspace(ctx, space, fromSessionId) {
  if (!fromSessionId) throw new ConsultError('INVALID_SOURCE', '缺少原生调用会话身份，无法确认来源工作区。')
  const primary = space.homeRepoMode ? space.homeRepo : space.repo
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
export async function assertOwnerConfigSource({ ctx, space, fromSessionId, repository, workspaceId }) {
  const repos = allSpaceRepos(space ?? {})
  const primary = space?.homeRepoMode ? space?.homeRepo : space?.repo
  if (!primary || repos.length === 0) throw new ConsultError('SPACE_NOT_BOUND', '空间尚未绑定工作区，无法配置负责人。')
  if (repository === undefined && workspaceId === undefined && !primary.owner) {
    throw new ConsultError('OWNER_NOT_APPLICABLE', '协调仓库不设负责人，不能修改负责人配置。')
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
  const coordination = space.homeRepoMode ? space.homeRepo : space.repo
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
  return ledger
}

export function createConsultService({ ctx, store, stateDir, assertCoordinator = null, memoryServiceProvider = () => null, memoryAdapter = null }) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const ledgerPath = path.join(stateDir, 'consults.json')
  let ledger = fs.existsSync(ledgerPath)
    ? validateLedger(JSON.parse(fs.readFileSync(ledgerPath, 'utf8')))
    : { version: 1, consults: {}, replies: {}, notices: {}, orphanReplies: [], ownerCharters: {}, memory: {} }
  if (ledger.memory === undefined || ledger.memory === null) ledger.memory = {}
  if (!fs.existsSync(ledgerPath)) persist()

  function persist() {
    const temp = `${ledgerPath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, ledgerPath)
  }

  const ownerSessions = new Map()
  const ownerSpaceBySession = new Map()
  const ownerRepoBySession = new Map()
  let ownerMappingVersion = 0
  function rememberOwnerSession(sessionId, spaceId, repo = null) {
    if (repo) ownerRepoBySession.set(sessionId, repositoryKey(repo))
    if (ownerSpaceBySession.get(sessionId) === spaceId) return
    ownerSpaceBySession.set(sessionId, spaceId)
    ownerMappingVersion += 1
  }
  function forgetOwnerSession(sessionId) {
    const id = String(sessionId ?? '')
    const existed = ownerSessions.delete(id) || ownerSpaceBySession.delete(id) || ownerRepoBySession.delete(id)
    seenRecallPrompts.delete(id)
    if (existed) ownerMappingVersion += 1
  }
  function primaryMemoryRepo(space) {
    return space.repo ?? space.homeRepo ?? allSpaceRepos(space)[0] ?? null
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

  function currentMemoryService() {
    // Resolved lazily: the optional memory plugin may mount after Hive.
    return typeof memoryServiceProvider === 'function' ? memoryServiceProvider() : memoryServiceProvider
  }

  let policyResolver = null
  // Overrides Hive wrote (or found) per owner session, so scope exit can restore
  // the previous own policy instead of leaving an off override behind.
  const enforcedOverrides = new Map()
  // Managed owner sessions are always `off`: there is no adapter-attested scope,
  // and a previous ledger value must never relax this after a restart. Ordinary
  // sessions are left untouched.
  function resolveOwnerPolicy(sessionId) {
    return currentOwnerRepo(String(sessionId ?? '')) ? 'off' : 'normal'
  }
  // policy.mjs getOwnPolicy checks overrides BEFORE resolvers, so an existing
  // normal/read-only override for the owner would mask the resolver's off.
  // Verify the effective policy and, when needed, use the plugin's own
  // setSessionPolicy, verifying the result took effect.
  function enforceOwnerPolicies(memoryService) {
    const ownerIds = [...ownerSpaceBySession.keys()].filter(sessionId => currentOwnerRepo(sessionId) !== null)
    if (ownerIds.length === 0) return { applied: true, via: policyResolver?.via ?? null, mode: 'resolver' }
    if (typeof memoryService.getSessionPolicy !== 'function') {
      return { applied: false, via: policyResolver?.via ?? null, mode: 'degraded', error: '记忆服务无法读取实际会话策略，不能确认 off 生效' }
    }
    const blocked = []
    let overridden = 0
    for (const sessionId of ownerIds) {
      let effective
      try { effective = memoryService.getSessionPolicy(sessionId) } catch (error) { blocked.push({ sessionId, error: String(error?.message ?? error) }); continue }
      if (effective === 'off') continue
      if (typeof memoryService.setSessionPolicy !== 'function') { blocked.push({ sessionId, effective, error: '不支持 setSessionPolicy' }); continue }
      if (!enforcedOverrides.has(sessionId)) {
        const previous = typeof memoryService.getOwnSessionPolicy === 'function'
          ? memoryService.getOwnSessionPolicy(sessionId)
          : memoryService.getPolicySnapshot?.()?.overrides?.[sessionId] ?? null
        enforcedOverrides.set(sessionId, previous ?? null)
      }
      let returned
      try { returned = memoryService.setSessionPolicy(sessionId, 'off') } catch (error) { blocked.push({ sessionId, effective, error: String(error?.message ?? error) }); continue }
      let after
      try { after = memoryService.getSessionPolicy(sessionId) } catch (error) { blocked.push({ sessionId, effective, error: String(error?.message ?? error) }); continue }
      if (after !== 'off') blocked.push({ sessionId, effective, returned, after, error: '覆盖后实际策略仍不是 off' })
      else overridden += 1
    }
    if (blocked.length > 0) {
      return { applied: false, via: policyResolver?.via ?? null, mode: 'degraded', error: blocked.map(item => `${item.sessionId}: ${item.error}`).join('; '), blocked }
    }
    const via = [policyResolver?.applied ? 'registerPolicyResolver' : null, overridden > 0 ? 'setSessionPolicy' : null].filter(Boolean).join('+') || null
    return { applied: true, via, mode: 'enforced', overridden }
  }
  function ensureMemoryEnforcement() {
    const memoryService = currentMemoryService()
    if (!memoryService) return { applied: false, via: null, mode: 'unavailable' }
    if (!(policyResolver?.service === memoryService && policyResolver.applied && policyResolver.version === ownerMappingVersion)) {
      // A changed owner map needs a fresh registration so the plugin re-evaluates
      // live agents and (re)installs its policy guard for the new owner session.
      if (policyResolver?.dispose) { try { policyResolver.dispose() } catch { /* ignore */ } }
      const registered = registerMemoryPolicyResolver({ memoryService, resolve: resolveOwnerPolicy })
      policyResolver = { service: memoryService, version: ownerMappingVersion, ...registered }
    }
    const enforced = enforceOwnerPolicies(memoryService)
    return {
      ...enforced,
      ...(policyResolver?.applied ? { resolverApplied: true } : { resolverApplied: false, resolverError: policyResolver?.error ?? null }),
    }
  }

  // Disposer follows the Hive plugin scope: restore any own policy Hive changed.
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (policyResolver?.dispose) { try { policyResolver.dispose() } catch { /* ignore */ } }
      policyResolver = null
      const memoryService = currentMemoryService()
      if (memoryService) {
        for (const [sessionId, previous] of enforcedOverrides) {
          try {
            if (previous === null) memoryService.clearSessionPolicy?.(sessionId)
            else memoryService.setSessionPolicy?.(sessionId, previous)
          } catch { /* best effort on scope exit */ }
        }
      }
      enforcedOverrides.clear()
    }, 'dsh-ghost-hive.memoryPolicy()')
  }

  // One decision per consultation: diagnose the external memory plugin's
  // workspace configuration, require adapter-attested scope, then enforce the
  // owner session policy through the plugin's own service. Kept in the ledger
  // so the choice is auditable later. Fails closed when a mounted memory plugin
  // cannot be constrained, so no turn can recall a shared user root.
  const spaceMemoryState = {} // spaceId -> { adapterRecall: boolean, verdict, lastRecall }

  async function evaluateSpaceMemory(space, { sessionId = null, writeLedger = true, repo = null, opEpoch = epoch } = {}) {
    const memoryService = currentMemoryService()
    const targetRepo = repo ?? primaryMemoryRepo(space)
    const workspacePath = targetRepo?.workspacePath ?? process.cwd()
    let assessment = assessMemoryScope({ workspacePath, memoryService })
    if (memoryAdapter && assessment.verdict !== 'memory-disabled') {
      const adapterScope = memoryAdapter.configured ? await memoryAdapter.statusForSpace(space) : { verdict: 'unconfigured' }
      assessment = assessMemoryScope({ workspacePath, memoryService, adapterScope })
    }
    assertCurrentEpoch(opEpoch)
    if (sessionId) rememberOwnerSession(sessionId, space.id, targetRepo)
    let enforcement = { applied: false, via: null, mode: assessment.policyMode }
    if (assessment.policyMode) {
      // ensureMemoryEnforcement verifies the EFFECTIVE policy (override included)
      // and fails closed when the official plugin policy cannot be pinned to off.
      const enforced = ensureMemoryEnforcement()
      enforcement = { applied: enforced.applied === true, via: enforced.via ?? null, mode: assessment.policyMode }
      if (!enforced.applied) enforcement.error = [enforced.error, enforced.resolverError].filter(Boolean).join('; ') || '无法确认负责人会话记忆策略为 off'
    } else if (assessment.adapterRecall === true) {
      // No official plugin mounted: nothing to configure on it; the adapter is
      // the verified memory path.
      enforcement = { applied: true, via: 'hive-memory-adapter', mode: assessment.policyMode }
    }
    const record = {
      at: new Date().toISOString(),
      verdict: assessment.verdict,
      isolation: assessment.isolation,
      adapterRecall: assessment.adapterRecall === true,
      policyMode: assessment.policyMode,
      policyApplied: enforcement.applied === true,
      policyVia: enforcement.via ?? null,
      ...(enforcement.error ? { policyError: enforcement.error } : {}),
      reason: assessment.reason,
      ...(assessment.adapterScope ? { adapterScope: assessment.adapterScope, scopeProbes: assessment.scopeProbes ?? null } : {}),
      diagnosticPeerId: assessment.diagnosticPeerId,
      diagnosticRecallPeerScope: assessment.diagnosticRecallPeerScope,
      sharedUserRootRisk: assessment.sharedUserRootRisk,
      configFiles: assessment.configFiles,
    }
    spaceMemoryState[space.id] = { ...(spaceMemoryState[space.id] ?? {}), adapterRecall: record.adapterRecall && record.policyApplied === true, verdict: record.verdict, at: record.at, ...(assessment.adapterScope ? { peerId: assessment.adapterScope.peerId } : {}) }
    if (writeLedger) {
      ledger.memory[space.id] = record
      persist()
    }
    if (assessment.policyMode && enforcement.applied !== true) {
      throw new ConsultError('MEMORY_POLICY_UNAVAILABLE', `无法将负责人会话的记忆策略设为 ${assessment.policyMode}：${enforcement.error ?? '未知原因'}。已停止可能召回共享根记忆的咨询路径。`)
    }
    return { assessment, enforcement, record }
  }
  const memoryDecision = (space, sessionId, repo, opEpoch) => evaluateSpaceMemory(space, { sessionId, writeLedger: true, repo, opEpoch })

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
   * Home Repo spaces require an explicit workspaceId/owner-repo selector resolved
   * against this space's own bindings, never another space's.
   */
  function targetRepo(space, selector) {
    if (!space.homeRepoMode) {
      if (!space.repo) throw new ConsultError('SPACE_NOT_BOUND', `空间「${space.name}」尚未绑定工作区，请先执行 hive_bind_workspace。`)
      if (typeof selector === 'string' && selector.trim() !== '') {
        const picked = resolveRepository(space, selector)
        if (picked.workspaceId !== space.repo.workspaceId) {
          throw new ConsultError('TARGET_REPOSITORY_MISMATCH', `空间「${space.name}」仅绑定了 ${space.repo.displayName}，不能咨询其他仓库的负责人。`)
        }
      }
      return space.repo
    }
    if (typeof selector !== 'string' || selector.trim() === '') {
      throw new ConsultError('TARGET_REPOSITORY_REQUIRED', `Home Repo 空间「${space.name}」咨询负责人时必须指定仓库（workspaceId 或完整 owner/repo）。`)
    }
    const repo = resolveRepository(space, selector)
    if (!repo.owner) {
      throw new ConsultError('REPO_OWNER_NOT_APPLICABLE', `仓库「${repo.displayName}」是协调仓，不设仓库负责人，不能作为咨询目标。`)
    }
    return repo
  }

  // Re-inject the owner charter only when the persisted profile revision
  // changed. The ledger, not spaces.json, records what was applied so ordinary
  // consultations never rewrite the space binding. Home Repo spaces key the
  // ledger per repository workspace so each repository owner charter is
  // tracked separately.
  async function applyOwnerCharter(space, repo, ownerSessionId, { strict, memory, opEpoch }) {
    const profile = ownerProfile(repo.owner)
    const charterKey = `${space.id}:${repo.workspaceId}`
    const applied = ledger.ownerCharters[charterKey]
    if (applied?.ownerId === repo.owner.id && applied?.revision === profile.revision) return false
    try {
      const agent = await ensureLiveAgent(ownerSessionId)
      assertCurrentEpoch(opEpoch)
      agent.inject(ownerCharterMessage(space, repo, profile, memory))
      ledger.ownerCharters[charterKey] = { ownerId: repo.owner.id, revision: profile.revision, appliedAt: new Date().toISOString() }
      persist()
      return true
    } catch (error) {
      if (strict || error?.code === 'CLEARED') throw error
      ctx.logger.warn(`dsh-ghost-hive consult: owner charter refresh skipped: ${error?.stack ?? error}`)
      return false
    }
  }

  function assertAuthorizedSource(space, fromSessionId, repo) {
    if (!fromSessionId) throw new ConsultError('INVALID_SOURCE', '缺少原生调用会话身份，无法确认来源工作区。')
    if (repo.owner.sessionId === fromSessionId) {
      throw new ConsultError('OWNER_SELF_CONSULT', '负责人不能对自身发起咨询，避免自调用循环。')
    }
    const sourceWorkspace = ctx.workspaceRegistry.list().find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(fromSessionId))
    if (!sourceWorkspace) throw new ConsultError('UNKNOWN_SOURCE_WORKSPACE', `发起会话未登记在任何原生工作区：${fromSessionId}`)
    if (!matchesBinding(ctx.workspaceRegistry, sourceWorkspace, repo)) {
      throw new ConsultError('SOURCE_WORKSPACE_MISMATCH', `发起会话所属工作区 ${sourceWorkspace.id} 与目标仓库工作区 ${repo.workspaceId} 不一致；跨空间/跨仓授权尚未启用。`)
    }
  }

  /**
   * Coordination entry (#33): the space manager's registered main session may hand a
   * whole batch to each repository owner. Normal per-source workspace matching is
   * replaced by the registered-main-session check; the owner session, queue, dedup and
   * reply routing are exactly the #31 machinery.
   */
  function assertCoordinatorSource(space, fromSessionId, repo) {
    if (!fromSessionId) throw new ConsultError('INVALID_SOURCE', '缺少原生调用会话身份，无法确认来源工作区。')
    if (repo.owner.sessionId === fromSessionId) {
      throw new ConsultError('OWNER_SELF_CONSULT', '负责人不能对自身发起咨询，避免自调用循环。')
    }
    if (!assertCoordinator || assertCoordinator(space.id, fromSessionId) !== true) {
      throw new ConsultError('COORDINATOR_SESSION_REQUIRED', `仅空间「${space.name}」已登记的协调主会话可以发起批量计划交接。`)
    }
  }

  async function ensureOwnerSessionLocked(space, repo, opEpoch = epoch) {
    const spaceId = space.id
    const workspace = ctx.workspaceRegistry.get(repo.workspaceId)
    if (!matchesBinding(ctx.workspaceRegistry, workspace, repo)) throw new ConsultError('SOURCE_WORKSPACE_MISMATCH', '负责人工作区已变更，请核对仓库绑定。')
    const existing = repo.owner.sessionId
    if (existing !== null) {
      if (!workspace.sessionIds?.includes(existing)) throw new ConsultError('OWNER_SESSION_UNAVAILABLE', '负责人会话已不属于绑定工作区，请先核对。')
      ownerSessions.set(existing, spaceId)
      rememberOwnerSession(existing, spaceId, repo)
      const memory = await memoryDecision(space, existing, repo, opEpoch)
      await applyOwnerCharter(space, repo, existing, { strict: false, memory, opEpoch })
      return { space, ownerSessionId: existing, createdSession: false, memory }
    }
    const created = await ctx.sessionController.create({ workspaceId: repo.workspaceId })
    assertCurrentEpoch(opEpoch)
    const ownerSessionId = created.sessionId
    await ctx.sessionController.rename({ sessionId: ownerSessionId, title: repo.owner.displayName })
    assertCurrentEpoch(opEpoch)
    const liveSession = ctx.sessions.get(ownerSessionId)
    if (liveSession === undefined) throw new ConsultError('OWNER_SESSION_UNAVAILABLE', `新建负责人会话未处于活跃状态：${ownerSessionId}`)
    ctx.permissionPresets.set(liveSession, 'read-only')
    const memory = await memoryDecision(space, ownerSessionId, repo, opEpoch)
    await applyOwnerCharter(space, repo, ownerSessionId, { strict: true, memory, opEpoch })
    store.setOwnerSession({ spaceId, sessionId: ownerSessionId, workspaceId: repo.workspaceId })
    ownerSessions.set(ownerSessionId, spaceId)
    rememberOwnerSession(ownerSessionId, spaceId, repo)
    persist()
    return { space, ownerSessionId, createdSession: true, memory }
  }

  function nativeInboxHasRequest(sessionId, requestId) {
    const live = ctx.sessions.get(sessionId)
    const events = typeof live?.snapshotEvents === 'function' ? live.snapshotEvents() : []
    return events.some(event =>
      (event.type === 'user/message' && event.data?.source?.rpcId === requestId) ||
      (event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) && event.data.inserted.some(message => message?.source?.rpcId === requestId)),
    )
  }

  async function deliverConsultLocked(record, opEpoch = epoch) {
    const owner = currentOwnerRepo(record.ownerSessionId)
    if (!owner || owner.owner.id !== record.ownerId || owner.workspaceId !== record.repositoryWorkspaceId) {
      throw new ConsultError('OWNER_SESSION_UNAVAILABLE', '负责人工作区或会话归属已变更，拒绝投递。')
    }
    record.attempts = (record.attempts ?? 0) + 1
    try {
      const res = await ctx.sessionController.prompt(
        { requestId: record.ownerRequestId, sessionId: record.ownerSessionId, mode: 'queue', content: [{ type: 'text', text: record.envelope }] },
        new AbortController().signal,
      )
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
      if (nativeInboxHasRequest(record.ownerSessionId, record.ownerRequestId)) {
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

  async function submitConsultationLocked(input, opEpoch = epoch) {
    const question = typeof input.question === 'string' ? input.question.trim() : ''
    if (!question || question.length > MAX_QUESTION_CHARS) {
      throw new ConsultError('INVALID_QUESTION', `咨询内容不能为空且不超过 ${MAX_QUESTION_CHARS} 个字符。`)
    }
    const fromSessionId = typeof input.fromSessionId === 'string' ? input.fromSessionId.trim() : ''
    const space = store.getSpace(input.spaceId)
    if (!space) throw new ConsultError('SPACE_NOT_FOUND', `空间不存在：${input.spaceId}`)
    const repo = targetRepo(space, input.repository)
    if (input.coordinator) assertCoordinatorSource(space, fromSessionId, repo)
    else assertAuthorizedSource(space, fromSessionId, repo)
    const consultId = typeof input.consultId === 'string' && input.consultId.trim() !== '' ? input.consultId.trim() : `consult-${randomUUID()}`
    const ownerRequestId = `hive:consult:${consultId}`
    const existing = ledger.consults[consultId]
    if (existing !== undefined) {
      if (existing.spaceId !== input.spaceId || existing.fromSessionId !== fromSessionId || existing.question !== question) {
        throw new ConsultError('CONSULT_CONFLICT', `咨询 ID ${consultId} 已被其他来源或问题占用。`)
      }
      if (existing.delivered === true) {
        return { accepted: true, duplicate: true, retried: false, delivered: true, consultId, ownerRequestId: existing.ownerRequestId, ownerSessionId: existing.ownerSessionId, ownerId: existing.ownerId, createdSession: false, status: existing.status, formalSlotUsed: false }
      }
      const outcome = await deliverConsultLocked(existing, opEpoch)
      return { ...outcome, duplicate: false, retried: true, consultId, ownerRequestId, ownerSessionId: existing.ownerSessionId, ownerId: existing.ownerId, createdSession: false, status: outcome.status, formalSlotUsed: false }
    }

    const { ownerSessionId, createdSession, memory } = await ensureOwnerSessionLocked(space, repo, opEpoch)
    assertCurrentEpoch(opEpoch)
    const sourceWorkspace = ctx.workspaceRegistry.list().find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(fromSessionId))
    const fromLabel = typeof input.fromLabel === 'string' && input.fromLabel.trim() !== '' ? input.fromLabel.trim() : fromSessionId
    const ticket = typeof input.ticket === 'string' && input.ticket.trim() !== '' ? input.ticket.trim() : null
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
      memory: memoryEnvelope(memory.assessment, memory.enforcement),
    })
    const record = {
      consultId, ownerRequestId, spaceId: space.id, ownerId: repo.owner.id, ownerSessionId, repositoryWorkspaceId: repo.workspaceId,
      targetWorkspaceId: sourceWorkspace?.id ?? repo.workspaceId,
      fromSessionId, fromLabel, question, ticket, envelope,
      createdAt: new Date().toISOString(), status: 'queued', delivered: false, attempts: 0, replyId: null,
      memory: { verdict: memory.record.verdict, isolation: memory.record.isolation, policyMode: memory.record.policyMode, policyApplied: memory.record.policyApplied, adapterRecall: memory.record.adapterRecall === true, sharedUserRootRisk: memory.record.sharedUserRootRisk ?? null },
    }
    ledger.consults[consultId] = record
    persist()
    const outcome = await deliverConsultLocked(record, opEpoch)
    return { ...outcome, duplicate: false, retried: false, consultId, ownerRequestId, ownerSessionId, ownerId: record.ownerId, createdSession, status: outcome.status, formalSlotUsed: false }
  }

  async function routeReplyLocked(replyId, opEpoch = epoch) {
    const reply = ledger.replies[replyId]
    if (reply === undefined) throw new ConsultError('REPLY_NOT_FOUND', `答复记录不存在：${replyId}`)
    if (reply.routed === true) return { accepted: true, duplicate: true, routed: true, replyId, status: reply.status }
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
    const target = targetRepo && ctx.workspaceRegistry.get(targetWorkspaceId)
    const stillMember = matchesBinding(ctx.workspaceRegistry, target, targetRepo) && target.sessionIds?.includes(reply.toSessionId)
    if (!stillMember || reply.toSessionId === reply.fromSessionId) {
      reply.routed = false
      reply.status = 'route-forbidden'
      reply.routeError = `原发起会话已不在绑定工作区内，拒绝回投：${reply.toSessionId}`
      persist()
      return { accepted: false, duplicate: false, routed: false, replyId, status: reply.status, error: reply.routeError }
    }
    const replyRequestId = `hive:reply:${reply.consultId}`
    const envelope = '[HIVE-CONSULT-REPLY] ' + JSON.stringify({
      replyId,
      replyRequestId,
      consultId: reply.consultId,
      spaceId: reply.spaceId,
      question: reply.question,
      ticket: reply.ticket,
      answer: reply.answer,
      fromSessionId: reply.fromSessionId,
      toSessionId: reply.toSessionId,
      ownerEventSeq: reply.ownerEventSeq,
    })
    const markRouted = note => {
      assertCurrentEpoch(opEpoch)
      reply.replyRequestId = replyRequestId
      reply.routed = true
      reply.status = 'routed-to-origin'
      reply.routedAt = new Date().toISOString()
      delete reply.routeError
      if (note) reply.routeNote = note
      const consult = ledger.consults[reply.consultId]
      if (consult) consult.status = 'answered'
      persist()
      return { accepted: true, duplicate: false, routed: true, replyId, status: reply.status }
    }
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
      if (nativeInboxHasRequest(reply.toSessionId, replyRequestId)) return markRouted('confirmed via durable inbox events after prompt error')
      reply.routed = false
      reply.status = 'route-failed'
      reply.routeError = String(error?.message ?? error)
    }
    assertCurrentEpoch(opEpoch)
    persist()
    return { accepted: false, duplicate: false, routed: false, replyId, status: reply.status, error: reply.routeError }
  }

  async function handleOwnerAssistant(sessionId, event, envelopes, opEpoch = epoch) {
    if (!currentOwnerRepo(sessionId)) {
      forgetOwnerSession(sessionId)
      return
    }
    for (const envelope of envelopes) {
      assertCurrentEpoch(opEpoch)
      const consultId = typeof envelope.consultId === 'string' ? envelope.consultId : ''
      const consult = ledger.consults[consultId]
      if (consult === undefined || consult.ownerSessionId !== sessionId) {
        ledger.orphanReplies.push({ observedAt: new Date().toISOString(), ownerSessionId: sessionId, consultId, ownerEventSeq: event.seq })
        persist()
        continue
      }
      const replyId = `reply:${consultId}`
      if (ledger.replies[replyId] !== undefined) {
        if (ledger.replies[replyId].routed !== true) await routeReplyLocked(replyId, opEpoch)
        assertCurrentEpoch(opEpoch)
        continue
      }
      const reply = {
        replyId, consultId, spaceId: consult.spaceId,
        fromSessionId: sessionId, toSessionId: consult.fromSessionId,
        question: consult.question, ticket: consult.ticket,
        repositoryWorkspaceId: consult.repositoryWorkspaceId ?? null,
        answer: typeof envelope.answer === 'string' ? envelope.answer : '',
        ownerEventSeq: event.seq, observedAt: new Date().toISOString(), routed: false, status: 'pending-route',
      }
      ledger.replies[replyId] = reply
      consult.status = 'reply-pending'
      consult.replyId = replyId
      persist()
      await routeReplyLocked(replyId, opEpoch)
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

  const seenRecallPrompts = new Map() // sessionId -> last recalled prompt text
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
  function currentOwnerSpace(sessionId) {
    return currentOwnerRepo(sessionId) ? store.getSpace(ownerSpaceBySession.get(sessionId)) : null
  }

  function promptTextOf(messages) {
    return (Array.isArray(messages) ? messages : [])
      .filter(m => m?.role === 'user')
      .map(m => (Array.isArray(m.content) ? m.content : []).filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join(''))
      .filter(t => t && !t.includes('<hive-memory-context>') && !t.includes('<system-reminder>'))
      .join('\n')
      .trim()
  }

  // Verified scoped recall only: `<hive-memory-context>` is added by Hive's
  // adapter, never by the official plugin (whose owner policy stays `off`).
  // Every failure path leaves `decision` unchanged so the ordinary consultation
  // still runs.
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const opEpoch = epoch
    const decision = await next()
    try {
      if (opEpoch !== epoch || decision?.kind !== 'enter' || !memoryAdapter) return decision
      const sessionId = String(agent?.session?.id ?? '')
      if (!ownerSpaceBySession.has(sessionId)) return decision
      if (!currentOwnerRepo(sessionId)) return decision
      const spaceId = ownerSpaceBySession.get(sessionId)
      if (spaceId === undefined) return decision
      const promptText = promptTextOf(messages)
      if (!promptText || seenRecallPrompts.get(sessionId) === promptText) return decision
      seenRecallPrompts.set(sessionId, promptText)
      const space = currentOwnerSpace(sessionId)
      const repo = currentOwnerRepo(sessionId)
      if (!space || !repo) return decision
      const evaluated = await evaluateSpaceMemory(space, { sessionId, writeLedger: false, repo, opEpoch })
      if (evaluated.assessment.adapterRecall !== true) return decision
      const result = await memoryAdapter.recall(spaceId, promptText)
      if (opEpoch !== epoch || currentOwnerSpace(sessionId)?.id !== spaceId) return decision
      if (!result.ok) {
        spaceMemoryState[spaceId] = { ...(spaceMemoryState[spaceId] ?? {}), adapterRecall: false, lastRecall: { at: new Date().toISOString(), ok: false, reason: result.reason } }
        return decision
      }
      spaceMemoryState[spaceId] = { ...(spaceMemoryState[spaceId] ?? {}), lastRecall: { at: new Date().toISOString(), ok: true, entryCount: result.entryCount } }
      const peer = evaluated.assessment.adapterScope?.peerId ?? ''
      const body = [
        `<hive-memory-context space="${spaceId}" peer="${peer}" count="${result.entryCount}">`,
        '以下记忆来自本空间已核实作用域的外部记忆（共享用户根已排除）。历史结论仅作线索，与当前仓库证据冲突时以当前仓库为准。',
        result.rendered || '（本空间暂无匹配记忆条目）',
        '</hive-memory-context>',
      ].join('\n')
      const injected = deepFreeze({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: body }],
        source: { kind: 'hive-memory', form: 'recall', plugin: 'dsh-ghost-hive' },
      })
      return { ...decision, messages: [...(decision.messages ?? []), injected] }
    } catch (error) {
      if (error?.code !== 'CLEARED') ctx.logger.warn(`dsh-ghost-hive: scoped memory recall skipped (${String(error?.message ?? error)})`)
      return decision
    }
  }, { prepend: true })

  async function searchOwnerMemory({ sessionId, query }) {
    const opEpoch = epoch
    const repo = currentOwnerRepo(sessionId)
    const space = repo ? store.getSpace(ownerSpaceBySession.get(sessionId)) : null
    const spaceId = space?.id ?? null
    if (!spaceId) return { ok: false, spaceId: null, entries: [], reason: '仅负责人原生会话可使用本空间记忆检索；普通会话不使用此工具。' }
    if (!space || !memoryAdapter?.configured) return { ok: false, spaceId, entries: [], reason: '外部记忆适配器未配置。' }
    try {
      const evaluated = await evaluateSpaceMemory(space, { sessionId, writeLedger: false, repo, opEpoch })
      if (evaluated.assessment.adapterRecall !== true) return { ok: false, spaceId, entries: [], reason: evaluated.assessment.reason }
      const result = await memoryAdapter.recall(spaceId, String(query ?? ''))
      assertCurrentEpoch(opEpoch)
      if (currentOwnerSpace(sessionId)?.id !== spaceId) return { ok: false, spaceId: null, entries: [], reason: '负责人会话归属已变化。' }
      return { ...result, spaceId }
    } catch (error) {
      return { ok: false, spaceId, entries: [], reason: String(error?.message ?? error) }
    }
  }

  return {
    /**
     * Explicit human-confirmed clear: resets ledger and owner session routing map
     * in memory and on disk, and invalidates queued/in-flight pre-clear jobs.
     */
    clearAll() {
      epoch += 1
      ledger = { version: 1, consults: {}, replies: {}, notices: {}, orphanReplies: [], ownerCharters: {}, memory: {} }
      ownerSessions.clear()
      ownerSpaceBySession.clear()
      ownerRepoBySession.clear()
      seenRecallPrompts.clear()
      for (const spaceId of Object.keys(spaceMemoryState)) delete spaceMemoryState[spaceId]
      ownerMappingVersion += 1
      persist()
    },
    submitConsultation(input) { return enqueue(opEpoch => submitConsultationLocked(input, opEpoch)).catch(err => { if (err?.code === 'CLEARED') return { accepted: false, cleared: true, status: 'cleared' }; throw err }) },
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
        if (space.homeRepoMode && space.homeRepo && repo.workspaceId === space.homeRepo.workspaceId) {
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
    ensureMemoryEnforcement,
    spaceForOwnerSession(sessionId) {
      const id = String(sessionId ?? '')
      return currentOwnerRepo(id) ? ownerSpaceBySession.get(id) ?? null : null
    },
    memoryOverview() {
      return {
        adapterConfigured: memoryAdapter?.configured === true,
        spaces: structuredClone(spaceMemoryState),
        adapterLastStatus: memoryAdapter?.lastStatus ?? {},
        ledgerMemory: structuredClone(ledger.memory ?? {}),
      }
    },
    searchOwnerMemory,
    retryReply({ spaceId, replyId }) {
      return enqueue(opEpoch => {
        const reply = ledger.replies[replyId]
        if (reply === undefined || reply.spaceId !== spaceId) throw new ConsultError('REPLY_NOT_FOUND', `答复记录不存在：${replyId}`)
        return routeReplyLocked(replyId, opEpoch)
      }).catch(err => { if (err?.code === 'CLEARED') return { accepted: false, cleared: true, status: 'cleared' }; throw err })
    },
    getStatus(spaceId) {
      const space = store.getSpace(spaceId)
      if (!space) throw new ConsultError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
      const consults = Object.values(ledger.consults).filter(item => item.spaceId === spaceId)
      const replies = Object.values(ledger.replies).filter(item => item.spaceId === spaceId)
      const primary = space.homeRepoMode ? space.homeRepo : space.repo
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
        consults: structuredClone(consults),
        replies: structuredClone(replies),
        memory: ledger.memory[spaceId] ? structuredClone(ledger.memory[spaceId]) : null,
        orphanReplyCount: ledger.orphanReplies.length,
      }
    },
    async injectStatus({ sessionId, noticeId, text }) {
      const opEpoch = epoch
      const id = typeof noticeId === 'string' && noticeId.trim() !== '' ? noticeId.trim() : `notice-${randomUUID()}`
      if (ledger.notices[id] !== undefined) return { accepted: true, duplicate: true, waking: false, sessionId, noticeId: id }
      const agent = await ensureLiveAgent(sessionId)
      assertCurrentEpoch(opEpoch)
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
