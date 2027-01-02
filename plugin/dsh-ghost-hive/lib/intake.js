import { callerDirectory } from './workspace.js'
import { authorizeManagerSession } from './integration/owner-authority.js'
import {
  activeCoordinationSessionId,
  assertMainIssueSessionAuthorized,
  coordinationSessionRolesInSpace,
  isCoordinationSessionUsable,
  isRetiredCoordinationSession,
  isSessionArchived,
  resolveRootForIntake,
  rootKeyOfRecord,
} from './coordination/main-issue-session.js'
import { managerInstruction, managerProof } from './manager-instruction.js'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { workspaceDirectory } from './workspace.js'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseIssueReference, analyzeUserInstruction, analyzeScopeAdjustment, readCurrentTurnUserText, readCurrentTurnUserEvidence, readGitHubIssue, readGitHubSubIssuesPage, readIssueCloseEvents, createGitHubSubIssue, IssueIntakeError } from './github-issue.js'
import { parseOwnerSplitGrant, validateOwnerSplitGrant, ownerSplitRequirementDigest, evaluateOwnerSplitPreconditions, evaluateOwnerSplitChild, classifyOwnerSplitRelation, collectRepoProhibitions, buildOwnerSplitTrace, collectOwnerSplitGrants, ownerSplitReceiptsOf } from './owner/split.js'
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { evaluateArtifactSet, dependencyBlockersOf } from './artifact-dependency.js'
import { inventoryFingerprint } from './artifact/dependency-verification.js'
import { countEffectiveUnlockables, collectReadyQueue } from './ready-queue.js'
import { parseOwnerConvertCommand, inspectWorktreeEvidence, evaluateExecutionQuiescence, collectSummaryChildren, planRemainingWork, findWorktreeOverlaps, isSummaryIntake, findUnresolvedPendingSplits, collectPlanHandoverState, evaluateCompleteHandover, OwnerConvertError } from './owner/convert.js'
import { readIssuePlan } from './work-record/plan.js'
import { spaceLifecycleOf } from './store.js'
import { isGithubUnavailable, reconcileOutcome } from './offline.js'
import { classifyTarget, deriveLedgerCloseReceipt, buildReview, summaryOf } from './external-change.js'
import { classifyStandaloneTakeover, hasNonStandaloneOwnership, isBusinessRepo } from './standalone/model.js'
import { assessDeliveryReuse, extractNewScope } from './reuse/delivery-reuse.js'
import { deliveryIsUsable, dependencyClosure, dependencyKeysOf, hasFreshDelivery, mergeReplanBlocks, refreshedPatch, replanBlockReason, requirementDigestOf, revisionOf, staleDeliveryIds, substantiveTargets } from './replan.js'
import { assertStandaloneRecoveryCaller } from './standalone/authority.js'
import { assertStandaloneScene } from './standalone/scene.js'
import { evaluateDiscoverTakeoverPolicy, decisionStillAllows } from './authorization/discover-takeover-policy.js'
import { parseDeliveryRequirements } from './delivery-requirements.js'
import { normalizeWorktreeMode, normalizeWorkKind, normalizeVerificationTarget } from './no-worktree.js'

const execFileAsync = promisify(execFile)
const recheckQueues = new WeakMap()
const MAX_EXPANDED_ISSUES = 50
const MAX_IGNORED_REFERENCES = 20
const DEFAULT_EXPANSION_BATCH = 25
const DEFAULT_EXPANSION_PAGE = 20

function canonicalOrResolved(dir) {
  try { return fs.realpathSync(dir) } catch { return path.resolve(dir) }
}

function mergeOwnerSplitGrants(...lists) {
  const bySlot = new Map()
  for (const list of lists) {
    for (const grant of Array.isArray(list) ? list : []) {
      if (!grant || typeof grant !== 'object') continue
      const slot = `${grant.repoKey ?? ''}|${grant.grantedForKey ?? ''}`
      bySlot.set(slot, structuredClone(grant))
    }
  }
  return [...bySlot.values()]
}

function mergeOwnerSplitReceipts(...lists) {
  const out = []
  const seen = new Set()
  for (const list of lists) {
    for (const entry of Array.isArray(list) ? list : []) {
      if (!entry || typeof entry !== 'object') continue
      const grantId = entry.authorization?.grantedBy?.grantId ?? entry.grantId ?? ''
      const signature = `${entry.parentKey ?? ''}|${entry.key ?? ''}|${grantId}`
      if (seen.has(signature)) continue
      seen.add(signature)
      out.push(structuredClone(entry))
    }
  }
  return out
}

export function assertMainSessionHeader(agent) {
  const header = agent?.session?.header
  if (!agent || !header || header.parentSession || header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) {
    throw new IssueIntakeError('MAIN_SESSION_REQUIRED', '请在原生主会话中操作，子代理或侧会话不能正式接管或开工。')
  }
}

/** Every (space, bound repo) whose native workspace contains the calling session, restricted to its cwd. */
export function findCallerRepos({ listSpaces, workspaceRegistry, agent }) {
  assertMainSessionHeader(agent)
  const sessionId = agent.session.id
  const currentDir = callerDirectory(agent.session)
  const cwd = currentDir ? canonicalOrResolved(currentDir) : null
  const callers = []
  for (const space of listSpaces()) {
    for (const repo of allSpaceRepos(space)) {
      const ws = workspaceRegistry?.get?.(repo.workspaceId)
      const directory = workspaceDirectory(workspaceRegistry, ws)
      if (!directory || canonicalOrResolved(directory) !== canonicalOrResolved(repo.workspacePath)) continue
      if (ws.defaultEnvironmentId !== undefined && !cwd) continue
      if (!ws.sessionIds?.includes(sessionId)) continue
      if (cwd && cwd !== canonicalOrResolved(repo.workspacePath)) continue
      callers.push({ space, repo })
    }
  }
  return callers
}

/** Spaces (deduplicated) whose bound repo native workspace contains the calling session; kept for the single-repo research delivery route (#39). */
export function findCallerSpaces({ listSpaces, workspaceRegistry, agent }) {
  const seen = new Set()
  const spaces = []
  for (const { space } of findCallerRepos({ listSpaces, workspaceRegistry, agent })) {
    if (seen.has(space.id)) continue
    seen.add(space.id)
    spaces.push(space)
  }
  return spaces
}

export function repoMatchesReference(repo, ref) {
  const remote = repo?.remote
  return Boolean(remote) && remote.host === ref.host
    && remote.owner?.toLowerCase() === ref.owner.toLowerCase()
    && remote.repo?.toLowerCase() === ref.repo.toLowerCase()
}

export function assertSpaceMainSession(intakeStore, space, sessionId) {
  const existingMain = space.managerSessionId ?? intakeStore.listTakeovers().find(record => record.spaceId === space.id && record.mainSessionId)?.mainSessionId
  if (existingMain && existingMain !== sessionId) {
    throw new IssueIntakeError('MAIN_SESSION_MISMATCH', `空间「${space.name}」的总管主会话已记录为 ${existingMain}，请在该主会话中操作，避免从另一普通会话改认主会话。`)
  }
}

const ROLE_LABELS = { 'space-manager': ['空间总管', 'space-manager'], 'repo-owner': ['仓库负责人', 'repo-owner'], execution: ['执行', 'execution'], review: ['独立审查', 'review'], arbitration: ['技术裁定', 'arbitration'] }
const ROLE_ID_BY_TOKEN = Object.fromEntries(Object.entries(ROLE_LABELS).flatMap(([id, labels]) => labels.map(label => [label.toLowerCase(), id])))
const SCOPE_GLOBAL = ['全局', '所有仓库', '全部仓库']
const SCOPE_LOCAL = ['本仓', '本仓库', '该仓', '该仓库', '这个仓', '这个仓库']

/** Documented parse format: each clause is one word: action, role, target, provider/model, [effort]. */
function clausesOf(raw) {
  return String(raw ?? '').split(/[，。；;,.!？?\n]+/).map(clause => clause.trim()).filter(Boolean)
}

function tokensOf(clause) {
  return clause.split(/[\s、·]+/).map(token => token.trim()).filter(Boolean)
}

function parseScopeWord(tokens) {
  if (tokens.some(token => SCOPE_GLOBAL.includes(token))) return 'global'
  if (tokens.some(token => SCOPE_LOCAL.includes(token))) return 'this-repository'
  return null
}

function findRoleToken(tokens, roles) {
  const found = roles.filter(id => tokens.some(token => ROLE_LABELS[id].includes(token.toLowerCase())))
  return found.length === 1 ? found[0] : null
}

const TOOL_CALL_ALLOWED_KEYS = new Set(['role', 'spaceId', 'followGlobal', 'provider', 'model', 'reasoningEffort'])

function normalizeEffort(value) {
  return typeof value === 'string' && value !== '' ? value.toLowerCase() : null
}

/**
 * Only accept the exact mock-harness TOOL-CALL hive_configure_model <matching-json> suffix.
 * Rejects any attempt to truncate trailing prose, examples, caveats, or mismatched calls.
 */
function stripVerifiedToolCallSuffix(trimmed, request) {
  if (!/TOOL-CALL/i.test(trimmed)) return { text: trimmed }
  const match = /^(.*)\s+TOOL-CALL\s+hive_configure_model\s+(\{.*\})$/.exec(trimmed)
  if (!match || /TOOL-CALL/i.test(match[1])) {
    return { error: '指令不能包含无效或用于截断的 TOOL-CALL 内容。' }
  }
  let payload
  try {
    payload = JSON.parse(match[2])
  } catch {
    return { error: 'TOOL-CALL 参数不是有效 JSON。' }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { error: 'TOOL-CALL 参数必须是对象。' }
  }
  for (const key of Object.keys(payload)) {
    if (!TOOL_CALL_ALLOWED_KEYS.has(key)) {
      return { error: `TOOL-CALL 包含未允许字段 ${key}。` }
    }
  }
  if (!Object.hasOwn(payload, 'role') || payload.role !== request.role) {
    return { error: 'TOOL-CALL 角色与本次调用不一致。' }
  }
  if ((payload.spaceId ?? null) !== (request.spaceId ?? null)) {
    return { error: 'TOOL-CALL 空间与本次调用不一致。' }
  }
  const payloadFollow = payload.followGlobal === true
  const requestFollow = request.followGlobal === true
  if (payloadFollow !== requestFollow) {
    return { error: 'TOOL-CALL followGlobal 与本次调用不一致。' }
  }
  if (!payloadFollow) {
    if (!Object.hasOwn(payload, 'provider') || payload.provider !== request.provider) {
      return { error: 'TOOL-CALL provider 与本次调用不一致。' }
    }
    if (!Object.hasOwn(payload, 'model') || payload.model !== request.model) {
      return { error: 'TOOL-CALL model 与本次调用不一致。' }
    }
    if (normalizeEffort(payload.reasoningEffort) !== normalizeEffort(request.reasoningEffort)) {
      return { error: 'TOOL-CALL reasoningEffort 与本次调用不一致。' }
    }
  }
  return { text: match[1].trim() }
}

/** Split provider/model at the first slash so model IDs may contain slashes. */
function splitModelRoute(rawRoute) {
  const route = String(rawRoute ?? '').trim()
  const slash = route.indexOf('/')
  if (slash <= 0 || slash === route.length - 1) return null
  const provider = route.slice(0, slash)
  const model = route.slice(slash + 1)
  if (!/^[A-Za-z0-9_.-]+$/.test(provider)) return null
  if (/^\/|\/$|\/\//.test(model)) return null
  if (model.split('/').some(segment => !/^[A-Za-z0-9_.+:@-]+$/.test(segment))) return null
  return { provider, model, route }
}

/** Canonical repositoryKey syntax: lowercase GitHub host/owner/repo, or workspace:ID. */
function isCanonicalRepoKey(value) {
  if (typeof value !== 'string' || !value || /\s/.test(value)) return false
  if (value.startsWith('workspace:')) {
    return value.length > 'workspace:'.length && !value.includes('/')
  }
  if (/^[a-z]+:\/\//i.test(value) || value.includes('#') || value.includes('?')) return false
  const parts = value.split('/')
  if (parts.length !== 3 || parts.some(part => part.length === 0)) return false
  const [host, owner, repo] = parts
  if (host !== host.toLowerCase() || !/^[a-z0-9.-]+(?::\d+)?$/.test(host)) return false
  if (host === 'github.com' && (owner !== owner.toLowerCase() || repo !== repo.toLowerCase())) return false
  return /^[A-Za-z0-9_.-]+$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(repo)
}

/** One direct action clause must strictly match allowed tokens with no trailing text or punctuation. */
function parseSetClause(clause) {
  const tokens = clause.split(/\s+/).filter(Boolean)
  if (tokens.length === 0 || tokens[0] === '仓库' || tokens[0] === '模型') return null
  if (!/模型\s+\S+\/\S+|model/i.test(clause)) return null
  if (parseScopeWord(tokens) === 'global') return { error: '范围子句必须独立成一句；全局范围写「范围 全局」。' }
  const role = findRoleToken(tokens, Object.keys(ROLE_LABELS))
  if (role === null) return null
  const roleTokens = ROLE_LABELS[role].map(label => label.toLowerCase())
  const routeTokens = tokens.filter(token => token.includes('/'))
  if (routeTokens.length !== 1) return { error: '该子句必须包含唯一完整模型 provider/model。' }
  const parsed = splitModelRoute(routeTokens[0])
  if (!parsed) return { error: '模型标识必须是有效的完整 provider/model（按首个斜杠切分）。' }
  const { provider, model, route } = parsed
  const filler = /^(把|将|请|的|模型|推理|强度|设为|设置为|改为|改成|调整到|为|设定|切换成|换成|指定为)$/i
  const rest = tokens.filter(token => token !== route && !roleTokens.includes(token.toLowerCase()) && !filler.test(token) && !SCOPE_LOCAL.includes(token))
  if (rest.length > 1) return { error: '该子句出现多余内容或候选值；只保留一个模型和一个可选强度。' }
  if (rest.length === 1 && !/^[A-Za-z0-9_-]+$/.test(rest[0])) {
    return { error: '该子句出现无效或多余内容；请使用完整规范指令。' }
  }
  const effort = rest.length === 1 ? rest[0].toLowerCase() : null
  return { role, scopeWord: parseScopeWord(tokens), provider, model, effort, raw: clause }
}
function parseRoleClause(clause) {
  const tokens = clause.split(/\s+/).filter(Boolean)
  if (tokens.length !== 2 || tokens[0] !== '角色') return null
  const key = tokens[1].toLowerCase()
  const id = Object.hasOwn(ROLE_ID_BY_TOKEN, key) ? ROLE_ID_BY_TOKEN[key] : null
  return id === null ? null : { role: id, raw: clause }
}

function parseModelClause(clause) {
  const tokens = clause.split(/\s+/).filter(Boolean)
  if (tokens.length === 0 || tokens[0] !== '模型') return null
  if (tokens.length !== 2) return { error: '模型子句必须包含唯一完整模型 provider/model。' }
  const parsed = splitModelRoute(tokens[1])
  if (!parsed) return { error: '模型标识必须是有效的完整 provider/model（按首个斜杠切分）。' }
  return { provider: parsed.provider, model: parsed.model, raw: clause }
}

function parseRepoClause(clause) {
  const tokens = clause.split(/\s+/).filter(Boolean)
  if (tokens.length === 0 || tokens[0] !== '仓库') return null
  if (tokens.length !== 2) return { error: '仓库子句必须写为「仓库 <完整仓库标识>」。' }
  const repoKey = tokens[1]
  if (!isCanonicalRepoKey(repoKey)) {
    return { error: '仓库标识必须使用规范完整值（GitHub 小写 host/owner/repo，无远程用 workspace:ID）。' }
  }
  return { repoKey, raw: clause }
}

function parseEffortClause(clause) {
  const tokens = clause.split(/\s+/).filter(Boolean)
  if (tokens.length === 0 || tokens[0] !== '强度') return null
  if (tokens.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(tokens[1])) {
    return { error: '强度子句必须写为「强度 <取值>」。' }
  }
  return { effort: tokens[1].toLowerCase(), raw: clause }
}

function parseFollowClause(clause) {
  if (clause === '跟随全局') return { role: null, follow: true, raw: clause }
  if (clause === '放弃跟随') return { error: '要恢复跟随请直接写「范围 本仓 · 跟随全局」；「放弃跟随」不是有效动作。' }
  return null
}

function parseScopeClause(clause) {
  const tokens = clause.split(/\s+/).filter(Boolean)
  if (tokens.length !== 2 || tokens[0] !== '范围') return null
  const scopeWord = SCOPE_GLOBAL.includes(tokens[1]) ? 'global' : SCOPE_LOCAL.includes(tokens[1]) ? 'this-repository' : null
  return scopeWord === null ? null : { scope: scopeWord, raw: clause }
}

/**
 * Parse the documented command format and compare it against the actual call.
 * Format (one line, clauses separated by " · "):
 *   角色 执行 · 范围 全局 · 模型 mock/model-a · 强度 low
 *   角色 执行 · 范围 本仓 · 模型 mock/model-a
 *   角色 执行 · 范围 本仓 · 跟随全局
 *   角色 执行 · 范围 本仓 · 仓库 github.com/owner/repo · 模型 provider/path/model · 强度 low
 *   角色 执行 · 范围 本仓 · 仓库 github.com/owner/repo · 跟随全局
 */
/**
 * Require a native main Session that is a registered member of the target
 * space's workspace (or of some bound space for a global change). Model
 * configuration is workspace-scoped state, not a permission grant.
 */
export function assertModelConfigurationAuthority({ listSpaces, workspaceRegistry, agent, spaceId = null }) {
  const callers = findCallerRepos({ listSpaces, workspaceRegistry, agent })
  const verified = []
  for (const caller of callers) {
    if (!verified.some(entry => entry.space.id === caller.space.id && repositoryKey(entry.repo) === repositoryKey(caller.repo))) verified.push(caller)
  }
  if (spaceId !== null) {
    const target = verified.find(entry => entry.space.id === spaceId)
    if (!target) throw new IssueIntakeError('WORKSPACE_MISMATCH', `当前主会话不属于空间 ${spaceId} 的已登记原生工作区，不能修改该仓库的独立模型配置。`)
    return target
  }
  if (verified.length === 0) throw new IssueIntakeError('WORKSPACE_MISMATCH', '当前主会话不属于任何已绑定 Hive 空间的原始工作区，不能修改全局模型配置。')
  return verified[0]
}

export function dependencyGuard({ listSpaces, workspaceRegistry, intakeStore, agent, ref, rootRecord, canAct }) {
  return () => {
    const current = intakeStore.getTakeover(ref)
    const spaces = listSpaces() ?? []
    const space = spaces.find(item => item.id === rootRecord.spaceId)
    if (!space || spaceLifecycleOf(space) !== 'active' || !canAct(space.id)
      || !current || current.id !== rootRecord.id || current.spaceId !== rootRecord.spaceId
      || JSON.stringify(current.plan) !== JSON.stringify(rootRecord.plan)
      || JSON.stringify(current.dependencyVerifications) !== JSON.stringify(rootRecord.dependencyVerifications)) {
      throw new IssueIntakeError('DEPENDENCY_CONTEXT_CHANGED', '空间或依赖计划已变更，请按最新范围重新核实。')
    }
    assertSpaceManagerSession({ listSpaces: () => spaces, workspaceRegistry, intakeStore, agent, existing: current })
  }
}

/**
 * Space manager authority for controlling an already-taken-over issue from the
 * native session: the caller must be a native main session inside the intake's
 * bound space workspace AND the space's recorded manager main session.
 */
export function assertSpaceManagerSession({ listSpaces, workspaceRegistry, intakeStore, agent, existing }) {
  if (!existing?.spaceId) throw new IssueIntakeError('ISSUE_NOT_TAKEN_OVER', '该工单尚未被 Hive 接管，没有登记总管。')
  const callerRepos = findCallerRepos({ listSpaces, workspaceRegistry, agent })
  const caller = callerRepos.find(entry => entry.space.id === existing.spaceId)
  if (!caller) {
    throw new IssueIntakeError('SPACE_ACCESS_DENIED', `当前会话不属于接管来源空间 ${existing.spaceId}，拒绝跨空间控制工单。`)
  }
  assertSpaceMainSession(intakeStore, caller.space, agent.session.id)
  if (!existing.mainSessionId || existing.mainSessionId !== agent.session.id) {
    throw new IssueIntakeError('MAIN_SESSION_MISMATCH', `当前会话不是该工单登记的接管总管主会话（${existing.mainSessionId ?? '未记录'}），拒绝通过普通会话代为控制。`)
  }
  return caller
}

export function analyzeModelConfigurationIntent(text, request = {}) {
  const reject = reason => ({ allowed: false, reason })
  if (typeof text !== 'string') return reject('当前回合没有找到真实用户指令，不能修改模型配置。')
  const trimmed = text.trim()
  if (trimmed === '') return reject('当前回合没有找到真实用户指令，不能修改模型配置。')
  // Reject multiline inputs BEFORE stripping markers or splitting clauses.
  if (/[\r\n\u2028\u2029]/.test(trimmed)) return reject('模型配置指令必须为单行完整指令，不支持多行。')
  if (/[？?]/.test(trimmed)) return reject('询问或讨论不会修改模型配置；如需修改请发送明确指令。')
  const marker = stripVerifiedToolCallSuffix(trimmed, request)
  if (marker.error) return reject(marker.error)
  const commandText = marker.text
  if (commandText === '') return reject('当前回合没有找到真实用户指令，不能修改模型配置。')
  // Documented one-line format separates clauses with ' · '; reject empty or trailing separators.
  const rawClauses = commandText.split(/\s*·\s*/)
  if (rawClauses.some(part => part.trim() === '')) {
    return reject('指令包含空子句或多余分隔符；请使用完整规范格式。')
  }
  const clauses = rawClauses.map(part => part.trim())
  const clauseKinds = []
  const setClauses = []
  const followClauses = []
  const scopeClauses = []
  const effortClauses = []
  const modelClauses = []
  const roleClauses = []
  const repoClauses = []
  for (const clause of clauses) {
    const s = parseSetClause(clause)
    const f = parseFollowClause(clause)
    const sc = parseScopeClause(clause)
    const e = parseEffortClause(clause)
    const m = parseModelClause(clause)
    const r = parseRoleClause(clause)
    const rp = parseRepoClause(clause)
    const matched = []
    if (s) { setClauses.push(s); matched.push('set') }
    if (f) { followClauses.push(f); matched.push('follow') }
    if (sc) { scopeClauses.push(sc); matched.push('scope') }
    if (e) { effortClauses.push(e); matched.push('effort') }
    if (m) { modelClauses.push(m); matched.push('model') }
    if (r) { roleClauses.push(r); matched.push('role') }
    if (rp) { repoClauses.push(rp); matched.push('repo') }
    if (matched.length === 0) {
      return reject(`指令包含无法识别或多余的子句：「${clause}」；请只写唯一完整指令。`)
    }
    if (matched.length > 1) {
      return reject(`指令子句含混：「${clause}」；请使用标准分隔格式。`)
    }
    clauseKinds.push(matched[0])
  }
  const firstError = [...setClauses, ...followClauses, ...effortClauses, ...modelClauses, ...repoClauses].find(clause => clause.error)
  if (firstError) return reject(firstError.error)
  if (scopeClauses.length > 1) return reject('指令中出现多个范围；一次只授权一个范围。')
  if (effortClauses.length > 1) return reject('指令中出现多个强度；一次只授权一个强度。')
  if (modelClauses.length > 1) return reject('指令中出现多个模型；一次只授权一个模型。')
  if (roleClauses.length > 1) return reject('指令中出现多个角色；一次只授权一个角色。')
  if (repoClauses.length > 1) return reject('指令中出现多个仓库；一次只授权一个仓库。')
  if (setClauses.length > 1 || followClauses.length > 1 || (setClauses.length > 0 && followClauses.length > 0)) {
    return reject('指令中出现多个模型动作；一次只授权一个动作。')
  }
  if (setClauses.length === 1 && clauses.length > 1) {
    return reject('单子句模型指令不能与其他子句混用；请使用完整标准格式。')
  }
  if (setClauses.length === 1 && modelClauses.length > 0) return reject('指令中出现多个模型；一次只授权一个模型。')
  if (followClauses.length === 1 && (modelClauses.length > 0 || effortClauses.length > 0)) {
    return reject('「跟随全局」不能同时携带模型或强度子句。')
  }
  if (setClauses.length === 1 && roleClauses.length === 1 && setClauses[0].role !== roleClauses[0].role) {
    return reject('指令中出现多个冲突的角色；一次只授权一个角色。')
  }
  if (followClauses.length === 1 && followClauses[0].role !== null && roleClauses.length === 1 && followClauses[0].role !== roleClauses[0].role) {
    return reject('指令中出现多个冲突的角色；一次只授权一个角色。')
  }
  if (setClauses.length === 1 && setClauses[0].effort !== null && effortClauses.length === 1) {
    return reject('指令中出现多个强度；一次只授权一个强度。')
  }
  if (repoClauses.length === 1) {
    if (scopeClauses.length === 1 && scopeClauses[0].scope === 'global') {
      return reject('全局范围不能携带仓库子句。')
    }
    const order = clauseKinds.join(',')
    const validRepoOrder = order === 'role,scope,repo,model' || order === 'role,scope,repo,model,effort' || order === 'role,scope,repo,follow'
    if (!validRepoOrder) {
      return reject('指定仓库指令必须严格匹配「角色 <角色> · 范围 本仓 · 仓库 <完整仓库标识> · 模型 <provider>/<model> [· 强度 <取值>]」或末尾改为「跟随全局」。')
    }
  }
  const action = setClauses.length === 1
    ? { kind: 'set', ...setClauses[0] }
    : followClauses.length === 1
      ? { kind: 'follow', role: followClauses[0].role ?? (roleClauses.length === 1 ? roleClauses[0].role : undefined) }
      : (scopeClauses.length === 1
        ? {
            kind: 'set',
            role: roleClauses.length === 1 ? roleClauses[0].role : undefined,
            provider: modelClauses.length === 1 ? modelClauses[0].provider : undefined,
            model: modelClauses.length === 1 ? modelClauses[0].model : undefined,
            effort: null,
          }
        : null)
  if (action === null) return reject('缺少模型设置或跟随动作；请使用记录格式，例如「角色 执行 · 范围 全局 · 模型 mock/model-a · 强度 low」。')
  const scope = scopeClauses.length === 1 ? scopeClauses[0].scope : (action.scopeWord ?? null)
  if (scope === null) return reject('缺少明确范围；请写「范围 全局」或「范围 本仓」。')
  if (action.kind === 'set' && (action.provider === undefined || action.model === undefined)) return reject('该指令缺少模型子句；请写「模型 provider/model」。')
  if (action.role === undefined) return reject('该指令缺少角色子句；请写「角色 执行」。')
  if (action.role !== request.role) return reject(`指令角色 ${action.role} 与本次调用角色 ${request.role} 不一致。`)
  if (request.followGlobal === true) {
    if (action.kind === 'set') return reject('本次是恢复跟随操作，指令必须写「跟随全局」。')
  } else {
    if (action.kind !== 'set') return reject('本次是设置模型，指令必须包含唯一模型与可选强度。')
    if (action.provider !== request.provider || action.model !== request.model) return reject(`指令模型 ${action.provider}/${action.model} 与本次调用不一致。`)
    const effort = effortClauses.length === 1 ? effortClauses[0].effort : (setClauses.length === 1 && setClauses[0].effort !== undefined && setClauses[0].effort !== null ? setClauses[0].effort : null)
    if (effort !== (typeof request.reasoningEffort === 'string' && request.reasoningEffort !== '' ? request.reasoningEffort.toLowerCase() : null)) return reject(`指令推理强度 ${effort ?? '（省略）'} 与本次调用不一致；省略强度请调用时不传。`)
  }
  if (scope === 'global') {
    if (repoClauses.length > 0) return reject('全局范围不能携带仓库子句。')
    if ((request.spaceId ?? null) !== null) return reject('全局措辞不能用于修改指定仓库；请写「范围 本仓」。')
    return { allowed: true, scope, action: action.kind }
  }
  if ((request.spaceId ?? null) === null) return reject('指令指向仓库，但本次调用是全局配置；请写「范围 全局」。')
  if (repoClauses.length === 1) {
    const repoKey = repoClauses[0].repoKey
    if (typeof request.repoKey !== 'string' || request.repoKey.trim() === '') {
      return reject('缺少已验证的目标仓库标识，无法核对仓库子句。')
    }
    if (repoKey !== request.repoKey) {
      return reject(`指令仓库 ${repoKey} 与当前授权目标仓库 ${request.repoKey} 不一致。`)
    }
    const bound = Array.isArray(request.boundRepositories) ? request.boundRepositories : []
    const matchesInSpace = bound.filter(entry => entry?.repoKey === repoKey && entry?.spaceId === request.spaceId)
    if (matchesInSpace.length === 0) return reject(`指令仓库 ${repoKey} 未绑定到目标空间 ${request.spaceId}。`)
    if (matchesInSpace.length > 1) return reject(`指令仓库 ${repoKey} 在目标空间 ${request.spaceId} 中匹配多个绑定，请消除含混。`)
    if (typeof request.workspaceId === 'string' && request.workspaceId.trim() !== '' && matchesInSpace[0].workspaceId !== request.workspaceId) {
      return reject(`指令仓库 ${repoKey} 所属工作区与当前授权目标工作区不一致。`)
    }
    return { allowed: true, scope, action: action.kind, repoKey }
  }
  if (request.boundRepositories?.length !== 1) return reject('「本仓」只在唯一已绑定仓库时可用；多仓请写「仓库 <完整仓库标识>」。')
  const sole = request.boundRepositories[0]
  if (sole?.spaceId !== undefined && sole.spaceId !== request.spaceId) return reject('当前唯一绑定仓库不属于目标空间。')
  if (sole?.repoKey !== undefined && typeof request.repoKey === 'string' && request.repoKey.trim() !== '' && sole.repoKey !== request.repoKey) {
    return reject('当前唯一绑定仓库与授权目标仓库不一致。')
  }
  if (sole?.workspaceId !== undefined && typeof request.workspaceId === 'string' && request.workspaceId.trim() !== '' && sole.workspaceId !== request.workspaceId) {
    return reject('当前唯一绑定仓库与授权目标工作区不一致。')
  }
  return { allowed: true, scope, action: action.kind }
}

/**
 * Require a native main Session that is a registered member of the target
 * space's workspace (or of some bound space for a global change). Model
 * configuration is workspace-scoped state, not a permission grant.
 */
export function evaluateStartConditions(repo, issue) {
  const accountVerified = repo?.account?.status === 'verified'
  const devBranchReady = Boolean(repo?.devBranch?.name)
  const issueOpen = issue.state === 'OPEN'
  const blockers = []
  if (!accountVerified) blockers.push('GitHub 账号尚未通过只读认证实时核实')
  if (!devBranchReady) blockers.push('未确认已有开发分支')
  if (!issueOpen) blockers.push('工单已关闭')
  return {
    checks: { workspaceBound: Boolean(repo), accountVerified, devBranchReady, issueOpen },
    readyToStart: blockers.length === 0,
    requiresSecondApproval: false,
    externalSkillsRequired: false,
    dispatchState: 'not-dispatched',
    blockers,
  }
}

function repoForKey(space, key) {
  return allSpaceRepos(space).find(repo => repositoryKey(repo) === key) ?? null
}

function mainSessionClaim(space, repo) {
  const coordinationRepo = space.multiRepoMode ? space.coordinationRepo : space.repo
  return Boolean(coordinationRepo) && coordinationRepo.workspaceId === repo.workspaceId
}

function ownerIdentity(repo) {
  return repo?.owner ? { id: repo.owner.id, displayName: repo.owner.displayName ?? repo.owner.repoName ?? repo.owner.id } : null
}

export function dependencyInfo(issue) {
  const dependencies = []
  const missing = []
  for (const dependency of issue?.blockedBy ?? []) {
    if (dependency.key) dependencies.push(dependency.key)
    else missing.push('前置节点 #' + (dependency.number ?? '?') + ' 缺少完整仓库身份，需核实')
  }
  if (issue?.blockedByTruncated || (issue?.blockedByTotal ?? 0) > (issue?.blockedBy?.length ?? 0)) {
    missing.push('前置工单列表不完整（只返回 ' + (issue.blockedBy?.length ?? 0) + '/' + (issue.blockedByTotal ?? '?') + '），其余不可见，需核实')
  }
  return { dependencies, missing }
}

function applyDependencyReadiness(readiness, dependency) {
  if (dependency.blockers.length === 0) return readiness
  readiness.readyToStart = false
  for (const blocker of dependency.blockers) readiness.blockers.push(blocker)
  return readiness
}

function identifyDependency(issue, node) {
  // gh returns the issue without the ref identity it was linked by; keep the full blockedBy key.
  return {
    ...issue,
    key: node.key,
    repoKey: node.repoKey ?? issue.repoKey ?? null,
    number: issue.number ?? node.number ?? null,
    title: issue.title ?? node.title ?? null,
    state: issue.state ?? node.state ?? null,
    url: issue.url ?? node.url ?? null,
  }
}

async function readDependency({ space, node, repo, readIssue, env, ghPath, exec, cache, abortOnUnavailable = false, resolveGraph = false, stack = new Set(), depth = 0 }) {
  if (!repo) return { issue: node, repoMissing: true }
  let dependencyIssue
  if (cache?.has(node.key)) dependencyIssue = cache.get(node.key)
  else {
    try {
      dependencyIssue = await readIssue({ exec, repoPath: repo.workspacePath, originUrl: repo.remote?.url ?? null, ref: node, env, ghPath })
      if (dependencyIssue) cache?.set(node.key, dependencyIssue)
    } catch (error) {
      // A progress re-check must not rewrite the saved plan when GitHub is simply
      // unreachable: propagate the wait instead of recording a guessed unknown.
      if (abortOnUnavailable && isGithubUnavailable(error)) throw error
      return { issue: node, repoPath: repo.workspacePath, readError: error?.message ?? String(error) }
    }
  }
  if (!dependencyIssue) return { issue: node, repoPath: repo.workspacePath, readError: '只读查询未返回工单数据' }
  const identified = identifyDependency(dependencyIssue, node)
  if (resolveGraph && !dependencyIssue.blockedByTruncated && Array.isArray(dependencyIssue.blockedBy) && dependencyIssue.blockedBy.length > 0) {
    const nextStack = new Set(stack)
    nextStack.add(identified.key)
    const resolved = []
    for (const childNode of dependencyIssue.blockedBy) {
      if (!childNode?.key) {
        resolved.push({ issue: childNode, repoPath: repo.workspacePath, readError: '前置节点缺少完整仓库身份，需核实' })
        continue
      }
      if (nextStack.has(childNode.key)) {
        resolved.push({ issue: childNode, repoPath: repo.workspacePath, readError: '检测到循环依赖，无法核实完成' })
        continue
      }
      resolved.push(await readDependency({
        space, node: childNode, repo: repoForKey(space, childNode.repoKey), readIssue, env, ghPath, exec, cache,
        abortOnUnavailable, resolveGraph: true, stack: nextStack, depth: depth + 1,
      }))
    }
    identified.resolvedBlockedBy = resolved
  }
  return { issue: identified, repoPath: repo.workspacePath }
}

/**
 * Read the given blockedBy nodes and evaluate their original delivery conditions.
 * A cached read is shared between parent expansion, takeover and progress re-checks.
 */
async function evaluateDependencyNodes({ space, nodes, requirements, conditions = [], readIssue, env, ghPath, exec, cache, abortOnUnavailable = false, identityByKey = null, verifications = [], dependentKey = null }) {
  const requirementsByKey = new Map()
  for (const requirement of requirements ?? []) {
    if (!requirement?.dependencyKey) continue
    if (!requirementsByKey.has(requirement.dependencyKey)) requirementsByKey.set(requirement.dependencyKey, [])
    requirementsByKey.get(requirement.dependencyKey).push(requirement)
  }
  const conditionsByKey = new Map()
  for (const condition of conditions ?? []) {
    if (!condition?.dependencyKey) continue
    if (!conditionsByKey.has(condition.dependencyKey)) conditionsByKey.set(condition.dependencyKey, [])
    conditionsByKey.get(condition.dependencyKey).push(condition)
  }
  const entries = []
  for (const node of nodes ?? []) {
    if (!node?.key) continue
    const own = requirementsByKey.get(node.key) ?? []
    const ownConditions = conditionsByKey.get(node.key) ?? []
    const needsCompletion = ownConditions.some(item => item?.kind === 'completion') || (own.length === 0 && ownConditions.length === 0)
    entries.push(await readDependency({
      space, node, repo: repoForKey(space, node.repoKey), readIssue, env, ghPath, exec, cache, abortOnUnavailable,
      resolveGraph: needsCompletion,
    }))
  }
  const artifactResult = evaluateArtifactSet({ dependencies: entries, requirements: requirements ?? [], conditions: conditions ?? [], identityByKey, verifications, dependentKey })
  return artifactResult
}

async function evaluateIssueDependencies({ space, issue, readIssue, env, ghPath, exec, cache, identityByKey = null }) {
  const info = dependencyInfo(issue)
  const artifactResult = await evaluateDependencyNodes({
    space, nodes: issue?.blockedBy ?? [], requirements: issue?.artifactRequirements ?? [], conditions: issue?.dependencyConditions ?? [], readIssue, env, ghPath, exec, cache, identityByKey,
  })
  return {
    dependencies: info.dependencies,
    dependenciesMissing: info.missing,
    details: artifactResult.details,
    unresolved: artifactResult.unresolved,
    blockers: [...info.missing, ...dependencyBlockersOf(artifactResult)],
  }
}

function planItemForKey(plan, key) {
  return plan?.items?.find(item => item.key === key) ?? null
}

async function planItemFromIssue({ targetRef, issue, repo, space, readIssue, env, ghPath, exec, cache }) {
  const deps = await evaluateIssueDependencies({ space, issue, readIssue, env, ghPath, exec, cache })
  const readiness = evaluateStartConditions(repo, issue)
  const baseBlockers = [...readiness.blockers]
  applyDependencyReadiness(readiness, deps)
  const summary = hasSubordinateReferences(issue)
  return {
    key: targetRef.key,
    repoKey: targetRef.repoKey,
    owner: targetRef.owner,
    repo: targetRef.repo,
    number: targetRef.number,
    relation: 'user-appended',
    title: issue.title,
    state: issue.state,
    url: issue.url,
    ownerIdentity: ownerIdentity(repo),
    role: summary ? 'summary' : 'child',
    summary,
    included: true,
    readiness,
    missing: [...readiness.blockers],
    reason: null,
    dependencies: deps.dependencies,
    dependenciesMissing: deps.dependenciesMissing,
    dependencyDetails: deps.details,
    dependencyUnresolved: deps.unresolved,
    dependencyBlockers: deps.blockers,
    baseBlockers,
    artifactRequirements: issue.artifactRequirements ?? [],
    dependencyConditions: issue.dependencyConditions ?? [],
    executableScope: summary ? 'summary' : (readiness.readyToStart ? 'ready' : 'takeover-blocked'),
    requirementRevision: 1,
    requirementDigest: null,
  }
}

async function readTargetIssue({ ref, space, readIssue, env, ghPath, exec }) {
  const repo = repoForKey(space, ref.repoKey)
  if (!repo) throw new IssueIntakeError('REPO_NOT_BOUND', `当前空间未绑定 ${ref.owner}/${ref.repo}，无法调整该工单。`)
  const issue = await readIssue({ exec, repoPath: repo.workspacePath, originUrl: repo.remote?.url ?? null, ref, env, ghPath })
  if (issue.state === 'CLOSED') throw new IssueIntakeError('ISSUE_CLOSED', `${ref.key} 已关闭，不能纳入在途迭代。`)
  return { repo, issue }
}

const RELATION_PRIORITY = { native: 0, 'task-list': 1, 'child-keyword': 2 }

// A parent owns subordinate tickets, so it summarizes them instead of executing.
// Truncated native listings still prove there are unseen subordinates.
function hasSubordinateReferences(issue) {
  return (issue?.subIssues?.length ?? 0) > 0
    || (issue?.related?.explicit?.length ?? 0) > 0
    || issue?.subIssuesTruncated === true
    || (issue?.subIssuesTotal ?? 0) > (issue?.subIssues?.length ?? 0)
}

function sameExpansion(left, right) {
  return left?.runId === right?.runId && left?.batches === right?.batches
}

function closedEvidence({ intakeStore, deliveryReuse, candidate, rootIssue, childIssue, normalized, repo }) {
  const record = intakeStore?.getTakeover?.({ repoKey: candidate.repoKey, number: candidate.number }) ?? null
  const requirements = (rootIssue.artifactRequirements ?? []).filter(r => r?.dependencyKey === candidate.key)
  const conditions = (rootIssue.dependencyConditions ?? []).filter(c => c?.dependencyKey === candidate.key)
  const newScope = extractNewScope(rootIssue.body)
  const reuseInput = {
    issue: { ...childIssue, key: candidate.key, repoKey: candidate.repoKey },
    item: { ...normalized }, record, requirements, conditions, newScope,
    repoPath: repo.workspacePath ?? null,
  }
  const reuse = typeof deliveryReuse?.inspectItem === 'function'
    ? deliveryReuse.inspectItem(reuseInput)
    : assessDeliveryReuse({
        ...reuseInput,
        integrationSettleStore: deliveryReuse?.integrationSettleStore ?? null,
        integrationMergeStore: deliveryReuse?.integrationMergeStore ?? null,
        finalMergeStore: deliveryReuse?.finalMergeStore ?? null,
      })
  const reason = reuse.reusable
    ? '已核对交付版本、证据与需求一致，直接复用，不重开旧单'
    : '已关闭但交付证据或版本存在缺口，不假定已满足、不重开旧单、不派发'
  return { reason, missing: [...reuse.gaps], reuse }
}

function attachReuse(plan, issue) {
  const closedReuseItems = plan.items.filter(item => item.role !== 'root' && item.reuse)
  const rootNewScope = extractNewScope(issue.body)
  const reuseSummary = {
    reusedKeys: closedReuseItems.filter(item => item.reuse.reusable).map(item => item.key),
    gapKeys: closedReuseItems.filter(item => !item.reuse.reusable).map(item => item.key),
    newScope: rootNewScope,
    newScopeAction: rootNewScope.length > 0 ? 'separate' : 'none',
  }
  const rootPlanItem = plan.items.find(item => item.role === 'root')
  if (rootPlanItem && (closedReuseItems.length > 0 || rootNewScope.length > 0)) rootPlanItem.reuse = reuseSummary
  return rootPlanItem
}

// A gap is either still fetchable later (pending) or currently unreadable.
// Transport, rate-limit and truncated listings are pending; auth, missing identity
// and unbound repositories are unreadable until the underlying fact changes.
const TRANSIENT_READ_PATTERN = /rate limit|too many requests|\b429\b|timed? out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|http 50[234]|temporarily unavailable/i

function expansionFailureKind(error) {
  if (!error) return 'unreadable'
  if (error.githubState === 'auth') return 'unreadable'
  if (isGithubUnavailable(error) || error.githubState === 'unavailable' || error.transientFailure === true) return 'pending'
  const text = [error.code, error.message, error.stderr].filter(value => typeof value === 'string').join('\n')
  return TRANSIENT_READ_PATTERN.test(text) ? 'pending' : 'unreadable'
}

function gapReason(kind, detail) {
  return kind === 'pending' ? `暂时未取完（${detail}），待续取` : `确实不可读（${detail}）`
}

function gapMissing(kind, detail) {
  return (kind === 'pending' ? '暂时未取完：' : '确实不可读：') + detail
}

function gapForPending(key, kind, detail, extra = {}) {
  return {
    key, repoKey: null, owner: null, repo: null, number: null, title: null, state: null,
    parentKey: null, relation: 'native', ownerIdentity: null, readiness: null,
    role: 'gap', included: false, gapKind: kind,
    missing: [gapMissing(kind, detail)], reason: gapReason(kind, detail), ...extra,
  }
}

function noteIgnoredReferences(state, issue, parentKey, seen) {
  for (const plain of issue?.related?.plain ?? []) {
    if (!plain?.key || state.seen[plain.key] || seen.has(plain.key)) continue
    state.ignored.push({ parentKey, key: plain.key, repoKey: plain.repoKey, number: plain.number })
  }
}

function relationTimestamps(candidate, state, parentKey) {
  if (state.relationHistoryComplete?.[parentKey] === false) return { addedAt: null, removedAt: null }
  const events = state.relationEvents?.[parentKey] ?? {}
  const event = events[candidate.key] ?? null
  const added = candidate.relationAddedAt ?? candidate.addedAt ?? candidate.relation?.addedAt
    ?? candidate.relationship?.addedAt ?? event?.addedAt ?? null
  const removed = candidate.relationRemovedAt ?? candidate.removedAt ?? candidate.relation?.removedAt
    ?? candidate.relationship?.removedAt ?? event?.removedAt ?? null
  const addedByRaw = candidate.relationAddedBy ?? candidate.addedBy ?? candidate.relation?.addedBy ?? candidate.relationship?.addedBy ?? event?.addedBy ?? null
  return { addedAt: Number.isFinite(Date.parse(added)) ? added : null,
    removedAt: Number.isFinite(Date.parse(removed)) ? removed : null,
    addedBy: typeof addedByRaw === 'string' && addedByRaw.trim() ? addedByRaw.trim() : null }
}

function collectRelationEvents(state, parentKey, issue) {
  if (!state.relationHistoryComplete) state.relationHistoryComplete = {}
  if (issue?.relationHistoryComplete === false || issue?.relationHistoryTruncated === true) {
    state.relationHistoryComplete[parentKey] = false
  } else if (state.relationHistoryComplete[parentKey] === undefined) {
    state.relationHistoryComplete[parentKey] = true
  }
  if (!Array.isArray(issue?.relationEvents)) return
  if (!state.relationEvents) state.relationEvents = {}
  const events = state.relationEvents[parentKey] ??= {}
  for (const raw of issue.relationEvents) {
    if (!raw || typeof raw !== 'object') continue
    const eventRef = raw.subIssue ?? raw.issue ?? raw
    let key = raw.key ?? raw.issueKey ?? null
    if (!key && eventRef?.url) { try { key = parseIssueReference(eventRef.url).key } catch { /* ignored */ } }
    if (!key && eventRef?.repoKey && eventRef?.number) key = eventRef.repoKey + '#' + eventRef.number
    const at = raw.createdAt ?? raw.at ?? raw.occurredAt ?? raw.timestamp ?? null
    if (!key || !Number.isFinite(Date.parse(at))) continue
    const actorRaw = raw.actorLogin ?? raw.actor?.login ?? raw.addedBy ?? (typeof raw.actor === 'string' ? raw.actor : null)
    const actor = typeof actorRaw === 'string' && actorRaw.trim() ? actorRaw.trim() : null
    const type = String(raw.type ?? raw.__typename ?? raw.event ?? '').toLowerCase()
    if (/removed/.test(type)) {
      const previous = Date.parse(events[key]?.removedAt ?? '')
      if (!Number.isFinite(previous) || Date.parse(at) > previous) events[key] = { ...(events[key] ?? {}), removedAt: at }
    } else if (/added/.test(type)) {
      const previous = Date.parse(events[key]?.addedAt ?? '')
      if (!Number.isFinite(previous) || Date.parse(at) > previous) events[key] = { ...(events[key] ?? {}), addedAt: at, ...(actor ? { addedBy: actor } : {}) }
    }
  }
}

function addExpansionCandidate(state, candidate, parentKey, relation, discovery = {}) {
  if (!candidate) return
  const key = candidate.key ?? 'unresolved#' + (candidate.number ?? 'unknown')
  if (key === state.rootKey) return
  const previous = state.seen[key]
  const priority = RELATION_PRIORITY[relation] ?? 9
  if (previous !== undefined) {
    const oldPriority = RELATION_PRIORITY[previous] ?? 9
    if (priority < oldPriority) {
      const queued = state.pending.find(entry => entry.key === key)
      if (queued) { queued.relation = relation; state.seen[key] = relation }
    }
    return
  }
  state.seen[key] = relation
  state.pending.push({ key, candidate: { ...candidate, key }, parentKey, relation, discovery })
}

function collectDirectChildren(state, parentKey, issue, { snapshotAuthorized = false } = {}) {
  collectRelationEvents(state, parentKey, issue)
  const discovery = { snapshotAuthorized }
  for (const sub of issue?.subIssues ?? []) addExpansionCandidate(state, sub, parentKey, 'native', discovery)
  for (const child of issue?.related?.explicit ?? []) addExpansionCandidate(state, child, parentKey, child.relation ?? 'child-keyword', discovery)
}

function enqueueExpansionParent(state, ref, issue, parentKey, relation, { root = false, pageReaderAvailable = true } = {}) {
  noteIgnoredReferences(state, issue, parentKey ?? ref.key, new Set())
  const baselineAt = state.authorizationBaselineAt ? Date.parse(state.authorizationBaselineAt) : NaN
  const snapshotAuthorized = root || issue?.updatedAt === undefined
    || (Number.isFinite(baselineAt) && Number.isFinite(Date.parse(issue.updatedAt)) && Date.parse(issue.updatedAt) <= baselineAt)
  collectDirectChildren(state, ref.key, issue, { snapshotAuthorized })
  const truncated = issue?.subIssuesTruncated === true
    || (issue?.subIssuesTotal ?? issue?.subIssues?.length ?? 0) > (issue?.subIssues?.length ?? 0)
  if (!truncated) return
  // The first page already yielded its candidates above. A paged read starts at the
  // beginning because cursor scope is not available on the plain issue view.
  state.listings.push({
    key: ref.key, ref, parentKey, relation, root, mode: 'paged', started: false, done: false,
    cursor: null, pages: 0, collected: 0, total: issue?.subIssuesTotal ?? null,
    baselineTotal: issue?.subIssuesTotal ?? issue?.subIssues?.length ?? null,
    baselineVersion: typeof issue?.updatedAt === 'string' && issue.updatedAt ? issue.updatedAt : null,
    ...(pageReaderAvailable ? {} : { error: '当前读取器未提供原生子单分页接口，待续取' }),
  })
}

/**
 * Advance a serializable expansion checkpoint by at most one verification batch.
 * Pages and verified issues are committed by the caller after every batch; the
 * cursor, pending retries and authorization baseline therefore survive a restart.
 * A transient failure only defers its own branch. No hard item cap exists here.
 */
async function advanceExpansionBatch(state, {
  space, rootRef, rootIssue, batchSize, pageSize, retries = 0, readIssue,
  readSubIssuesPage, env, ghPath, exec, cache, nowIso, intakeStore, deliveryReuse, ownedTickets,
}) {
  let attempts = 0
  let paused = false
  const authBaseline = state.authorizationBaselineAt ? Date.parse(state.authorizationBaselineAt) : null
  while (attempts < batchSize) {
    while (state.listings[0]?.done) state.listings.shift()
    const listing = state.listings[0]
    if (listing && listing.mode === 'paged' && !listing.started) {
      if (listing.error || !readSubIssuesPage) {
        listing.blocked = true
      } else {
      const repo = repoForKey(space, listing.key)
      let page
      try {
        page = await readSubIssuesPage({
          exec, repoPath: repo?.workspacePath ?? null, originUrl: repo?.remote?.url ?? null,
          ref: listing.ref, after: listing.cursor, first: pageSize, env, ghPath,
        })
        if (!page || !Array.isArray(page.items) || !Number.isSafeInteger(page.totalCount) || page.totalCount < 0) {
          throw Object.assign(new Error('分页返回缺少条目或总数'), { githubState: 'unknown' })
        }
      } catch (error) {
        listing.error = error?.message ?? String(error)
        listing.failureKind = expansionFailureKind(error)
        listing.blocked = true
        continue
      }
      listing.started = true
      listing.pages += 1
      const nextCursor = page.pageInfo?.endCursor ?? null
      if (page.pageInfo?.hasNextPage === true && (!nextCursor || nextCursor === listing.cursor)) {
        listing.error = '分页游标未前进，停止读取以免重复'
        listing.failureKind = 'pending'
        listing.blocked = true
        break
      }
      listing.cursor = nextCursor
      listing.total = page.totalCount
      listing.collected += page.items.length
      const observedVersion = page.updatedAt ?? page.parentUpdatedAt ?? page.parent?.updatedAt ?? page.issue?.updatedAt ?? page.version?.updatedAt
        ?? (typeof page.version === 'string' ? page.version : null) ?? page.snapshotVersion ?? null
      const listingConsistent = typeof listing.baselineVersion === 'string' && typeof observedVersion === 'string'
        && listing.baselineVersion === observedVersion
        && Number.isSafeInteger(listing.baselineTotal) && page.totalCount === listing.baselineTotal
      for (const candidate of page.items) {
        addExpansionCandidate(state, candidate, listing.key, 'native', {
          listingConsistent, baselineVersion: listing.baselineVersion, observedVersion,
          baselineTotal: listing.baselineTotal, observedTotal: page.totalCount,
        })
      }
      if (Array.isArray(page.relationEvents)) collectRelationEvents(state, listing.key, page)
      if (page.pageInfo?.hasNextPage === true) {
        listing.started = false
      } else if (listing.collected < page.totalCount) {
        listing.error = '分页只返回 ' + listing.collected + '/' + page.totalCount + '，剩余范围待续取'
        listing.failureKind = 'pending'
        listing.blocked = true
      } else {
        listing.done = true
      }
      }
    }
    if (state.pending.length === 0) {
      while (state.listings[0]?.done) state.listings.shift()
      const nextListing = state.listings.find(item => !item.done && !item.blocked)
      if (nextListing) {
        if (state.listings[0] !== nextListing) {
          state.listings = [...state.listings.filter(item => item !== nextListing), nextListing]
        }
        continue
      }
      break
    }
    const entry = state.pending.shift()
    if (state.nodes[entry.key] || state.external.some(item => item.key === entry.key) || state.gaps.some(item => item.key === entry.key)) continue
    attempts += 1
    const candidate = entry.candidate
    if (!candidate.repoKey || !candidate.number) {
      state.gaps.push(gapForPending(entry.key, 'unreadable', 'GitHub 节点缺少完整仓库身份，归属不明，需核实', {
        parentKey: entry.parentKey, relation: entry.relation, repoKey: candidate.repoKey ?? null,
        owner: candidate.owner ?? null, repo: candidate.repo ?? null, number: candidate.number ?? null,
      }))
      continue
    }
    const repo = repoForKey(space, candidate.repoKey)
    if (!repo) {
      state.gaps.push(gapForPending(entry.key, 'unreadable', '目标仓库未绑定到当前空间，无法读取工单、核对负责人与账号', {
        parentKey: entry.parentKey, relation: entry.relation, repoKey: candidate.repoKey,
        owner: candidate.owner, repo: candidate.repo, number: candidate.number, title: candidate.title ?? null,
      }))
      continue
    }
    let childIssue
    try {
      childIssue = await readIssue({ exec, repoPath: repo.workspacePath, originUrl: repo.remote?.url ?? null, ref: candidate, env, ghPath })
      if (!childIssue) throw new Error('只读查询未返回工单数据')
    } catch (error) {
      const kind = expansionFailureKind(error)
      const detail = '只读读取工单失败：' + (error?.message ?? error)
      if (kind === 'pending') {
        const deferred = { ...entry, attempts: (entry.attempts ?? 0) + 1,
          failure: { kind, detail: detail + '，待重连或续取后展开' } }
        if (deferred.attempts <= retries) state.pending.push(deferred)
        else state.deferred.push(deferred)
      } else {
        state.gaps.push(gapForPending(entry.key, kind, detail, {
          parentKey: entry.parentKey, relation: entry.relation, repoKey: candidate.repoKey,
          owner: candidate.owner, repo: candidate.repo, number: candidate.number,
          title: candidate.title ?? null, state: candidate.state ?? null,
        }))
      }
      continue
    }
    const relation = relationTimestamps(entry.candidate, state, entry.parentKey)
    let authorization = null
    if (relation.addedAt) {
      if (Number.isFinite(authBaseline) && (!relation.removedAt || Date.parse(relation.removedAt) < Date.parse(relation.addedAt))) {
        if (Date.parse(relation.addedAt) <= authBaseline) {
          authorization = { source: 'trusted-relation-added-at', baselineAt: state.authorizationBaselineAt,
            createdAt: childIssue.createdAt ?? null, relationAddedAt: relation.addedAt }
        }
      }
    } else if (entry.discovery?.snapshotAuthorized === true) {
      authorization = { source: 'original-snapshot-observed-at-baseline', baselineAt: state.authorizationBaselineAt,
        createdAt: childIssue.createdAt ?? null }
    } else if (entry.discovery?.listingConsistent === true) {
      authorization = { source: 'original-listing-version-consistent-with-baseline', baselineAt: state.authorizationBaselineAt,
        createdAt: childIssue.createdAt ?? null, baselineVersion: entry.discovery.baselineVersion }
    }
    if (relation.addedAt && Number.isFinite(authBaseline) && Date.parse(relation.addedAt) > authBaseline) {
      const grants = Array.isArray(state.ownerSplitAuthorizations) ? state.ownerSplitAuthorizations : (state.ownerSplitAuthorization ? [state.ownerSplitAuthorization] : [])
      const grant = grants.find(entryGrant => entryGrant?.repoKey === candidate.repoKey
        && (entryGrant.grantedForKey === entry.parentKey || entryGrant.grantedForKey === rootRef.key))
        ?? state.ownerSplitAuthorization ?? null
      const splitRepo = grant?.repoKey ? repoForKey(space, grant.repoKey) : repo
      const parentIssue = entry.parentKey === rootRef.key ? rootIssue : (state.nodes[entry.parentKey]?.issue ?? null)
      const parentItem = entry.parentKey === rootRef.key ? null : (state.nodes[entry.parentKey]?.item ?? null)
      const verdict = classifyOwnerSplitRelation({
        parentIssue, parentKey: entry.parentKey, childIssue, childCandidate: candidate, relation,
        ownerSplitReceipts: state.ownerSplitReceipts ?? [],
        grant, baselineAt: state.authorizationBaselineAt, repoKey: candidate.repoKey,
        rootKey: rootRef.key, ownerId: splitRepo?.owner?.id ?? null, ownerSessionId: splitRepo?.owner?.sessionId ?? null,
        githubLogin: splitRepo?.account?.login ?? null,
        repoProhibitions: splitRepo ? collectRepoProhibitions(space, splitRepo) : [], parentItem,
      })
      if (verdict.classification === 'owner-authorized-split') {
        const existingOwned = ownedTickets?.get(entry.key)
        const ownerRoot = existingOwned ? (existingOwned.parentKey ?? existingOwned.repoKey + '#' + existingOwned.number) : null
        if (existingOwned && (existingOwned.spaceId !== space.id || ownerRoot !== rootRef.key || existingOwned.scope?.state === 'cancelled' || existingOwned.cancelled === true)) {
          state.rejectedSplits.push({
            key: entry.key, repoKey: candidate.repoKey, owner: candidate.owner, repo: candidate.repo, number: candidate.number,
            parentKey: entry.parentKey, relation: entry.relation, title: childIssue.title ?? candidate.title ?? null,
            state: childIssue.state ?? candidate.state ?? null, createdAt: childIssue.createdAt ?? null,
            relationAddedAt: relation.addedAt, addedBy: relation.addedBy ?? null,
            classification: 'owner-split-denied', code: 'TICKET_OWNERSHIP_CONFLICT',
            reason: '工单已有独立归属、属于其他迭代或已被取消，保留既有归属，不并入本次负责人拆分范围',
            authorized: false, included: false, inheritedStart: false,
          })
          continue
        }
        const inheritedStart = state.startRequested === true
        authorization = {
          source: 'owner-authorized-split', authorized: true, inheritedStart,
          baselineAt: state.authorizationBaselineAt, createdAt: childIssue.createdAt ?? null,
          relationAddedAt: relation.addedAt, addedBy: relation.addedBy ?? null,
          grantedBy: verdict.grantedBy, scope: verdict.scope,
          parentRequirementDigest: verdict.parentRequirementDigest,
          ...(verdict.ownerSplitReceipt ? { ownerSplitReceipt: verdict.ownerSplitReceipt } : {}),
          ownerSplit: true,
        }
      } else if (verdict.classification === 'unknown-attribution') {
        state.uncertain.push({ ...entry, gap: gapForPending(entry.key, 'pending', verdict.reason, {
          parentKey: entry.parentKey, relation: entry.relation, repoKey: candidate.repoKey,
          owner: candidate.owner, repo: candidate.repo, number: candidate.number,
          title: childIssue.title ?? candidate.title ?? null, state: childIssue.state ?? candidate.state ?? null,
          authorizationSource: 'owner-split-attribution-unknown', authorized: null,
          observedRelationAddedAt: relation.addedAt, observedRelationRemovedAt: relation.removedAt,
          observedAddedBy: relation.addedBy ?? null, code: verdict.code, missing: [verdict.reason],
        }) })
        continue
      } else if (verdict.classification === 'split-denied') {
        ;(state.rejectedSplits ??= []).push({
          key: entry.key, repoKey: candidate.repoKey, owner: candidate.owner, repo: candidate.repo, number: candidate.number,
          ref: candidate, parentKey: entry.parentKey, relation: entry.relation,
          title: childIssue.title ?? candidate.title ?? null, state: childIssue.state ?? candidate.state ?? null,
          createdAt: childIssue.createdAt ?? null, relationAddedAt: relation.addedAt, addedBy: relation.addedBy ?? null,
          classification: 'owner-split-denied', code: verdict.code, reason: verdict.reason, matched: verdict.matched ?? null,
          authorized: false, included: false, inheritedStart: false,
        })
        continue
      } else {
        state.external.push({
          key: entry.key, ref: candidate, parentKey: entry.parentKey, relation: entry.relation,
          title: childIssue.title ?? candidate.title ?? null, state: childIssue.state ?? candidate.state ?? null,
          createdAt: childIssue.createdAt ?? null, relationAddedAt: relation.addedAt,
          ...(relation.addedBy ? { addedBy: relation.addedBy } : {}),
          authorizationSource: verdict.authorizationSource ?? 'trusted-relation-added-after-baseline',
          authorized: false, reason: verdict.reason ?? '关系建立时间晚于交办基线，属于外部追加，不继承本次授权，未纳入执行范围',
        })
        continue
      }
    }
    if (!authorization) {
      state.uncertain.push({ ...entry, gap: gapForPending(entry.key, 'pending',
        '关系建立/变更时间或原始清单版本证据缺失/冲突，无法确认该迟读项属于原授权范围；仅该项待核实', {
          parentKey: entry.parentKey, relation: entry.relation, repoKey: candidate.repoKey,
          owner: candidate.owner, repo: candidate.repo, number: candidate.number,
          title: childIssue.title ?? candidate.title ?? null, state: childIssue.state ?? candidate.state ?? null,
          authorizationSource: 'unknown-evidence', authorized: null,
          observedRelationAddedAt: relation.addedAt, observedRelationRemovedAt: relation.removedAt,
        }) })
      continue
    }
    const normalized = {
      key: entry.key, repoKey: candidate.repoKey, owner: candidate.owner, repo: candidate.repo,
      number: candidate.number, title: childIssue.title, state: childIssue.state,
      url: childIssue.url ?? candidate.url, createdAt: childIssue.createdAt ?? null,
    }
    if (childIssue.state === 'CLOSED') {
      state.nodes[entry.key] = {
        candidate, issue: childIssue, parentKey: entry.parentKey, relation: entry.relation,
        item: { ...normalized, parentKey: entry.parentKey, relation: entry.relation, role: 'evidence', included: false,
          ...closedEvidence({ intakeStore, deliveryReuse, candidate, rootIssue, childIssue, normalized, repo }), authorization },
      }
      continue
    }
    const item = await planItemFromIssue({
      targetRef: candidate, issue: childIssue, repo, space, readIssue, env, ghPath, exec, cache,
    })
    const summary = hasSubordinateReferences(childIssue)
    Object.assign(item, {
      ...normalized, parentKey: entry.parentKey, relation: authorization?.source === 'owner-authorized-split' ? 'owner-split' : entry.relation, role: summary ? 'summary' : 'child',
      summary, included: true, authorization,
      ...(authorization?.source === 'owner-authorized-split' ? {
        ownerSplit: true, inheritedStart: authorization.inheritedStart === true,
        relationAddedAt: authorization.relationAddedAt, addedBy: authorization.addedBy ?? null,
      } : {}),
      ...(item.ownerIdentity ? {} : { ownerIdentity: ownerIdentity(repo) }),
    })
    state.nodes[entry.key] = { candidate, issue: childIssue, parentKey: entry.parentKey, relation: entry.relation, item }
    if (authorization?.source === 'owner-authorized-split') {
      // A legal owner split turns an existing leaf task into a summary parent; it must not also execute.
      const parentItem = entry.parentKey === rootRef.key ? null : state.nodes[entry.parentKey]?.item
      if (entry.parentKey === rootRef.key) {
        state.ownerPromotedParents = [...new Set([...(state.ownerPromotedParents ?? []), entry.parentKey])]
      } else if (parentItem && parentItem.summary !== true) {
        parentItem.summary = true
        if (parentItem.role === 'child') parentItem.role = 'summary'
        parentItem.executableScope = 'summary'
        parentItem.queue = { ...(parentItem.queue ?? {}), ready: false, readyAt: null }
        state.ownerPromotedParents = [...new Set([...(state.ownerPromotedParents ?? []), entry.parentKey])]
      }
    }
    noteIgnoredReferences(state, childIssue, entry.key, new Set())
    if (summary) enqueueExpansionParent(state, candidate, childIssue, entry.parentKey, entry.relation, {
      pageReaderAvailable: Boolean(readSubIssuesPage),
    })
  }
  state.batches += 1
  if (!paused && state.pending.length === 0) {
    paused = state.deferred.length > 0 || state.listings.some(item => !item.done)
    state.exhausted = !paused
  } else state.exhausted = false
  return { paused, exhausted: state.exhausted }
}

function expansionSnapshot(state, { rootRef, rootIssue, rootRepo, space }) {
  const items = Object.values(state.nodes).map(node => ({ ...node.item }))
  const nodes = [...Object.values(state.nodes)]
  for (const entry of state.pending) {
    const detail = entry.failure?.detail ?? '分批展开中，尚未读取，待续取'
    items.push(gapForPending(entry.key, 'pending', detail, {
      parentKey: entry.parentKey, relation: entry.relation,
      repoKey: entry.candidate.repoKey ?? null, owner: entry.candidate.owner ?? null,
      repo: entry.candidate.repo ?? null, number: entry.candidate.number ?? null,
      title: entry.candidate.title ?? null, state: entry.candidate.state ?? null,
    }))
  }
  for (const entry of state.deferred) {
    const kind = entry.failure?.kind === 'authorization-unknown' ? 'pending' : (entry.failure?.kind ?? 'pending')
    const detail = entry.failure?.detail ?? '只读读取暂时失败，待续取'
    items.push(gapForPending(entry.key, kind, detail, {
      parentKey: entry.parentKey, relation: entry.relation,
      repoKey: entry.candidate.repoKey ?? null, owner: entry.candidate.owner ?? null,
      repo: entry.candidate.repo ?? null, number: entry.candidate.number ?? null,
      title: entry.candidate.title ?? null, state: entry.candidate.state ?? null,
      authorizationSource: kind === 'pending' ? 'unknown' : undefined,
    }))
  }
  for (const entry of state.uncertain ?? []) items.push({ ...entry.gap })
  for (const listing of state.listings) {
    if (listing.done) continue
    const detail = listing.error
      ? '原生子单列表不完整：' + listing.error
      : '原生子单列表分页尚未取完（已读取 ' + listing.collected + ' 项），待续取'
    items.push(gapForPending('truncated:' + listing.key + ':subIssues', 'pending', detail, {
      repoKey: listing.ref.repoKey, owner: listing.ref.owner, repo: listing.ref.repo, number: null,
      parentKey: listing.key, relation: 'native',
      ...(listing.error ? { failureKind: listing.failureKind ?? 'pending' } : {}),
    }))
  }
  for (const [parentKey, complete] of Object.entries(state.relationHistoryComplete ?? {})) {
    if (complete !== false) continue
    items.push(gapForPending('truncated:' + parentKey + ':relationHistory', 'pending',
      '原生子单关系变更历史尚未取完，无法证明最新 additions/removals；相关迟读项仅待核实，不宣称范围完整', {
        parentKey, relation: 'native', authorizationSource: 'unknown-evidence', authorized: null,
      }))
  }
  for (const gap of state.gaps) items.push({ ...gap })
  const issuesByKey = new Map([[rootRef.key, rootIssue]])
  for (const node of nodes) issuesByKey.set(node.candidate.key, node.issue)
  const ignored = []
  const seenIgnored = new Set()
  for (const entry of state.ignored) {
    if (state.nodes[entry.key] || state.seen[entry.key] || seenIgnored.has(entry.key)) continue
    seenIgnored.add(entry.key)
    ignored.push(entry)
  }
  const incomplete = !state.exhausted || state.listings.some(item => !item.done)
    || items.some(item => item.role === 'gap' && item.gapKind === 'pending')
  return {
    items, ignored, issuesByKey, incomplete,
    external: state.external.map(item => ({ ...item })),
    rejectedSplits: (state.rejectedSplits ?? []).map(item => ({ ...item })),
    promotedParents: [...(state.ownerPromotedParents ?? [])],
  }
}

/** Breadth-first expansion of explicitly related sub-issues, bounded by read count only. Depth never grants or removes execution eligibility. */
async function expandIssueTree({ space, rootRef, rootIssue, readIssue, env, ghPath, exec, cache, intakeStore = null, deliveryReuse = null }) {
  const items = []
  const ignored = []
  const issuesByKey = new Map([[rootRef.key, rootIssue]])
  const seen = new Set([rootRef.key])
  const queue = [{ ref: rootRef, issue: rootIssue }]
  let incomplete = false
  let discovered = 0
  let capped = false
  while (queue.length > 0) {
    const { ref, issue } = queue.shift()
    const candidates = new Map()
    const add = (candidate, relation) => {
      if (!candidate) return
      const key = candidate.key ?? 'unresolved#' + (candidate.number ?? 'unknown')
      if (key === ref.key || seen.has(key)) return
      const existing = candidates.get(key)
      if (!existing || (RELATION_PRIORITY[relation] ?? 9) < (RELATION_PRIORITY[existing.relation] ?? 9)) {
        candidates.set(key, { ...candidate, key, relation })
      }
    }
    for (const sub of issue.subIssues ?? []) add(sub, 'native')
    for (const child of issue.related?.explicit ?? []) add(child, child.relation)
    for (const plain of issue.related?.plain ?? []) {
      if (plain.key === ref.key || seen.has(plain.key)) continue
      ignored.push({ parentKey: ref.key, key: plain.key, repoKey: plain.repoKey, number: plain.number })
    }
    if (issue.subIssuesTruncated || (issue.subIssuesTotal ?? 0) > (issue.subIssues?.length ?? 0)) {
      incomplete = true
      items.push({
        key: 'truncated:' + ref.key + ':subIssues', repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: null,
        parentKey: ref.key,
        relation: 'native', title: null, state: null, ownerIdentity: ownerIdentity(repoForKey(space, ref.repoKey)),
        readiness: null, role: 'gap', included: false, gapKind: 'pending',
        missing: [gapMissing('pending', '原生子单列表不完整（只返回 ' + (issue.subIssues?.length ?? 0) + '/' + (issue.subIssuesTotal ?? '?') + '），其余子单待展开，需续取核实')],
        reason: gapReason('pending', '原生子单列表未返回完整'),
      })
    }
    const candidateList = [...candidates.values()]
    for (let index = 0; index < candidateList.length; index++) {
      const candidate = candidateList[index]
      if (discovered >= MAX_EXPANDED_ISSUES) {
        capped = true
        incomplete = true
        for (const rest of candidateList.slice(index)) {
          items.push({
            key: rest.key, repoKey: rest.repoKey ?? null, owner: rest.owner ?? null, repo: rest.repo ?? null, number: rest.number ?? null,
            parentKey: ref.key, relation: rest.relation, title: rest.title ?? null, state: rest.state ?? null,
            ownerIdentity: ownerIdentity(repoForKey(space, rest.repoKey)), readiness: null,
            role: 'gap', included: false, gapKind: 'pending',
            reason: gapReason('pending', '达到单次展开上限'),
            missing: [gapMissing('pending', '达到单次展开上限，该子单尚未读取，待续取展开')],
          })
        }
        for (const pending of queue) {
          if (!hasSubordinateReferences(pending.issue)) continue
          items.push({
            key: 'pending:' + pending.ref.key + ':subIssues', repoKey: pending.ref.repoKey, owner: pending.ref.owner, repo: pending.ref.repo, number: null,
            parentKey: pending.ref.key, relation: 'native', title: null, state: null,
            ownerIdentity: ownerIdentity(repoForKey(space, pending.ref.repoKey)), readiness: null,
            role: 'gap', included: false, gapKind: 'pending',
            reason: gapReason('pending', '达到单次展开上限'),
            missing: [gapMissing('pending', '达到单次展开上限，该父单的下级尚未展开，待续取展开')],
          })
        }
        queue.length = 0
        break
      }
      seen.add(candidate.key)
      discovered += 1
      if (!candidate.repoKey) {
        items.push({
          key: candidate.key, repoKey: null, owner: null, repo: null, number: candidate.number ?? null,
          parentKey: ref.key,
          relation: candidate.relation, title: candidate.title ?? null, state: candidate.state ?? null,
          ownerIdentity: null, readiness: null, role: 'gap', included: false, gapKind: 'unreadable',
          missing: [gapMissing('unreadable', (candidate.missing ?? 'GitHub 节点缺少完整仓库身份') + '，需核实')],
          reason: gapReason('unreadable', '归属不明，需核实'),
        })
        continue
      }
      const repo = repoForKey(space, candidate.repoKey)
      const base = {
        key: candidate.key,
        parentKey: ref.key,
        repoKey: candidate.repoKey,
        owner: candidate.owner,
        repo: candidate.repo,
        number: candidate.number,
        relation: candidate.relation,
        title: candidate.title ?? null,
        state: candidate.state ?? null,
        url: candidate.url ?? `https://${candidate.repoKey}/issues/${candidate.number}`,
        ownerIdentity: ownerIdentity(repo),
        readiness: null,
        missing: [],
        reason: null,
      }
      if (!repo) {
        items.push({
          ...base, role: 'gap', included: false, gapKind: 'unreadable',
          missing: [gapMissing('unreadable', '目标仓库未绑定到当前空间，无法读取工单、核对负责人与账号')],
          reason: gapReason('unreadable', '仓库未绑定，需核实归属'),
        })
        continue
      }
      let childIssue
      try {
        childIssue = await readIssue({
          exec, repoPath: repo.workspacePath, originUrl: repo.remote?.url ?? null,
          ref: candidate, env, ghPath,
        })
      } catch (error) {
        const kind = expansionFailureKind(error)
        const detail = `只读读取工单失败：${error?.message ?? error}`
        items.push({
          ...base, role: 'gap', included: false, gapKind: kind,
          missing: [gapMissing(kind, kind === 'pending' ? detail + '，待重连或续取后展开' : detail)],
          reason: gapReason(kind, kind === 'pending' ? '读取暂时失败' : '读取失败，需核实'),
        })
        continue
      }
      issuesByKey.set(candidate.key, childIssue)
      cache?.set(candidate.key, childIssue)
      const normalized = { ...base, title: childIssue.title, state: childIssue.state, url: childIssue.url }
      if (childIssue.state === 'CLOSED') {
        items.push({ ...normalized, role: 'evidence', included: false, ...closedEvidence({ intakeStore, deliveryReuse, candidate, rootIssue, childIssue, normalized, repo }) })
        continue
      }
      const summary = hasSubordinateReferences(childIssue)
      const deps = await evaluateIssueDependencies({ space, issue: childIssue, readIssue, env, ghPath, exec, cache })
      const baseReadiness = evaluateStartConditions(repo, childIssue)
      const baseBlockers = [...baseReadiness.blockers]
      const readiness = applyDependencyReadiness(baseReadiness, deps)
      const item = {
        ...normalized, role: summary ? 'summary' : 'child', summary, included: true, readiness,
        missing: [...readiness.blockers],
        dependencies: deps.dependencies, dependenciesMissing: deps.dependenciesMissing,
        dependencyDetails: deps.details, dependencyBlockers: deps.blockers,
        artifactRequirements: childIssue.artifactRequirements ?? [], dependencyConditions: childIssue.dependencyConditions ?? [], baseBlockers,
      }
      queue.push({ ref: candidate, issue: childIssue })
      items.push(item)
    }
    if (capped) break
  }
  return { items, ignored, issuesByKey, incomplete: incomplete || items.some(item => item.role === 'gap') }
}

function executableScopeOf(item) {
  if (!item.included) {
    if (item.role === 'evidence') return 'evidence'
    if (item.role === 'gap') return 'unresolved'
    return 'not-selected'
  }
  if (item.summary === true || item.role === 'summary') return 'summary'
  return item.readiness?.readyToStart ? 'ready' : 'takeover-blocked'
}

function buildPlan({ rootRef, rootIssue, rootRepo, expansion, scope, rootDependency, previousQueue = new Map(), now = new Date().toISOString() }) {
  const rootBaseReadiness = evaluateStartConditions(rootRepo, rootIssue)
  const rootBaseBlockers = [...rootBaseReadiness.blockers]
  const rootReadiness = applyDependencyReadiness(rootBaseReadiness, rootDependency)
  const rootSummary = hasSubordinateReferences(rootIssue) || (expansion.promotedParents ?? []).includes(rootRef.key)
  const items = [{
    key: rootRef.key, repoKey: rootRef.repoKey, owner: rootRef.owner, repo: rootRef.repo, number: rootRef.number,
    relation: 'root', title: rootIssue.title, state: rootIssue.state, url: rootIssue.url,
    ownerIdentity: ownerIdentity(rootRepo), role: 'root', summary: rootSummary, parentKey: null, included: true, readiness: rootReadiness,
    missing: [...rootReadiness.blockers], reason: null,
    dependencies: rootDependency.dependencies, dependenciesMissing: rootDependency.dependenciesMissing,
    dependencyDetails: rootDependency.details, dependencyBlockers: rootDependency.blockers,
    dependencyUnresolved: rootDependency.unresolved ?? [],
    artifactRequirements: rootIssue.artifactRequirements ?? [], dependencyConditions: rootIssue.dependencyConditions ?? [], baseBlockers: rootBaseBlockers,
  }, ...expansion.items]
  const only = new Set(scope.references.map(ref => ref.key))
  const excluded = new Set(scope.excluded.map(ref => ref.key))
  for (const item of items) {
    if (item.role === 'root') continue
    if (item.role === 'evidence' || item.role === 'gap') { item.included = false; continue }
    let included = true
    let reason = item.reason
    if (scope.mode === 'only') {
      included = only.has(item.key)
      if (!included) reason = '用户限定子集外，未纳入本轮'
    }
    if (included && excluded.has(item.key)) { included = false; reason = '用户明确排除，未纳入本轮' }
    item.included = included
    item.reason = reason
  }
  if (scope.mode === 'only') {
    for (const ref of scope.references) {
      if (items.some(item => item.key === ref.key)) continue
      items.push({
        key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number,
        relation: 'user-selected', title: null, state: null, url: ref.url, ownerIdentity: null,
        role: 'gap', included: false, readiness: null,
        missing: ['用户指定项不在明确关联子单中，请核实归属与完整仓库'], reason: '指定项未展开',
      })
    }
  }
  for (const item of items) {
    if (!item.key) continue
    item.iterationKey = rootRef.key
    if (!Number.isSafeInteger(item.requirementRevision)) item.requirementRevision = 1
    if (item.requirementDigest === undefined) item.requirementDigest = null
  }
  const unlockCounts = countEffectiveUnlockables(items.filter(item => item.included))
  for (const item of items) {
    item.executableScope = executableScopeOf(item)
    const previous = previousQueue.get(item.key) ?? null
    const ready = item.executableScope === 'ready'
    item.queue = {
      manualPriority: previous?.manualPriority ?? 0,
      unlockCount: unlockCounts.get(item.key) ?? 0,
      // Resume is a trusted upstream marker; start intent is never folded into it.
      resume: previous?.resume === true,
      ready,
      readyAt: ready ? (previous?.readyAt ?? now) : null,
    }
  }
  const ignored = []
  const seenIgnored = new Set()
  for (const entry of expansion.ignored) {
    if (items.some(item => item.key === entry.key) || seenIgnored.has(entry.key)) continue
    seenIgnored.add(entry.key)
    ignored.push(entry)
  }
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    scope: { mode: scope.mode, selected: scope.references.map(ref => ref.key), excluded: scope.excluded.map(ref => ref.key) },
    items,
    ignored: ignored.slice(0, MAX_IGNORED_REFERENCES),
    ignoredTotal: ignored.length,
    truncated: expansion.incomplete === true,
    ...(expansion.external?.length ? { external: expansion.external.map(item => ({ ...item })) } : {}),
    ...(expansion.rejectedSplits?.length ? { ownerSplitDecisions: expansion.rejectedSplits.map(item => ({ ...item })) } : {}),
  }
}

function refFromDependencyKey(key) {
  const match = /^github\.com\/([^/]+)\/([^#]+)#(\d+)$/.exec(String(key ?? ''))
  if (!match) return null
  const owner = match[1]
  const repo = match[2]
  const number = Number(match[3])
  return { host: 'github.com', owner, repo, number, repoKey: 'github.com/' + owner + '/' + repo, key: 'github.com/' + owner + '/' + repo + '#' + number, url: 'https://github.com/' + owner + '/' + repo + '/issues/' + number }
}

/**
 * Re-check artifact availability for an already taken-over plan.
 * Reuses the saved scope, dependency keys and requirement snapshot; it never expands the
 * takeover, changes inclusion, or touches start intent.
 */
export async function refreshPlanDependencies({ space, plan, readIssue = readGitHubIssue, env = process.env, ghPath = 'gh', exec = execFileAsync, cache = new Map(), now = new Date(), only = null, updates = null, identityByKey = null, abortOnUnavailable = false, verifications = Array.isArray(plan?.dependencyVerifications) ? plan.dependencyVerifications : [] }) {
  const next = structuredClone(plan)
  const summary = { checked: 0, ready: 0, waiting: 0, unknown: 0 }
  const nowIso = now instanceof Date ? now.toISOString() : String(now)
  const touched = only ? new Set(only) : null
  const verified = (Array.isArray(verifications) ? verifications : []).filter(entry => entry?.status === 'verified' && entry.source)
  for (const item of next.items) {
    if (updates && Object.prototype.hasOwnProperty.call(updates, item.key)) {
      const update = updates[item.key]
      if (Array.isArray(update.dependencies)) item.dependencies = [...update.dependencies]
      if (Array.isArray(update.dependenciesMissing)) item.dependenciesMissing = [...update.dependenciesMissing]
      if (Array.isArray(update.artifactRequirements)) item.artifactRequirements = structuredClone(update.artifactRequirements)
      if (Array.isArray(update.dependencyConditions)) item.dependencyConditions = structuredClone(update.dependencyConditions)
    }
  }
  for (const item of next.items) {
    if (!item.included) continue
    if (touched && !touched.has(item.key)) continue
    const hasDependencies = (item.dependencies?.length ?? 0) > 0 || (item.dependenciesMissing?.length ?? 0) > 0
    if (!hasDependencies) continue
    summary.checked += 1
    const nodes = (item.dependencies ?? []).map(refFromDependencyKey).filter(Boolean)
    const itemVerifications = verified.filter(entry => entry.dependentKey === item.key || (entry.kind === 'closure' && Array.isArray(entry.affected) && entry.affected.includes(item.key)))
    const artifactResult = await evaluateDependencyNodes({
      space, nodes, requirements: item.artifactRequirements ?? [], conditions: item.dependencyConditions ?? [], readIssue, env, ghPath, exec, cache, abortOnUnavailable, identityByKey,
      verifications: itemVerifications, dependentKey: item.key,
    })
    const previous = item.dependencyBlockers ?? []
    const base = item.baseBlockers ?? (item.readiness?.blockers ?? []).filter(blocker => !previous.includes(blocker))
    const inventoryCleared = itemVerifications.some(entry => entry.kind === 'inventory' && (entry.answer?.outcome === 'satisfied' || entry.answer?.outcome === 'not-required') && entry.fingerprint === inventoryFingerprint(item.key, item.dependenciesMissing ?? []))
    const blockers = [...(inventoryCleared ? [] : (item.dependenciesMissing ?? [])), ...dependencyBlockersOf(artifactResult)]
    item.baseBlockers = [...base]
    item.dependencyBlockers = blockers
    item.dependencyDetails = artifactResult.details
    item.dependencyUnresolved = artifactResult.unresolved
    item.readiness = { ...(item.readiness ?? {}), blockers: [...base, ...blockers], readyToStart: base.length === 0 && blockers.length === 0 }
    item.missing = [...item.readiness.blockers]
    item.executableScope = executableScopeOf(item)
    if (item.executableScope === 'ready') summary.ready += 1
    else if (artifactResult.details.some(detail => detail.status === 'unknown')) summary.unknown += 1
    else summary.waiting += 1
  }
  const unlockCounts = countEffectiveUnlockables(next.items.filter(item => item.included))
  for (const item of next.items) {
    if (!item.included) continue
    if (touched && !touched.has(item.key)) continue
    const previousQueue = item.queue ?? {}
    const ready = item.executableScope === 'ready'
    item.queue = {
      manualPriority: previousQueue.manualPriority ?? 0,
      unlockCount: unlockCounts.get(item.key) ?? 0,
      resume: previousQueue.resume === true,
      ready,
      readyAt: ready ? (previousQueue.ready === true && previousQueue.readyAt ? previousQueue.readyAt : nowIso) : null,
    }
  }
  return { plan: next, summary }
}

function refOfPlanItem(item) {
  if (!item?.repoKey || !item?.owner || !item?.repo || !Number.isSafeInteger(item?.number)) return null
  return {
    host: item.host ?? 'github.com', owner: item.owner, repo: item.repo, number: item.number,
    repoKey: item.repoKey, key: item.key, url: item.url ?? `https://${item.repoKey}/issues/${item.number}`,
  }
}

/**
 * Local replan after a trusted requirement change (T25).
 *
 * Only plan items that the change can affect are re-evaluated: the changed items
 * plus the included items that depend on them inside the SAME iteration plan.
 * Inclusion is never changed, so newly discovered issues cannot enter scope here.
 * In-flight receipts of an older requirement revision are superseded, and a
 * dependent stays blocked until the upstream really produces a fresh round.
 */
export async function replanIteration({
  space, rootRef, intakeStore, executionStore = null, sessionId,
  claimMainSession = false, review = null, directKeys = [], refreshKeys = [], reason = null,
  readIssue = readGitHubIssue, env = process.env, ghPath = 'gh', exec = execFileAsync, cache = new Map(), now = new Date(),
}) {
  const rootRecord = intakeStore.getTakeover(rootRef)
  if (!rootRecord?.plan) return { found: false, changed: false, reason: 'iteration plan missing' }
  const iterationKey = rootRef.key
  const plan = rootRecord.plan
  // Optimistic guard: async requirement reads must not overwrite a concurrent
  // scope adjustment or another replan that committed while this one waited.
  const expectedPlan = JSON.stringify(plan)
  const byKey = new Map(plan.items.filter(item => item?.key).map(item => [item.key, item]))
  const seeds = new Map()
  for (const target of substantiveTargets(review)) {
    const item = byKey.get(target.key)
    if (!item || !item.included || item.cancelled === true) continue
    seeds.set(target.key, { reason: target.reason, decision: target.decision })
  }
  for (const key of directKeys) {
    const item = byKey.get(key)
    if (!item) continue
    if (!seeds.has(key)) seeds.set(key, { reason: reason ?? '迭代范围已变更', decision: null })
  }
  const blockedKeys = plan.items.filter(item => (item.replanBlocked?.length ?? 0) > 0).map(item => item.key)
  const requestedRefresh = refreshKeys.filter(key => byKey.has(key))
  if (seeds.size === 0 && blockedKeys.length === 0 && requestedRefresh.length === 0) return { found: true, changed: false, unchanged: plan.items.map(item => item.key) }

  // An explicit refresh stays inside that affected closure; a requirement/change
  // review also revisits every previously replan-blocked dependent in the plan.
  const closure = dependencyClosure(plan, requestedRefresh.length > 0
    ? [...seeds.keys(), ...requestedRefresh]
    : [...seeds.keys(), ...blockedKeys])
  const closureSet = new Set(closure)
  const refreshOnly = new Set(requestedRefresh.filter(key => closureSet.has(key) && !seeds.has(key)))
  const nowIso = now instanceof Date ? now.toISOString() : String(now)
  // Only the directly changed issues are re-read; dependents keep their saved relations.
  const updates = {}
  const freshIssues = new Map()
  for (const key of seeds.keys()) {
    const item = byKey.get(key)
    if (!item?.included || item.cancelled === true) continue
    const repo = repoForKey(space, item.repoKey)
    const ref = refOfPlanItem(item)
    if (!repo || !ref) continue
    try {
      const issue = await readIssue({ exec, repoPath: repo.workspacePath, originUrl: repo.remote?.url ?? null, ref, env, ghPath })
      freshIssues.set(key, issue)
      const info = dependencyInfo(issue)
      updates[key] = {
        dependencies: [...new Set((issue.blockedBy ?? []).map(node => node?.key).filter(Boolean))],
        dependenciesMissing: info.missing,
        artifactRequirements: issue.artifactRequirements ?? [],
        dependencyConditions: issue.dependencyConditions ?? [],
      }
    } catch (error) {
      // A failed read keeps the saved requirement snapshot; the invalidation below still holds the item.
      seeds.get(key).readError = error?.message ?? String(error)
    }
  }

  // The new revisions exist before re-evaluation, so an artifact produced for an
  // older revision can never verify the new one.
  const directRevisions = new Map()
  for (const key of seeds.keys()) {
    const item = byKey.get(key)
    if (item) directRevisions.set(key, revisionOf(item) + 1)
  }
  const identityByKey = {}
  for (const item of plan.items) {
    if (!item?.key) continue
    const revision = directRevisions.get(item.key) ?? revisionOf(item)
    if (revision > 1) identityByKey[item.key] = { iterationKey: item.iterationKey ?? iterationKey, requirementRevision: revision }
  }
  const { plan: refreshedPlan } = await refreshPlanDependencies({ space, plan, only: closure, updates, readIssue, env, ghPath, exec, cache, now, identityByKey })
  const refreshedByKey = new Map(refreshedPlan.items.filter(item => item?.key).map(item => [item.key, item]))

  const entries = []
  const direct = []
  const dependents = []
  const unchanged = plan.items.filter(item => !closureSet.has(item.key)).map(item => item.key)
  for (const [key, seed] of seeds) {
    const before = byKey.get(key)
    const after = refreshedByKey.get(key)
    if (!before || !after) continue
    const revision = directRevisions.get(key)
    direct.push({ key, revision })
    entries.push({
      key,
      requirementRevision: revision,
      requirementDigest: requirementDigestOf({ item: after, issue: freshIssues.get(key) ?? null }),
      invalidated: { at: nowIso, revision, reason: seed.reason, reviewFingerprint: review?.fingerprint ?? null },
      patch: refreshedPatch(after),
    })
  }

  // Each still-unverified upstream stays as its own block entry. A first verified
  // upstream never clears a second one, and inherited blocks keep a transitive
  // chain waiting. Missing execution or artifact evidence counts as unverified.
  const roundVerified = (item, upstreamKey, requiredRevision) => {
    const upstreamItem = byKey.get(upstreamKey)
    const execution = executionStore && upstreamItem ? executionStore.getByIssue(upstreamItem.repoKey, upstreamItem.number) : null
    const fresh = hasFreshDelivery({ execution, iterationKey, revision: requiredRevision })
    const detail = (item.dependencyDetails ?? []).find(entry => entry.key === upstreamKey)
    // Completion and merge conditions are proved by their own verified evidence.
    // Only real artifact declarations must also match this iteration and revision.
    const artifactOk = Boolean(detail) && detail.status === 'ready'
      && (detail.artifacts ?? []).every(artifact => artifact.digestVerified === true && artifact.iterationVerified === true && artifact.revisionVerified === true)
    return fresh && artifactOk
  }
  const blockedByKey = new Map()
  for (const key of closure) {
    if (directRevisions.has(key)) { blockedByKey.set(key, []); continue }
    const item = refreshedByKey.get(key)
    if (!item || !item.included) continue
    const candidates = []
    for (const dependencyKey of dependencyKeysOf(item)) {
      if (directRevisions.has(dependencyKey)) {
        const requiredRevision = directRevisions.get(dependencyKey)
        if (!roundVerified(item, dependencyKey, requiredRevision)) {
          candidates.push({ upstreamKey: dependencyKey, requiredRevision, via: dependencyKey, reason: replanBlockReason({ upstreamKey: dependencyKey, requiredRevision }), at: nowIso })
        }
      }
      for (const inherited of blockedByKey.get(dependencyKey) ?? []) candidates.push({ ...inherited, via: dependencyKey })
    }
    // Keep a saved block until its own evidence verifies; a first upstream with a
    // result never erases a second one, and an unreadable path stays conservative.
    for (const prior of item.replanBlocked ?? []) {
      if (!prior?.via || !dependencyKeysOf(item).has(prior.via)) continue
      if (prior.via === prior.upstreamKey) {
        if (!roundVerified(item, prior.upstreamKey, prior.requiredRevision)) candidates.push({ ...prior })
      } else {
        const viaBlocks = blockedByKey.get(prior.via)
        if (viaBlocks === undefined || viaBlocks.some(entry => entry.upstreamKey === prior.upstreamKey)) candidates.push({ ...prior })
      }
    }
    const kept = mergeReplanBlocks(candidates)
    blockedByKey.set(key, kept)
    if (kept.length > 0) {
      dependents.push(key)
      const reasons = kept.map(entry => entry.reason)
      entries.push({
        key,
        replanBlocked: kept,
        patch: {
          ...refreshedPatch(item),
          executableScope: 'takeover-blocked',
          readiness: { ...(item.readiness ?? {}), readyToStart: false, blockers: [...new Set([...(item.readiness?.blockers ?? []), ...reasons])] },
          missing: [...new Set([...(item.missing ?? []), ...reasons])],
          queue: { ...(item.queue ?? {}), ready: false, readyAt: null },
        },
      })
    } else if ((item.replanBlocked?.length ?? 0) > 0 || refreshOnly.has(key)) {
      const patch = refreshedPatch(item)
      const prior = refreshedPatch(byKey.get(key))
      // A repeated completion event that changes nothing must not append another replan record.
      if ((item.replanBlocked?.length ?? 0) > 0 || JSON.stringify(patch) !== JSON.stringify(prior)) {
        entries.push({ key, replanBlocked: null, patch })
      }
    }
  }
  // A repeated event or no-op refresh must not write an empty replan record.
  if (entries.length === 0) return { found: true, changed: false, supersededDeliveries: [], direct: [], dependents: [], unchanged: plan.items.map(item => item.key) }
  const supersededDeliveries = []
  if (executionStore) {
    for (const entry of direct) {
      const item = byKey.get(entry.key)
      if (!item?.repoKey || !Number.isSafeInteger(item.number)) continue
      const execution = executionStore.getByIssue(item.repoKey, item.number)
      if (staleDeliveryIds({ execution, iterationKey, belowRevision: entry.revision }).length === 0) continue
      const result = executionStore.supersedeDeliveries({ repoKey: item.repoKey, number: item.number, iterationKey, belowRevision: entry.revision, reason: '要求已变更：旧回合结果不放行' })
      supersededDeliveries.push(...result.superseded)
    }
  }
  const applied = intakeStore.applyReplan({
    space, rootRef, sessionId, claimMainSession,
    reviewFingerprint: review?.fingerprint ?? null,
    decision: review?.decision ?? null,
    items: entries, expectedPlan,
    summary: { direct: direct.map(entry => entry.key), dependents, supersededDeliveries, unchanged },
  })
  return { found: true, changed: entries.length > 0, ...applied, supersededDeliveries, direct: direct.map(entry => entry.key), dependents, unchanged }
}

export function managerOrderPassed(record, { intakeStore, executionStore, reviewStore }) {
  if (!record.queue?.after) return true
  const [repoKey, numberText] = record.queue.after.split('#')
  const number = Number(numberText)
  const previous = intakeStore.getTakeover({ repoKey, number })
  if (!previous || previous.spaceId !== record.spaceId || previous.scope?.state === 'cancelled' || previous.hold?.active || previous.startIntent?.revoked) return false
  const execution = executionStore?.getByIssue?.(repoKey, number)
  const review = reviewStore?.getLatestByIssue?.(repoKey, number)
  return Boolean(execution?.id && execution.spaceId === record.spaceId && hasUsableCompletedDelivery(execution)
    && review?.executionId === execution.id && review.status === 'passed' && !review.reverification)
}

function currentRoundDelivery(execution) {
  const seat = execution?.seats?.at(-1)
  return (execution?.deliveries ?? []).find(delivery => delivery?.id === seat?.deliveryId) ?? execution?.deliveries?.at(-1) ?? null
}

/** Only a really finished successful round of the current iteration can prove completion; a released seat alone never can. */
export function hasUsableCompletedDelivery(execution) {
  // #226: a diagnosis wait is a parked/suspended round, not an accepted completion
  // that may satisfy downstream dependents — even after its solution is found but
  // before the original session actually consumes it in a new resumed round.
  if (execution?.status === 'cancelled') return false
  if (execution?.safeWait?.kind === 'diagnosis' && !execution.safeWait.consumedAt) return false
  return deliveryIsUsable(currentRoundDelivery(execution))
}

/**
 * Re-check only the already planned dependents of upstream issues whose current
 * round really finished successfully. Used by completion events and by an
 * explicit capacity tick after a restart; failed reads stay conservative and
 * never block other plans or dispatch unrelated work.
 */
function emptyRecheckResult(keys = []) {
  return { checked: [...keys], replans: [], errors: [] }
}

async function processCompletedRecheck(keys, {
  listSpaces, intakeStore, executionStore, sessionId,
  readIssue, env, ghPath, exec, cache, now,
}) {
  const result = emptyRecheckResult(keys)
  const keySet = new Set(keys)
  const spaces = typeof listSpaces === 'function' ? (listSpaces() ?? []) : []
  const seen = new Set()
  for (const record of intakeStore.listTakeovers()) {
    if (record?.scope?.state === 'cancelled' || !record?.plan || !Array.isArray(record.plan.items)) continue
    const rootKey = `${record.repoKey}#${record.number}`
    if (seen.has(rootKey)) continue
    // Always select affected items from the latest persisted plan at processing time.
    const affected = record.plan.items.filter(item => item?.included && item.cancelled !== true
      && ([...dependencyKeysOf(item)].some(key => keySet.has(key))
        || (item.replanBlocked ?? []).some(block => block?.upstreamKey && keySet.has(block.upstreamKey))))
      .map(item => item.key)
    if (affected.length === 0) continue
    seen.add(rootKey)
    const space = spaces.find(item => item.id === record.spaceId)
    if (!space) { result.errors.push({ rootKey, message: '空间不存在或未绑定，无法重核依赖。' }); continue }
    // Paused/archived spaces are frozen: completion events never mutate their
    // plan, queue or execution records until an explicit resume.
    if (spaceLifecycleOf(space) !== 'active') continue
    try {
      const replanned = await replanIteration({
        space, rootRef: recordRef(record), intakeStore, executionStore,
        sessionId: sessionId ?? record.mainSessionId ?? 'capacity-recheck',
        review: null, directKeys: [], refreshKeys: affected,
        readIssue, env, ghPath, exec, cache, now,
      })
      if (replanned.changed) result.replans.push({ rootKey, direct: replanned.direct, dependents: replanned.dependents })
    } catch (error) {
      result.errors.push({ rootKey, message: error?.message ?? String(error) })
    }
  }
  return result
}

async function runRecheckQueue(intakeStore, state) {
  try {
    while (state.queue.length > 0) {
      const entry = state.queue.shift()
      for (const key of entry.keys) state.pending.delete(key)
      state.active = new Set(entry.keys)
      let result
      try {
        result = await processCompletedRecheck(entry.keys, entry.context)
      } catch (error) {
        result = emptyRecheckResult(entry.keys)
        result.errors.push({ message: error?.message ?? String(error) })
      }
      for (const key of entry.keys) {
        state.active.delete(key)
        state.done.add(key)
      }
      const settled = []
      for (const waiter of state.waiters) {
        if (waiter.entry === entry) {
          waiter.result.replans.push(...result.replans)
          waiter.result.errors.push(...result.errors)
        }
        if ([...waiter.all].every(key => state.done.has(key))) {
          settled.push(waiter)
          waiter.resolve(waiter.result)
        }
      }
      if (settled.length > 0) state.waiters = state.waiters.filter(waiter => !settled.includes(waiter))
    }
    for (const waiter of state.waiters) waiter.resolve(waiter.result)
    state.waiters = []
  } finally {
    if (state.queue.length === 0 && recheckQueues.get(intakeStore) === state) recheckQueues.delete(intakeStore)
  }
}

/**
 * Serialize completion rechecks per intake store. Different completed keys for
 * the same plan queue behind the running pass and are re-selected from the
 * latest plan; an identical event arriving while its key is in flight coalesces
 * onto that pass instead of writing twice. Callers await their queued pass so
 * capacity backfill only runs after all of their affected dependents were checked.
 */
function scheduleCompletedRecheck(intakeStore, keys, context) {
  let state = recheckQueues.get(intakeStore)
  if (!state) {
    state = { active: new Set(), pending: new Set(), done: new Set(), queue: [], waiters: [] }
    recheckQueues.set(intakeStore, state)
  }
  const all = [...new Set(keys)]
  if (all.every(key => state.done.has(key))) return Promise.resolve(emptyRecheckResult(all))
  const newKeys = []
  for (const key of all) {
    if (state.active.has(key) || state.pending.has(key) || state.done.has(key)) continue
    state.pending.add(key)
    newKeys.push(key)
  }
  // An identical event already active/pending/done coalesces with that pass:
  // no second write is scheduled and the duplicate caller is not blocked on it.
  if (newKeys.length === 0) return Promise.resolve(emptyRecheckResult(all))
  let resolve
  const promise = new Promise(done => { resolve = done })
  const waiter = { all: new Set(all), entry: null, result: emptyRecheckResult(all), resolve }
  if (newKeys.length > 0) {
    const entry = { keys: newKeys, context }
    waiter.entry = entry
    state.queue.push(entry)
  }
  state.waiters.push(waiter)
  if (!state.running) state.running = runRecheckQueue(intakeStore, state)
  return promise
}

export async function recheckCompletedDependents({
  listSpaces, intakeStore, executionStore, completedKeys = null, sessionId = null,
  readIssue = readGitHubIssue, env = process.env, ghPath = 'gh', exec = execFileAsync, cache = new Map(), now = new Date(),
}) {
  const result = emptyRecheckResult()
  if (!intakeStore || typeof intakeStore.listTakeovers !== 'function' || !executionStore || typeof executionStore.list !== 'function') return result
  const keys = new Set(completedKeys ?? executionStore.list()
    .filter(record => hasUsableCompletedDelivery(executionStore.getByIssue(record.repoKey, record.number)))
    .map(record => `${record.repoKey}#${record.number}`))
  result.checked = [...keys]
  if (keys.size === 0) return result
  return scheduleCompletedRecheck(intakeStore, keys, {
    listSpaces, intakeStore, executionStore, sessionId, readIssue, env, ghPath, exec, cache, now,
  })
}

function executionOf(executionStore, record) {
  if (!executionStore || typeof executionStore.getByIssue !== 'function') return null
  try {
    return executionStore.getByIssue(record.repoKey, record.number) ?? null
  } catch {
    return null
  }
}

function ownershipView(record, intakeStore) {
  const key = record.repoKey + '#' + record.number
  const all = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
  const parent = record.parentKey
    ? all.find(item => item.spaceId === record.spaceId && item.repoKey + '#' + item.number === record.parentKey) ?? null
    : null
  const ownsOtherTickets = Array.isArray(record.plan?.items) && record.plan.items.some(item =>
    item?.key && item.key !== key && item.role !== 'root' && item.role !== 'gap' && item.role !== 'evidence')
  const ownerKey = record.parentKey ?? key
  return {
    ticketKey: key,
    kind: record.parentKey ? 'iteration-child' : ownsOtherTickets ? 'iteration-main' : 'standalone',
    ownerKey,
    ownerTitle: parent?.title ?? (ownerKey === key ? record.title ?? null : null),
    parentKey: record.parentKey ?? null,
    spaceId: record.spaceId ?? null,
    spaceName: record.spaceName ?? null,
    takenOverBy: record.takeover?.sessionId ?? null,
    ownerSessionId: parent?.takeover?.sessionId ?? record.takeover?.sessionId ?? null,
  }
}

function progressView(record, executionStore) {
  const execution = executionOf(executionStore, record)
  const lastActivity = Array.isArray(record.activity) ? record.activity.at(-1) : null
  const planItems = Array.isArray(record.plan?.items) ? record.plan.items : null
  return {
    issueState: record.issueState ?? null,
    issueUpdatedAt: record.issueUpdatedAt ?? null,
    takeoverAt: record.takeover?.takenOverAt ?? null,
    startRequested: record.startIntent?.requested === true,
    startRequestedAt: record.startIntent?.requestedAt ?? null,
    scopeState: record.scope?.state ?? 'active',
    activityCount: Array.isArray(record.activity) ? record.activity.length : 0,
    lastActivity: lastActivity ? { type: lastActivity.type ?? null, at: lastActivity.at ?? null } : null,
    ...(planItems ? {
      plan: {
        total: planItems.length,
        included: planItems.filter(item => item?.included === true && item?.cancelled !== true).length,
        ready: planItems.filter(item => item?.included === true && item?.cancelled !== true && item.executableScope === 'ready').length,
        cancelled: planItems.filter(item => item?.cancelled === true).length,
      },
    } : {}),
    execution: execution ? {
      status: execution.status ?? null,
      sessionId: execution.sessionId ?? null,
      seat: Array.isArray(execution.seats) ? execution.seats.at(-1)?.status ?? null : null,
      deliveries: Array.isArray(execution.deliveries) ? execution.deliveries.length : 0,
      testRuns: Array.isArray(execution.testRuns) ? execution.testRuns.length : 0,
    } : null,
  }
}

function resultView(record, executionStore) {
  const execution = executionOf(executionStore, record)
  const deliveries = Array.isArray(execution?.deliveries) ? execution.deliveries : []
  const latest = deliveries.at(-1) ?? null
  return {
    issueState: record.issueState ?? null,
    scopeState: record.scope?.state ?? 'active',
    replacementKey: record.scope?.replacementKey ?? null,
    executionStatus: execution?.status ?? null,
    sessionId: execution?.sessionId ?? null,
    delivery: latest ? {
      id: latest.id ?? null,
      status: latest.status ?? null,
      acceptedAt: latest.acceptedAt ?? null,
      endKind: latest.endKind ?? null,
      error: latest.error ?? null,
    } : null,
    deliveries: deliveries.length,
    testRuns: Array.isArray(execution?.testRuns) ? execution.testRuns.length : 0,
    lastError: execution?.lastError ?? null,
  }
}

function intakeView(record, { intakeStore, executionStore }) {
  return {
    ownership: ownershipView(record, intakeStore),
    progress: progressView(record, executionStore),
    result: resultView(record, executionStore),
  }
}

// #184/#105/#106 shared takeover action-policy helpers for manual takeover,
// cross-batch expansion and background resumption. Policy never grants START.
async function evaluateTakeoverAction(policyStore, authorizeModel, { repoKey, issueKey = null, spaceId = null, defaultRepoAuthorization = null, evidence = null } = {}) {
  if (!policyStore) return null
  return evaluateDiscoverTakeoverPolicy({
    store: policyStore, action: 'takeover', repoKey, issueKey, spaceId,
    authorizeModel, defaultRepoAuthorization, evidence,
  })
}

function takeoverDecisionStillAllows(policyStore, decision, { repoKey, issueKey = null, spaceId = null, defaultRepoAuthorization = null } = {}) {
  if (!policyStore) return true
  return decisionStillAllows(decision, { store: policyStore, action: 'takeover', repoKey, issueKey, spaceId, defaultRepoAuthorization })
}

async function filterTakeoverPlanEntries({
  policyStore, authorizeModel, spaceId, rootRepoKey, rootKey, defaultRootReason, defaultChildReason,
  rootDecision, evidenceTrigger, plan, included,
}) {
  if (!policyStore) return { plan, included }
  const rootStillAllowed = () => takeoverDecisionStillAllows(policyStore, rootDecision, {
    repoKey: rootRepoKey, issueKey: rootKey, spaceId, defaultRepoAuthorization: defaultRootReason,
  })
  if (!rootStillAllowed()) return null
  const excluded = new Set()
  const allowedEntries = []
  for (const entry of included) {
    if (entry.item.role === 'root' || entry.ref.key === rootKey) { allowedEntries.push(entry); continue }
    const decision = await evaluateTakeoverAction(policyStore, authorizeModel, {
      repoKey: entry.ref.repoKey, issueKey: entry.ref.key, spaceId,
      defaultRepoAuthorization: defaultChildReason,
      evidence: { trigger: evidenceTrigger, spaceId, rootKey, repoKey: entry.ref.repoKey, issueKey: entry.ref.key },
    })
    if (decision.effect !== 'allow' || !takeoverDecisionStillAllows(policyStore, decision, {
      repoKey: entry.ref.repoKey, issueKey: entry.ref.key, spaceId, defaultRepoAuthorization: defaultChildReason,
    })) {
      excluded.add(entry.ref.key)
      continue
    }
    allowedEntries.push(entry)
  }
  // Re-check root immediately before returning for the write: async model verdicts must not survive tightening.
  if (!rootStillAllowed()) return null
  if (excluded.size === 0) return { plan, included: allowedEntries }
  return {
    plan: { ...plan, items: plan.items.map(item => excluded.has(item.key) ? { ...item, included: false } : item) },
    included: allowedEntries,
    excludedKeys: [...excluded],
  }
}

function managerTarget(callers, ref, context) {
  const matches = callers.filter(({ space, repo }) => space.multiRepoMode && mainSessionClaim(space, repo)
    && space.businessRepos.some(target => repoMatchesReference(target, ref)))
  if (!matches.length) return null
  const authorized = matches.filter(({ space }) => space.managerSessionId === context.agent.session.id)
  if (authorized.length !== 1) throw new IssueIntakeError('MANAGER_REQUIRED', '仓库已绑定。跨仓交办需要唯一的现任项目主管，请核对空间和主管会话。')
  const { space } = authorized[0]
  authorizeManagerSession({ ...context, space })
  const repo = space.businessRepos.find(item => repoMatchesReference(item, ref))
  const directory = workspaceDirectory(context.workspaceRegistry, context.workspaceRegistry.get(repo.workspaceId))
  if (!directory || canonicalOrResolved(directory) !== canonicalOrResolved(repo.workspacePath) || !repo.owner?.id) {
    throw new IssueIntakeError('WORKSPACE_MISMATCH', '目标业务仓的工作区或负责人绑定失效，请在项目空间核对。')
  }
  return { space, repo, managed: true }
}

function boardCancelled(record) {
  return record?.scope?.state === 'cancelled' && record.scope.source === 'board'
}

async function renewalFor({ agent, evidence, record, executionStore, ref, space, model }) {
  if (!boardCancelled(record) || record.spaceId !== space.id) return null
  const current = await readCurrentTurnUserEvidence(agent, { requireOpen: true, includeTime: true })
  const cancelledAt = Date.parse(record.scope.cancelledAt)
  if (!Number.isSafeInteger(current.userSeq) || current.userSeq !== evidence.userSeq || current.text !== evidence.text
    || !Number.isFinite(current.time) || !Number.isFinite(cancelledAt) || current.time < cancelledAt) {
    throw new IssueIntakeError('STALE_RETAKE', '取消后需要当前用户重新发出接管指令。')
  }
  const target = { spaceId: space.id, repoKey: ref.repoKey, number: ref.number, adjustmentId: record.scope.adjustmentId }
  const execution = executionStore?.getByIssue?.(ref.repoKey, ref.number)
  // A previous attempt may have archived the execution before an intake write failed.
  const previous = execution ?? executionStore?.getRetiredExecution?.(target)
  return { intakeId: record.id, adjustmentId: target.adjustmentId, sessionId: previous?.sessionId ?? null, model,
    retire() {
      const live = executionStore?.getByIssue?.(ref.repoKey, ref.number)
      if (live?.id !== execution?.id || live?.sessionId !== execution?.sessionId) throw new IssueIntakeError('EXECUTION_CHANGED', '执行登记已变化，请重新核实。')
      if (live) executionStore.retireCancelledExecution(target)
    },
  }
}

export async function executeTakeoverBatch(options, deliver) {
  const { listSpaces, workspaceRegistry, agent, intakeStore } = options
  const anchor = parseIssueReference(options.reference)
  // A cancellation that arrives during a remote read must win.
  const cancellations = new Map(intakeStore.listTakeovers().filter(boardCancelled).map(r => [`${r.repoKey}#${r.number}`, r.scope.adjustmentId]))
  options = { ...options, cancellations }
  const evidence = await readCurrentTurnUserEvidence(agent)
  const callers = findCallerRepos(options)
  const manager = callers.find(({ space, repo }) => space.multiRepoMode && mainSessionClaim(space, repo)
    && space.managerSessionId === agent.session.id && space.businessRepos.some(r => repoMatchesReference(r, anchor)))
  const direct = analyzeUserInstruction(evidence.text)
  const request = manager && direct.kind !== 'takeover' && direct.kind !== 'scope-error'
    ? await managerInstruction({ space: manager.space, agent, evidence, interpret: direct.kind === 'conflict' ? null : options.interpret }) : null
  if (request && direct.kind === 'conflict' && !(request.ordered && request.references.length > 1)) {
    throw new IssueIntakeError('EXPLICIT_INTENT_REQUIRED', '本轮指令范围冲突，未接管。')
  }
  if (manager && !request && !['takeover', 'scope-error'].includes(direct.kind)) {
    const reason = !evidence.text.trim() ? '当前没有可核验的用户消息，不能用工具参数代替授权。'
      : direct.kind === 'discussion' ? '本轮为讨论或询问，未接管。'
      : '未能核对本轮授权与目标，未接管。请主管先展示待办工单和顺序，再确认执行范围，无需用户重抄命令。'
    throw new IssueIntakeError('EXPLICIT_INTENT_REQUIRED', reason)
  }
  if (!request) {
    const local = !manager && options.interpret && callers.find(({ repo }) => repoMatchesReference(repo, anchor))
    if (local && !['takeover', 'scope-error', 'conflict'].includes(direct.kind)) {
      const intent = await managerInstruction({ ...local, agent, evidence, interpret: options.interpret })
      if (intent) return deliver(await takeOne({ ...options, direct: { ...intent, kind: 'takeover', interpreted: true }, evidence }))
    }
    return deliver(await takeOne({ ...options, direct, evidence }))
  }
  if (request.references[0].key !== anchor.key) throw new IssueIntakeError('TARGET_MISMATCH', '本次调用必须从用户指定的首单开始，不能跳过前置工单或换单。')
  for (const ref of request.references) {
    const target = managerTarget(callers, ref, { workspaceRegistry, intakeStore, agent })
    if (target?.space.id !== manager.space.id) throw new IssueIntakeError('REPO_NOT_BOUND', `当前主管空间未绑定 ${ref.key}，未提交本批工单。`)
  }
  if (request.ordered) {
    const existing = intakeStore.listTakeovers().filter(r => r.spaceId === manager.space.id)
    const predecessors = new Map(existing.filter(r => !boardCancelled(r)).map(r => [r.repoKey + '#' + r.number, r.queue?.after]))
    for (const [i, ref] of request.references.entries()) {
      if (!i) continue
      const after = request.references[i - 1].key
      const prior = existing.find(r => r.repoKey === ref.repoKey && r.number === ref.number)
      if (prior?.parentKey || (!boardCancelled(prior) && (prior?.plan || (prior?.queue?.after !== after && options.executionStore?.getByIssue?.(ref.repoKey, ref.number))))) {
        throw new IssueIntakeError('ORDER_CONFLICT', '后置单已有归属或执行记录，未提交本批。')
      }
      if (predecessors.get(ref.key) && predecessors.get(ref.key) !== after) throw new IssueIntakeError('ORDER_CONFLICT', '已登记的前置工单不同，请核对顺序。')
      predecessors.set(ref.key, after)
      const visited = new Set([ref.key])
      for (let key = after; key; key = predecessors.get(key)) {
        if (visited.has(key)) throw new IssueIntakeError('ORDER_CONFLICT', '本次顺序会造成循环等待，未提交。')
        visited.add(key)
      }
    }
  }
  const results = []
  for (const ref of request.references) {
    const previous = request.ordered ? results.at(-1)?.record : null
    try {
      const taken = await takeOne({ ...options, reference: ref.url }, { request, evidence, spaceId: manager.space.id, previous })
      results.push(await deliver(taken))
    } catch (error) {
      if (!results.length) throw error
      return { ...results[0], batch: results, stopped: `${ref.key} 未完成，后续未提交。${error.message}` }
    }
  }
  return results.length === 1 ? results[0] : { ...results[0], batch: results }
}

export async function executeTakeover(options) {
  return executeTakeoverBatch(options, result => result)
}

async function takeOne({
  direct, evidence, cancellations,
  inspectTarget = null,
  listSpaces,
  workspaceRegistry,
  intakeStore,
  executionStore = null,
  agent,
  reference,
  readIssue = readGitHubIssue,
  env = process.env,
  ghPath = 'gh',
  exec = execFileAsync,
  canExpand = () => true,
  deliveryReuse = null,
  readSubIssuesPage = null,
  expansionBatchSize = DEFAULT_EXPANSION_BATCH,
  expansionPageSize = DEFAULT_EXPANSION_PAGE,
  expansionRetries = 0,
  now = new Date(),
  policyStore = null,
  authorizeModel = null,
  worktreeMode = null,
  workKind = null,
  verificationTarget = null,
}, batch = null) {
  const ref = parseIssueReference(reference)
  const requestedWorktreeMode = normalizeWorktreeMode(worktreeMode)
  const requestedWorkKind = workKind !== undefined && workKind !== null && workKind !== '' ? normalizeWorkKind(workKind) : null
  if (requestedWorktreeMode === 'no-worktree' && requestedWorkKind === 'code') {
    throw new IssueIntakeError('INVALID_WORK_KIND', '无工作树模式只支持 verification 或 investigation，修改源码请使用 worktree。')
  }
  const normalizedTarget = verificationTarget !== undefined && verificationTarget !== null
    ? normalizeVerificationTarget(verificationTarget)
    : null
  const turnEvidence = batch || direct.interpreted ? await readCurrentTurnUserEvidence(agent) : evidence
  const userText = turnEvidence.text
  const original = batch?.evidence ?? evidence
  if (turnEvidence.userSeq !== original.userSeq || userText !== original.text) throw new IssueIntakeError('SOURCE_CHANGED', '用户指令已变化，已停止交办。')
  const instruction = batch ? { kind: 'takeover', references: [ref], startRequested: batch.request.startRequested } : direct
  function sourceFor(after) {
    const { userSeq, turnSeq, turn } = turnEvidence
    const source = { userSeq, turnSeq, turn }
    if (batch) source.managerProof = managerProof(userText, ref.key, after ?? '')
    else if (instruction.startRequested) source.intentProof = managerProof(userText, ref.key)
    return source
  }
  const targetMatches = instruction.references.length === 1 && instruction.references[0].key === ref.key
  if (instruction.kind !== 'takeover' || !targetMatches) {
    throw new IssueIntakeError('EXPLICIT_INTENT_REQUIRED', clarifyIntent(instruction, ref))
  }
  const callerRepos = findCallerRepos({ listSpaces, workspaceRegistry, agent })
  if (callerRepos.length === 0) {
    throw new IssueIntakeError('WORKSPACE_MISMATCH', '当前会话不是任何已绑定空间的已登记原生工作区成员。')
  }
  const context = { workspaceRegistry, intakeStore, agent }
  const caller = callerRepos.find(entry => repoMatchesReference(entry.repo, ref)) ?? managerTarget(callerRepos, ref, context)
  if (!caller) {
    throw new IssueIntakeError('REPO_NOT_BOUND', `当前会话所在空间未绑定 ${ref.owner}/${ref.repo}；不能接管未绑定仓库的工单。`)
  }
  if (batch && (!caller.managed || caller.space.id !== batch.spaceId)) throw new IssueIntakeError('WORKSPACE_MISMATCH', '主管或空间已变化。')
  const { space } = caller
  let rootRepo = caller.repo
  const sessionId = agent.session.id
  // Only the coordination repo (or the sole repo of a single-repo space) owns the space main session.
  // A business-repo session may take its own target issue but must never register itself as space main.
  const claimMainSession = mainSessionClaim(space, rootRepo)
  if (claimMainSession) assertSpaceMainSession(intakeStore, space, sessionId)
  const model = agent.model?.current?.() ?? null
  // #184/#105/#106: the independent takeover action policy is checked BEFORE any
  // remote issue read. Explicit forbid/tightening refuses with zero writes; only
  // the untouched factory default global manual honors the verified native user
  // instruction that executeTakeover already proved for this exact reference.
  const rootDefaultReason = 'explicit-native-user-instruction'
  const rootTakeoverDecision = await evaluateTakeoverAction(policyStore, authorizeModel, {
    repoKey: ref.repoKey, issueKey: ref.key, spaceId: space.id, defaultRepoAuthorization: rootDefaultReason,
    evidence: { trigger: 'execute-takeover', spaceId: space.id, repoKey: ref.repoKey, issueKey: ref.key },
  })
  if (policyStore && rootTakeoverDecision.effect !== 'allow') {
    const forbidden = rootTakeoverDecision.effect === 'deny'
    throw new IssueIntakeError(
      forbidden ? 'TAKEOVER_POLICY_DENIED' : 'TAKEOVER_POLICY_NOT_AUTHORIZED',
      forbidden
        ? `当前 takeover 动作策略明确禁止接管 ${ref.key}（${rootTakeoverDecision.reason}${rootTakeoverDecision.forbiddenSourceRule ? '，来源 ' + rootTakeoverDecision.forbiddenSourceRule : ''}）；本次未读取远端、未写入任何记录。`
        : `当前 takeover 动作策略未授权接管 ${ref.key}（${rootTakeoverDecision.reason}，模式 ${rootTakeoverDecision.mode ?? 'unknown'}）；本次未读取远端、未写入任何记录。`,
    )
  }
  const assertRootTakeoverStillAllowed = () => {
    if (!policyStore) return
    if (!takeoverDecisionStillAllows(policyStore, rootTakeoverDecision, {
      repoKey: ref.repoKey, issueKey: ref.key, spaceId: space.id, defaultRepoAuthorization: rootDefaultReason,
    })) {
      throw new IssueIntakeError('TAKEOVER_POLICY_REVOKED', `接管 ${ref.key} 的授权在执行前已收紧或变化；本次未写入该授权动作，已完成的接管不会回滚。`)
    }
  }
  const authorizePlanItems = async (planValue, includedEntries, defaultChildReason, evidenceTrigger) => {
    if (!policyStore) return { plan: planValue, included: includedEntries }
    const authorized = await filterTakeoverPlanEntries({
      policyStore, authorizeModel, spaceId: space.id, rootRepoKey: ref.repoKey, rootKey: ref.key,
      defaultRootReason: rootDefaultReason, defaultChildReason, rootDecision: rootTakeoverDecision,
      evidenceTrigger, plan: planValue, included: includedEntries,
    })
    if (authorized) return authorized
    assertRootTakeoverStillAllowed()
    return { plan: planValue, included: includedEntries }
  }
  if (caller.managed && inspectTarget) {
    const facts = await inspectTarget(rootRepo.workspacePath, { exec, env, ghPath })
    if (!repoMatchesReference(facts, ref) || canonicalOrResolved(facts.gitRoot) !== canonicalOrResolved(rootRepo.workspacePath)) {
      throw new IssueIntakeError('TARGET_CHANGED', '业务仓实际路径或 origin 与项目空间绑定不一致，未接管。')
    }
    rootRepo = { ...rootRepo, account: facts.account }
  }
  let issue
  try {
    issue = await readIssue({
      exec,
      repoPath: rootRepo.workspacePath,
      originUrl: rootRepo.remote?.url ?? null,
      ref,
      env,
      ghPath,
    })
  } catch (error) {
    // An unreachable GitHub is a wait, not a partial takeover: nothing is written.
    if (isGithubUnavailable(error)) {
      throw new IssueIntakeError('GITHUB_UNAVAILABLE', `GitHub 暂不可达：${ref.owner}/${ref.repo}#${ref.number} 未接管、未写入任何记录。已授权且上下文完整的存量任务可继续本地修改、测试、审查与提交；新接管等待重连。`)
    }
    throw error
  }
  if (issue.state === 'CLOSED') {
    throw new IssueIntakeError('ISSUE_CLOSED', `${ref.owner}/${ref.repo}#${ref.number} 已关闭，不能作为待开工工单接管；如需继续请重开或新建关联单。`)
  }
  // Q77: once a ticket is owned by a main iteration, a standalone takeover command only
  // returns the incumbent, progress and result. It never detaches, re-expands sub-issues,
  // grants a second main access, or rewrites a cancelled/replaced record.
  const existingOwned = intakeStore.getTakeover(ref)
  if (boardCancelled(existingOwned) && existingOwned.scope.adjustmentId !== cancellations.get(ref.key)) {
    throw new IssueIntakeError('STALE_RETAKE', '读取期间已取消，请重新发送接管指令。')
  }
  const retake = await renewalFor({ agent, evidence: turnEvidence, record: existingOwned, executionStore, ref, space, model })
  const startRenewedChild = existingOwned?.scope?.state === 'active' && existingOwned.cancellationHistory?.length
    && !existingOwned.startIntent.requested && instruction.startRequested
  if (existingOwned?.parentKey && existingOwned.spaceId === space.id && (retake || startRenewedChild)) {
    const owner = intakeStore.listTakeovers().find(r => r.spaceId === space.id && `${r.repoKey}#${r.number}` === existingOwned.parentKey)
    if (!owner || owner.mainSessionId !== sessionId || owner.scope?.state === 'cancelled' || owner.issueState === 'CLOSED') {
      throw new IssueIntakeError('OWNER_INACTIVE', '请在原主管会话重新接管所属主单后，再接管子单。')
    }
    const item = owner.plan?.items.find(i => i.key === ref.key)
    if (!item || item.replacementKey || (!retake && item.cancelled)) throw new IssueIntakeError('OWNER_CHANGED', '请核实子单所在的原主单计划。')
    if (batch?.previous) throw new IssueIntakeError('ORDER_CONFLICT', '已有主单的子单请在原计划内安排顺序。')
    const deps = await evaluateIssueDependencies({ space, issue, readIssue, env, ghPath, exec, cache: new Map() })
    const readiness = applyDependencyReadiness(evaluateStartConditions(rootRepo, issue), deps)
    const summary = item.role === 'summary' || item.summary === true
    const after = item.queue?.after ?? existingOwned.queue?.after
    const blockers = [...readiness.blockers]
    if (after) blockers.push(`等待 ${after} 成功交付并通过独立审查`)
    const ready = !summary && readiness.readyToStart && !item.replanBlocked
    const queue = { ready: ready && !after, blockers, manualPriority: item.queue?.manualPriority ?? 0, ...(after ? { after } : {}) }
    const startSource = sourceFor(after)
    if (retake) retake.child = { readiness, queue, dependencies: deps.dependencies, dependencyDetails: deps.details,
      dependencyBlockers: deps.blockers, dependencyUnresolved: deps.unresolved ?? [], missing: readiness.blockers,
      executableScope: summary ? 'summary' : ready ? 'ready' : 'takeover-blocked' }
    assertBinding(false)
    assertRootTakeoverStillAllowed()
    const result = intakeStore.takeOver({ space, ref, issue, sessionId, model, queue, retake, claimMainSession,
      startRequested: !summary && instruction.startRequested, startSource })
    return { ...result, ...readiness, readyToStart: queue.ready, blockers, ref, dependencies: deps.dependencies, dependencyDetails: deps.details,
      ...intakeView(result.record, { intakeStore, executionStore }) }
  }
  if (existingOwned && (existingOwned.spaceId !== space.id || existingOwned.parentKey)) {
    if (existingOwned.spaceId !== space.id) {
      // Keep the established cross-space refusal code and zero-write atomicity.
      assertRootTakeoverStillAllowed()
      intakeStore.takeOver({ space, ref, issue, sessionId, model, startRequested: instruction.startRequested, claimMainSession })
    }
    const current = findCallerRepos({ listSpaces, workspaceRegistry, agent })
    const target = caller.managed ? managerTarget(current, ref, context) : current.find(entry => entry.space.id === space.id && repoMatchesReference(entry.repo, ref))
    const stillBound = target?.space.id === space.id && target.repo.workspaceId === rootRepo.workspaceId
      && target.repo.workspacePath === rootRepo.workspacePath && target.repo.owner?.id === rootRepo.owner?.id
    if (!stillBound) throw new IssueIntakeError('WORKSPACE_MISMATCH', '核对期间原工作区绑定已失效，请重新确认。')
    const baseReadiness = evaluateStartConditions(rootRepo, issue)
    const savedQueue = existingOwned.queue ?? null
    const cancelledScope = existingOwned.scope?.state === 'cancelled'
    const ownerRecord = existingOwned.parentKey
      ? intakeStore.listTakeovers().find(record => record.spaceId === existingOwned.spaceId && record.repoKey + '#' + record.number === existingOwned.parentKey) ?? null
      : null
    const ownerItem = ownerRecord?.plan?.items?.find(item => item?.key === ref.key) ?? null
    const readiness = {
      ...baseReadiness,
      readyToStart: cancelledScope ? false : baseReadiness.readyToStart && (savedQueue ? savedQueue.ready === true : true),
      blockers: [
        ...new Set([
          ...(savedQueue?.blockers ?? []),
          ...baseReadiness.blockers,
          ...(cancelledScope ? ['范围已取消或被替换，等待原主单或管理者核实'] : []),
        ]),
      ],
    }
    return {
      record: existingOwned, created: false, startRecorded: false,
      ...readiness,
      dependencies: ownerItem?.dependencies ?? [],
      dependencyDetails: ownerItem?.dependencyDetails ?? [],
      ref,
      ...intakeView(existingOwned, { intakeStore, executionStore }),
    }
  }
  const scope = instruction.scope ?? { mode: instruction.interpreted && hasSubordinateReferences(issue) ? 'parent-only' : 'all', references: [], excluded: [] }
  if (batch && hasSubordinateReferences(issue)) throw new IssueIntakeError('SCOPE_REQUIRED', '该工单包含子单，请在计划中核对范围，未自动扩大授权。')
  const existingIntakes = intakeStore.listTakeovers()
  const previousQueue = new Map()
  for (const record of existingIntakes) {
    const key = record.repoKey + '#' + record.number
    if (record.queue) previousQueue.set(key, record.queue)
    for (const item of record.plan?.items ?? []) if (item.queue) previousQueue.set(item.key, item.queue)
  }
  const dependencyCache = new Map()
  const rootDependency = await evaluateIssueDependencies({ space, issue, readIssue, env, ghPath, exec, cache: dependencyCache })
  const after = batch?.previous ? batch.previous.repoKey + '#' + batch.previous.number : null
  const priorOrder = retake ? null : existingOwned?.queue?.after
  const startSource = sourceFor(after ?? priorOrder)
  function assertBinding(checkExpansion = true) {
    const current = findCallerRepos({ listSpaces, workspaceRegistry, agent })
    const target = caller.managed ? managerTarget(current, ref, context) : current.find(entry => entry.space.id === space.id && repoMatchesReference(entry.repo, ref))
    const stillBound = target?.space.id === space.id && target.repo.workspaceId === rootRepo.workspaceId
      && target.repo.workspacePath === rootRepo.workspacePath && target.repo.owner?.id === rootRepo.owner?.id
    if (!stillBound) throw new IssueIntakeError('WORKSPACE_MISMATCH', '核对期间原工作区绑定已失效，请重新确认。')
    const existing = intakeStore.getTakeover(ref)
    const businessRepo = isBusinessRepo(space, rootRepo)
    const parent = issue?.parent ?? null
    const preservesExistingOwnership = hasNonStandaloneOwnership(existing)
    if (businessRepo && parent && !preservesExistingOwnership) {
      const parentLabel = typeof parent === 'string' ? parent : (parent?.key ?? parent?.url ?? (parent?.owner && parent?.repo && parent?.number ? `${parent.owner}/${parent.repo}#${parent.number}` : '身份不完整'))
      throw new IssueIntakeError('STANDALONE_PARENT_REQUIRES_MANAGER', `业务仓工单 ${ref.key} 带父单（${parentLabel}）；子单须沿用主单归属，未接管父单或协调仓父单须由空间主管核实归属，不能按业务仓独立单接管或移交负责人。本次未接管、未写入任何记录。`)
    }
    if (checkExpansion && incremental && !canExpand(space.id)) throw new IssueIntakeError('EXPANSION_PAUSED', '当前暂停，保留已核实的批次。')
    return existing
  }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString()
  const batchSize = Number.isSafeInteger(expansionBatchSize) && expansionBatchSize > 0 ? expansionBatchSize : DEFAULT_EXPANSION_BATCH
  const pageSize = Math.max(1, Math.min(100, Number.isSafeInteger(expansionPageSize) ? expansionPageSize : DEFAULT_EXPANSION_PAGE))
  const retries = Number.isSafeInteger(expansionRetries) && expansionRetries >= 0 ? expansionRetries : 0
  const pageReader = readSubIssuesPage ?? (readIssue === readGitHubIssue ? readGitHubSubIssuesPage : null)
  const incremental = scope.mode !== 'parent-only' && hasSubordinateReferences(issue)
  const scopeKey = JSON.stringify({ mode: scope.mode, selected: scope.references?.map(item => item.key) ?? [], excluded: scope.excluded?.map(item => item.key) ?? [] })
  const existingRoot = intakeStore.getTakeover(ref)
  const ownedTickets = new Map(intakeStore.listTakeovers().map(record => [record.repoKey + '#' + record.number, record]))
  // Owner split authority comes ONLY from the current real user turn or an earlier
  // trusted direct-user grant. Issue/comment text, model claims and tool arguments never grant it.
  const parsedSplitGrant = parseOwnerSplitGrant(userText, {
    targetKey: ref.key, rootKey: ref.key, parentKey: ref.key, repoKey: ref.repoKey,
    ownerId: rootRepo.owner?.id ?? null, ownerSessionId: rootRepo.owner?.sessionId ?? null,
    githubLogin: rootRepo.account?.login ?? null, sessionId, now: nowIso, context: 'takeover-user-turn',
  })
  let ownerSplitAuthorization = null
  if (parsedSplitGrant.grant) {
    ownerSplitAuthorization = { ...parsedSplitGrant.grant, parentRequirementDigest: ownerSplitRequirementDigest(issue), parentTitle: issue.title }
  } else {
    for (const prior of collectOwnerSplitGrants(existingRoot)) {
      const priorCheck = validateOwnerSplitGrant(prior, { rootKey: ref.key, parentKey: ref.key, repoKey: ref.repoKey, ownerId: rootRepo.owner?.id ?? null, ownerSessionId: rootRepo.owner?.sessionId ?? null, githubLogin: rootRepo.account?.login ?? null })
      if (priorCheck.valid) { ownerSplitAuthorization = structuredClone(prior); break }
    }
  }
  const persistedGrants = mergeOwnerSplitGrants(collectOwnerSplitGrants(existingRoot), ownerSplitAuthorization ? [ownerSplitAuthorization] : [])
  const persistedReceipts = ownerSplitReceiptsOf(existingRoot)
  const saved = existingRoot?.plan?.expansionCheckpoint
  const sameScope = saved?.version === 1 && saved.rootKey === ref.key && saved.scopeKey === scopeKey
    && saved.spaceId === space.id
  let expansion
  let plan
  let checkpoint = null
  let committedTakeover = null
  if (incremental) {
    checkpoint = !retake && sameScope && !saved.exhausted ? structuredClone(saved) : {
      version: 1, rootKey: ref.key, spaceId: space.id, scopeKey,
      // undefined is a legacy test reader that never exposed createdAt; an
      // explicit missing/invalid value is an unconfirmed identity, not legacy.
      authorizationBaselineAt: nowIso,
      startedAt: nowIso, batchSize, batches: 0, exhausted: false,
      seen: { [ref.key]: 'root' }, nodes: {}, pending: [], deferred: [], listings: [],
      gaps: [], ignored: [], external: [], uncertain: [], rejectedSplits: [], ownerPromotedParents: [],
      ownerSplitAuthorization: ownerSplitAuthorization ? structuredClone(ownerSplitAuthorization) : null,
      ownerSplitAuthorizations: persistedGrants.map(grant => structuredClone(grant)),
      ownerSplitReceipts: persistedReceipts,
      relationEvents: {}, relationHistoryComplete: {}, runId: randomUUID(), phase: 'running',
      rootIssue: structuredClone(issue), scope: structuredClone(scope), startRequested: instruction.startRequested === true,
    }
    if (instruction.startRequested || !checkpoint.startRequested) {
      Object.assign(checkpoint, { startRequested: instruction.startRequested === true, startSource, sessionId, model })
    }
    checkpoint.rejectedSplits ??= []
    checkpoint.ownerPromotedParents ??= []
    if (!checkpoint.ownerSplitAuthorization && ownerSplitAuthorization) checkpoint.ownerSplitAuthorization = structuredClone(ownerSplitAuthorization)
    checkpoint.ownerSplitAuthorizations = persistedGrants.map(grant => structuredClone(grant))
    checkpoint.ownerSplitReceipts = mergeOwnerSplitReceipts(persistedReceipts, checkpoint.ownerSplitReceipts)
    // A restart gives every deferred branch a fresh attempt budget, without ever
    // re-reading an already verified node or forgetting a saved page cursor.
    checkpoint.pending.push(...checkpoint.deferred.map(entry => ({ ...entry, attempts: 0 })))
    checkpoint.deferred = []
    for (const listing of checkpoint.listings) {
      if (listing.done) continue
      delete listing.error
      delete listing.failureKind
      listing.started = false
    }
    checkpoint.batchSize = batchSize
    if (!pageReader) {
      enqueueExpansionParent(checkpoint, ref, issue, null, 'root', { root: true, pageReaderAvailable: false })
    } else {
      enqueueExpansionParent(checkpoint, ref, issue, null, 'root', { root: true })
    }
    let loopGuard = 0
    let expectedCheckpoint = saved
    while (true) {
      const step = await advanceExpansionBatch(checkpoint, {
        space, rootRef: ref, rootIssue: issue, batchSize, pageSize, retries, readIssue,
        readSubIssuesPage: pageReader, env, ghPath, exec, cache: dependencyCache, intakeStore, deliveryReuse, ownedTickets, nowIso,
      })
      expansion = expansionSnapshot(checkpoint, { rootRef: ref, rootIssue: issue, rootRepo, space })
      plan = buildPlan({ rootRef: ref, rootIssue: issue, rootRepo, expansion, scope, rootDependency, previousQueue, now: nowIso })
      if (checkpoint.ownerSplitAuthorization) plan.ownerSplitAuthorization = structuredClone(checkpoint.ownerSplitAuthorization)
      plan.expansionAudit = {
        version: 1, startedAt: checkpoint.startedAt, authorizationBaselineAt: checkpoint.authorizationBaselineAt,
        batchSize: checkpoint.batchSize, batches: checkpoint.batches,
        discovered: Object.keys(checkpoint.seen).length,
        verified: Object.keys(checkpoint.nodes).length,
        pending: checkpoint.pending.length + checkpoint.deferred.length + (checkpoint.uncertain?.length ?? 0)
          + checkpoint.listings.filter(item => !item.done).length + checkpoint.gaps.length,
        external: checkpoint.external.map(item => ({ key: item.key, createdAt: item.createdAt, authorizationSource: item.authorizationSource, authorized: false })),
      }
      if (plan.items?.[0]?.role === 'root') {
        plan.items[0].authorization = {
          source: 'direct-takeover-user-turn', baselineAt: checkpoint.authorizationBaselineAt ?? nowIso,
          createdAt: issue.createdAt ?? null, startRequested: instruction.startRequested === true,
        }
      }
      checkpoint.phase = step.exhausted || step.paused ? 'paused' : 'running'
      if (!plan.truncated) delete plan.expansionCheckpoint
      else plan.expansionCheckpoint = structuredClone(checkpoint)
      const included = plan.items.filter(item => item.included).map(item => ({
        item,
        ref: { host: 'github.com', owner: item.owner, repo: item.repo, number: item.number,
          repoKey: item.repoKey, key: item.key, url: item.url },
        issue: item.role === 'root' ? issue : expansion.issuesByKey.get(item.key),
      }))
      attachReuse(plan, issue)
      const authorizedBatch = await authorizePlanItems(plan, included, 'explicit-native-user-instruction', 'execute-takeover-batch')
      // A scope adjustment may have cleared this checkpoint while a read awaited
      // the network. Its newer plan wins; the older expansion never recreates it.
      const liveBefore = intakeStore.getTakeover(ref)
      if (!sameExpansion(liveBefore?.plan?.expansionCheckpoint, expectedCheckpoint)) {
        throw new IssueIntakeError('EXPANSION_SUPERSEDED', '读取期间计划范围或批次已变更，保留最新计划。')
      }
      assertBinding()
      assertRootTakeoverStillAllowed()
      const committed = intakeStore.takeOverPlan({
        space, rootRef: ref, rootIssue: issue, plan: authorizedBatch.plan, included: authorizedBatch.included, sessionId: checkpoint.sessionId, model: checkpoint.model,
        startSource: checkpoint.startSource, startRequested: checkpoint.startRequested, claimMainSession,
        retake: committedTakeover ? null : retake,
      })
      committedTakeover = committed
      expectedCheckpoint = committed.plan.expansionCheckpoint
      if (step.exhausted || step.paused) break
      loopGuard += 1
      if (loopGuard > 100000) throw new IssueIntakeError('EXPANSION_NO_PROGRESS', '分批展开未取得进展，已保留最后检查点。')
    }
    // The last committed plan is authoritative (including its checkpoint and queue).
    plan = committedTakeover.plan
    expansion = { items: plan.items, issuesByKey: expansion.issuesByKey, ignored: plan.ignored ?? [] }
  } else {
    expansion = scope.mode === 'parent-only'
      ? { items: [], ignored: [], issuesByKey: new Map(), incomplete: false }
      : await expandIssueTree({ space, rootRef: ref, rootIssue: issue, readIssue, env, ghPath, exec, cache: dependencyCache, intakeStore, deliveryReuse })
    plan = buildPlan({ rootRef: ref, rootIssue: issue, rootRepo, expansion, scope, rootDependency, previousQueue, now: nowIso })
    if (ownerSplitAuthorization) plan.ownerSplitAuthorization = structuredClone(ownerSplitAuthorization)
  }
  if (plan.items?.[0]?.role === 'root') {
    plan.items[0].authorization = {
      source: 'direct-takeover-user-turn', baselineAt: checkpoint?.authorizationBaselineAt ?? nowIso,
      createdAt: issue.createdAt ?? null, startRequested: instruction.startRequested === true,
    }
  }
  // Dependency-only work is still one independent business issue. Only an actual
  // batch/plan shape (children, selection, truncation) keeps the legacy plan path.
  const structuralPlan = plan.items.some(item => item.role !== 'root') || (!caller.managed && plan.ignored.length > 0) || plan.scope.mode !== 'all' || plan.truncated
  const hasDependencies = rootDependency.dependencies.length > 0 || rootDependency.dependenciesMissing.length > 0
  const rootPlanItem = attachReuse(plan, issue)
  const hasPlan = structuralPlan || hasDependencies
  const existing = assertBinding()
  const parent = issue?.parent ?? null
  const inferredReportOnly = requestedWorktreeMode === null && requestedWorkKind === null && !structuralPlan
    && typeof issue.body === 'string' && parseDeliveryRequirements(issue.body).deliverable === 'report'
  const effectiveWorktreeMode = requestedWorktreeMode
    ?? (requestedWorkKind === 'verification' || requestedWorkKind === 'investigation' ? 'no-worktree' : null)
    ?? (inferredReportOnly ? 'no-worktree' : null)
  const effectiveWorkKind = effectiveWorktreeMode === 'no-worktree'
    ? (requestedWorkKind ?? (inferredReportOnly ? 'investigation' : normalizeWorkKind(null, { baseline: { body: issue.body ?? '', title: issue.title ?? '' } })))
    : (requestedWorktreeMode === 'worktree' ? (requestedWorkKind ?? 'code') : requestedWorkKind)
  // A cancelled round is already checked for settled deliveries by retireCancelledExecution.
  // Otherwise never change the ownership of an existing execution.
  const hasActiveExecution = !retake && Boolean(executionStore?.getByIssue?.(ref.repoKey, ref.number))
  const hasChildren = existing && !existing.standalone && intakeStore.listTakeovers().some(item =>
    item.spaceId === space.id && (item.parentKey === ref.key || item.directParentKey === ref.key))
  const standalone = classifyStandaloneTakeover({
    space,
    repo: rootRepo,
    sessionId,
    hasPlan: structuralPlan,
    hasParent: Boolean(parent),
    existing,
    initiatedBy: caller.managed ? 'space-manager' : null,
    hasChildren,
    hasActiveExecution,
  })
  const directStandalone = Boolean(standalone) && !structuralPlan
  if (!hasPlan || directStandalone) {
    const readiness = applyDependencyReadiness(evaluateStartConditions(rootRepo, issue), rootDependency)
    if (!retake && after && (existing?.plan || existing?.parentKey || (priorOrder !== after && executionStore?.getByIssue?.(ref.repoKey, ref.number)))) throw new IssueIntakeError('ORDER_CONFLICT', '后置工单已进入其他计划或已经执行，无法追溯添加顺序。')
    if (!retake && after && existing?.queue?.after && existing.queue.after !== after) throw new IssueIntakeError('ORDER_CONFLICT', '工单已有不同前置，请核对原顺序。')
    const prerequisite = after ?? priorOrder
    if (prerequisite) {
      readiness.readyToStart = false
      readiness.blockers.push(`等待 ${prerequisite} 成功交付并通过独立审查`)
    }
    assertRootTakeoverStillAllowed()
    // multi-repo business-repo handoffs are standalone: no coordination main or
    // planned ownership is created. Existing non-standalone ownership is kept as-is,
    // and a dependency-only independent issue stays on this direct path.
    const result = intakeStore.takeOver({
      space, ref, issue, sessionId, model, startRequested: instruction.startRequested, claimMainSession,
      standalone, retake, hasActiveExecution,
      startSource, // exact user turn, including any manager order
      ownerSplitAuthorization: ownerSplitAuthorization ? structuredClone(ownerSplitAuthorization) : null,
      worktreeMode: effectiveWorktreeMode,
      workKind: effectiveWorkKind,
      verificationTarget: normalizedTarget,
      queue: {
        ...(prerequisite ? { after: prerequisite } : {}),
        ready: readiness.readyToStart,
        blockers: readiness.blockers,
        manualPriority: existing?.queue?.manualPriority ?? 0,
        resume: existing?.queue?.resume === true,
        unlockCount: existing?.queue?.unlockCount ?? 0,
      },
    })
    return {
      ...result,
      ...readiness,
      dependencies: rootDependency.dependencies,
      dependencyDetails: rootDependency.details,
      ref,
      standalone: result.record.standalone ?? null,
      reuse: rootPlanItem?.reuse ?? null,
      ...intakeView(result.record, { intakeStore, executionStore }),
    }
  }
  const included = plan.items.filter(item => item.included).map(item => ({
    item,
    ref: {
      host: 'github.com', owner: item.owner, repo: item.repo, number: item.number,
      repoKey: item.repoKey, key: item.key, url: item.url,
    },
    issue: item.role === 'root' ? issue : expansion.issuesByKey.get(item.key),
  }))
  const result = incremental
    ? committedTakeover
    : await (async () => {
      const authorizedPlan = await authorizePlanItems(plan, included, 'explicit-native-user-instruction', 'execute-takeover-plan')
      assertBinding()
      assertRootTakeoverStillAllowed()
      return intakeStore.takeOverPlan({
        space, rootRef: ref, rootIssue: issue, plan: authorizedPlan.plan, included: authorizedPlan.included, sessionId, model,
        startRequested: instruction.startRequested, claimMainSession, startSource, retake,
        worktreeMode: effectiveWorktreeMode,
        workKind: effectiveWorkKind,
        verificationTarget: normalizedTarget,
      })
    })()
  const rootItem = plan.items.find(item => item.role === 'root')
  return {
    ...result,
    checks: rootItem.readiness.checks,
    readyToStart: rootItem.executableScope === 'ready',
    requiresSecondApproval: false,
    externalSkillsRequired: false,
    dispatchState: 'not-dispatched',
    blockers: rootItem.missing,
    dependencies: rootDependency.dependencies,
    dependencyDetails: rootDependency.details,
    ref,
    reuse: rootPlanItem?.reuse ?? null,
    ...intakeView(result.record, { intakeStore, executionStore }),
    recordsView: result.records.map(record => intakeView(record, { intakeStore, executionStore })),
  }
}

export async function resumePendingExpansion({
  intakeStore, listSpaces, rootRecord, readIssue = readGitHubIssue, readSubIssuesPage = null,
  deliveryReuse = null, canExpand = () => true,
  env = process.env, ghPath = 'gh', exec = execFileAsync, now = new Date(), expansionRetries = 0,
  policyStore = null, authorizeModel = null,
}) {
  if (rootRecord?.scope?.state === 'cancelled') return { found: false, skipped: 'scope-cancelled' }
  const saved = rootRecord?.plan?.expansionCheckpoint
  if (!saved || saved.version !== 1 || saved.phase === 'settled') return { found: false }
  const ref = { host: 'github.com', owner: rootRecord.owner, repo: rootRecord.repo, number: rootRecord.number,
    repoKey: rootRecord.repoKey, key: rootRecord.repoKey + '#' + rootRecord.number, url: rootRecord.url }
  if (ref.key !== saved.rootKey) return { found: false }
  const space = (listSpaces() ?? []).find(item => item.id === rootRecord.spaceId)
  if (!space || spaceLifecycleOf(space) !== 'active') return { found: false, skipped: 'space-lifecycle' }
  const rootRepo = repoForKey(space, ref.repoKey)
  if (!rootRepo) return { found: false, skipped: 'repo-unbound' }
  const issue = structuredClone(saved.rootIssue)
  if (!issue) return { found: false, skipped: 'root-snapshot-missing' }
  // #184/#106: background cross-batch resumption re-checks the independent
  // takeover policy for the root before reading/writing, then filters each batch.
  const pendingDefaultReason = 'pending-explicit-takeover'
  const rootTakeoverDecision = await evaluateTakeoverAction(policyStore, authorizeModel, {
    repoKey: ref.repoKey, issueKey: ref.key, spaceId: space.id, defaultRepoAuthorization: pendingDefaultReason,
    evidence: { trigger: 'resume-expansion', rootKey: ref.key, repoKey: ref.repoKey, issueKey: ref.key },
  })
  if (policyStore && rootTakeoverDecision.effect !== 'allow') return { found: false, skipped: 'takeover-policy-denied' }
  const authorizeResumePlan = async (planValue, includedEntries) => {
    return filterTakeoverPlanEntries({
      policyStore, authorizeModel, spaceId: space.id, rootRepoKey: ref.repoKey, rootKey: ref.key,
      defaultRootReason: pendingDefaultReason, defaultChildReason: pendingDefaultReason,
      rootDecision: rootTakeoverDecision, evidenceTrigger: 'resume-expansion-batch', plan: planValue, included: includedEntries,
    })
  }
  const pageReader = readSubIssuesPage ?? (readIssue === readGitHubIssue ? readGitHubSubIssuesPage : null)
  const checkpoint = structuredClone(saved)
  checkpoint.rejectedSplits ??= []
  checkpoint.ownerPromotedParents ??= []
  if (!checkpoint.ownerSplitAuthorization && rootRecord.plan.ownerSplitAuthorization) checkpoint.ownerSplitAuthorization = structuredClone(rootRecord.plan.ownerSplitAuthorization)
  checkpoint.ownerSplitAuthorizations = mergeOwnerSplitGrants(checkpoint.ownerSplitAuthorizations ?? [], collectOwnerSplitGrants(rootRecord))
  checkpoint.ownerSplitReceipts = mergeOwnerSplitReceipts(ownerSplitReceiptsOf(rootRecord), checkpoint.ownerSplitReceipts)
  let expectedCheckpoint = saved
  const guard = () => {
    const live = listSpaces().find(item => item.id === space.id)
    const current = intakeStore.getTakeover(ref)
    return current?.scope?.state !== 'cancelled' && canExpand(space.id) && live && spaceLifecycleOf(live) === 'active'
      && repoForKey(live, ref.repoKey)?.workspaceId === rootRepo.workspaceId
      && sameExpansion(current?.plan?.expansionCheckpoint, expectedCheckpoint)
  }
  if (!guard()) return { found: false, skipped: 'checkpoint-replaced' }
  checkpoint.phase = 'running'
  checkpoint.pending.push(...checkpoint.deferred.map(entry => ({ ...entry, attempts: 0 })))
  checkpoint.deferred = []
  for (const listing of checkpoint.listings) {
    if (listing.done) continue
    delete listing.error
    delete listing.failureKind
    delete listing.blocked
    listing.started = false
  }
  const scope = structuredClone(checkpoint.scope)
  const previousQueue = new Map()
  for (const record of intakeStore.listTakeovers()) {
    for (const item of record.plan?.items ?? []) if (item.queue) previousQueue.set(item.key, item.queue)
  }
  const oldRoot = rootRecord.plan.items.find(item => item.role === 'root')
  const rootDependency = { dependencies: oldRoot.dependencies ?? [], dependenciesMissing: oldRoot.dependenciesMissing ?? [],
    details: oldRoot.dependencyDetails ?? [], unresolved: oldRoot.dependencyUnresolved ?? [], blockers: oldRoot.dependencyBlockers ?? [] }
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString()
  const cache = new Map()
  const sessionId = checkpoint.sessionId ?? rootRecord.takeover?.sessionId ?? rootRecord.mainSessionId
  const model = checkpoint.model ?? rootRecord.takeover?.model ?? null
  const ownedTickets = new Map(intakeStore.listTakeovers().map(record => [record.repoKey + '#' + record.number, record]))
  let lastStep = { paused: false, exhausted: checkpoint.exhausted }
  let committed = null
  for (let round = 0; round < 100000; round++) {
    if (!guard()) return { found: false, skipped: 'checkpoint-replaced' }
    const step = await advanceExpansionBatch(checkpoint, {
      space, rootRef: ref, rootIssue: issue, batchSize: checkpoint.batchSize, pageSize: DEFAULT_EXPANSION_PAGE,
      retries: expansionRetries, readIssue, readSubIssuesPage: pageReader, env, ghPath, exec, cache, nowIso, intakeStore, deliveryReuse, ownedTickets,
    })
    lastStep = step
    const expansion = expansionSnapshot(checkpoint, { rootRef: ref, rootIssue: issue, rootRepo, space })
    const plan = buildPlan({ rootRef: ref, rootIssue: issue, rootRepo, expansion, scope, rootDependency, previousQueue, now: nowIso })
    if (checkpoint.ownerSplitAuthorization) plan.ownerSplitAuthorization = structuredClone(checkpoint.ownerSplitAuthorization)
    plan.items[0].authorization = { source: 'direct-takeover-user-turn', baselineAt: checkpoint.authorizationBaselineAt,
      createdAt: issue.createdAt ?? null, startRequested: checkpoint.startRequested === true }
    plan.expansionAudit = { version: 1, startedAt: checkpoint.startedAt, authorizationBaselineAt: checkpoint.authorizationBaselineAt,
      batchSize: checkpoint.batchSize, batches: checkpoint.batches, discovered: Object.keys(checkpoint.seen).length,
      verified: Object.keys(checkpoint.nodes).length,
      pending: checkpoint.pending.length + checkpoint.deferred.length + (checkpoint.uncertain?.length ?? 0)
        + checkpoint.listings.filter(item => !item.done).length + checkpoint.gaps.length,
      external: checkpoint.external.map(item => ({ key: item.key, createdAt: item.createdAt ?? null,
        relationAddedAt: item.relationAddedAt ?? null, authorizationSource: item.authorizationSource, authorized: false })) }
    checkpoint.phase = step.exhausted || step.paused ? 'paused' : 'running'
    if (!plan.truncated) delete plan.expansionCheckpoint
    else plan.expansionCheckpoint = structuredClone(checkpoint)
    const included = plan.items.filter(item => item.included).map(item => ({
      item, ref: { host: 'github.com', owner: item.owner, repo: item.repo, number: item.number,
        repoKey: item.repoKey, key: item.key, url: item.url },
      issue: item.role === 'root' ? issue : expansion.issuesByKey.get(item.key),
    }))
    if (!guard()) return { found: false, skipped: 'checkpoint-replaced' }
    attachReuse(plan, issue)
    const authorizedBatch = await authorizeResumePlan(plan, included)
    if (!authorizedBatch) break
    if (!guard()) return { found: false, skipped: 'checkpoint-replaced' }
    if (!takeoverDecisionStillAllows(policyStore, rootTakeoverDecision, {
      repoKey: ref.repoKey, issueKey: ref.key, spaceId: space.id, defaultRepoAuthorization: pendingDefaultReason,
    })) break
    committed = intakeStore.takeOverPlan({ space, rootRef: ref, rootIssue: issue, plan: authorizedBatch.plan, included: authorizedBatch.included,
      sessionId, model, startSource: checkpoint.startSource, startRequested: checkpoint.startRequested === true, claimMainSession: false })
    expectedCheckpoint = committed.plan.expansionCheckpoint
    if (step.exhausted || step.paused) break
  }
  return { found: true, plan: committed?.plan ?? rootRecord.plan, paused: lastStep.paused === true,
    exhausted: lastStep.exhausted === true, committed: Boolean(committed), checkpointRunId: checkpoint.runId }
}

export async function executeProgressQuery({
  workingDirectory,
  listSpaces,
  workspaceRegistry,
  intakeStore,
  executionStore = null,
  agent,
  reference,
  readIssue = readGitHubIssue,
  offline = null,
  env = process.env,
  ghPath = 'gh',
  exec = execFileAsync,
}) {
  const ref = parseIssueReference(reference)
  const existing = intakeStore.getTakeover(ref)
  if (!existing) return { found: false, ref }
  if (isSessionArchived(workspaceRegistry, agent?.session?.id)) {
    throw new IssueIntakeError('MAIN_ISSUE_SESSION_ARCHIVED', `会话 ${agent.session.id} 已归档，拒绝查询进度或写入查询记录。`)
  }
  let caller
  if (existing.standalone) {
    // #138: a standalone issue is queryable only from its own business-repo
    // owner / recorded originator workspace or its current execution worktree.
    // The coordination manager/coordinationRepo identity is rejected before any
    // offline reconnect or progress-query ledger write.
    const execution = executionStore?.getByIssue?.(ref.repoKey, ref.number) ?? null
    if (existing.standalone.initiatedBy.kind === 'space-manager') {
      const callers = findCallerRepos({ listSpaces, workspaceRegistry, agent })
      if (callers.some(({ space }) => space.id === existing.spaceId && space.managerSessionId === agent.session.id)) {
        const target = managerTarget(callers, ref, { workspaceRegistry, intakeStore, agent })
        if (target?.space.id !== existing.spaceId) throw new IssueIntakeError('WORKSPACE_MISMATCH', '主管空间与原单不一致。')
        return { found: true, ref, record: existing, issueState: existing.issueState, execution, readOnly: true }
      }
    }
    const actor = assertStandaloneRecoveryCaller({ listSpaces, workspaceRegistry, workingDirectory, agent, existing, execution })
    caller = { space: actor.space, repo: actor.repo }
    await assertStandaloneScene({ space: actor.space, intake: existing, execution, workspaceRegistry, env, exec })
  } else {
    const callerRepos = findCallerRepos({ listSpaces, workspaceRegistry, agent })
    caller = callerRepos.find(entry => entry.space.id === existing.spaceId)
    if (!caller) {
      throw new IssueIntakeError('SPACE_ACCESS_DENIED', `当前会话不属于接管 ${ref.owner}/${ref.repo}#${ref.number} 的来源空间，拒绝跨空间查询或追加流水。`)
    }
    const callerSessionId = agent.session.id
    const allIntakes = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
    const isSpaceManager = caller.space.managerSessionId === callerSessionId
    const isRepoOwner = allSpaceRepos(caller.space).some(repo => repo?.owner?.sessionId === callerSessionId)
    if (!isSpaceManager && !isRepoOwner) {
      const { activeRoots, retiredRoots } = coordinationSessionRolesInSpace(allIntakes, existing.spaceId, callerSessionId)
      const owningRoot = resolveRootForIntake(existing, allIntakes)
      if (owningRoot && isRetiredCoordinationSession(owningRoot, callerSessionId)) {
        throw new IssueIntakeError('MAIN_ISSUE_SESSION_RETIRED', `会话 ${callerSessionId} 已从主单 ${rootKeyOfRecord(owningRoot)} 更换停用，拒绝查询进度或写入查询记录。`)
      }
      if (activeRoots.length > 0) {
        if (!isCoordinationSessionUsable(caller.space, callerSessionId, workspaceRegistry)) {
          throw new IssueIntakeError('WORKSPACE_MISMATCH', `主单会话 ${callerSessionId} 已离开协调工作区或已归档，拒绝查询进度。`)
        }
        if (!owningRoot || activeCoordinationSessionId(owningRoot) !== callerSessionId) {
          throw new IssueIntakeError('MAIN_ISSUE_SCOPE_FORBIDDEN', `主单会话 ${callerSessionId} 无权查询其他主单工单 ${ref.owner}/${ref.repo}#${ref.number}。`)
        }
      } else if (retiredRoots.length > 0) {
        throw new IssueIntakeError('MAIN_ISSUE_SESSION_RETIRED', `会话 ${callerSessionId} 为历史退役主单会话，拒绝退回普通工作区权限查询进度。`)
      }
    }
  }
  // The explicit offline-reconcile command takes the same read-only path for
  // every plan shape: dependency re-check never runs before the saved episode
  // has been reconciled. Standalone offline reconciliation additionally needs
  // the CURRENT open native user turn, never a closed or relayed message.
  const offlineResult = await runOfflineReconcile({ offline, agent, ref, intake: existing, requireOpen: Boolean(existing.standalone) })
  if (offlineResult) return offlineResult
  if (existing.standalone) {
    // A standalone offline command found only in a closed/relayed turn must not
    // fall through into the ordinary progress-query ledger write either.
    const rawTurnText = await readCurrentTurnUserText(agent)
    if (matchOfflineReconcileCommand(rawTurnText, existing.repoKey + '#' + existing.number)) {
      throw new IssueIntakeError('CURRENT_USER_TURN_REQUIRED', '独立单离线核对只接受当前未结束回合的真实用户指令；未重连、未写入进度。')
    }
  }
  // Best-effort live refresh of the issue lifecycle state through the existing read-only
  // entry; a failed read never blocks the read-only query itself.
  const readLiveIssueSnapshot = async () => {
    try {
      return await readIssue({
        exec, repoPath: caller.repo.workspacePath, originUrl: caller.repo.remote?.url ?? null, ref, env, ghPath,
      })
    } catch {
      return null
    }
  }
  const hasDependencies = existing.plan?.items.some(item => item.included
    && ((item.dependencies?.length ?? 0) > 0 || (item.dependenciesMissing?.length ?? 0) > 0))
  if (!hasDependencies) {
    const issueSnapshot = await readLiveIssueSnapshot()
    const result = intakeStore.recordProgressQuery({ ref, sessionId: agent.session.id, issueSnapshot })
    return { ...result, ref, issueState: result.record?.issueState ?? null, ownerSplitTrace: buildOwnerSplitTrace({ record: result.record, intakeStore, executionStore }) }
  }
  // Re-check availability only. The saved scope, inclusion and start intent are never changed.
  const issueSnapshot = await readLiveIssueSnapshot()
  let plan
  let summary
  try {
    ({ plan, summary } = await refreshPlanDependencies({ space: caller.space, plan: existing.plan, readIssue, env, ghPath, exec, abortOnUnavailable: true }))
  } catch (error) {
    // Offline is a wait: keep the saved plan untouched instead of guessing availability.
    if (isGithubUnavailable(error)) {
      return { found: true, record: existing, ref, waitingRemote: true, reason: 'GitHub 暂不可达：保留已保存进度，未更新依赖可用性；等待重连后只读核对。' }
    }
    throw error
  }
  // The lifecycle snapshot rides in the same plan transaction: one progress-query activity,
  // the same monotonic updatedAt guard, never a blind overwrite or a second ledger entry.
  const result = intakeStore.refreshPlan({ ref, sessionId: agent.session.id, plan, summary, issueSnapshot })
  // A late round of an older requirement never clears a dependent; only a fresh one does.
  const reconciled = await replanIteration({ space: caller.space, rootRef: ref, intakeStore, executionStore, sessionId: agent.session.id, review: null, directKeys: [], readIssue, env, ghPath, exec })
  return { ...result, ref, issueState: result.record?.issueState ?? null, recheck: summary, replan: reconciled.changed ? { direct: reconciled.direct, dependents: reconciled.dependents, supersededDeliveries: reconciled.supersededDeliveries } : null, ownerSplitTrace: buildOwnerSplitTrace({ record: result.record, intakeStore, executionStore }) }
}

/**
 * Adjust the in-flight scope of one taken-over iteration (append, modify, cancel)
 * strictly from the current user turn's explicit command. Model arguments, issue
 * bodies, discussion and conditional wording never authorize a change.
 */
export async function executeScopeAdjustment({
  listSpaces,
  workspaceRegistry,
  intakeStore,
  executionStore = null,
  agent,
  reference,
  readIssue = readGitHubIssue,
  env = process.env,
  ghPath = 'gh',
  exec = execFileAsync,
}) {
  const ref = parseIssueReference(reference)
  const userText = await readCurrentTurnUserText(agent)
  const instruction = analyzeScopeAdjustment(userText, ref)
  if (instruction.kind !== 'adjustment') {
    throw new IssueIntakeError('EXPLICIT_ADJUSTMENT_REQUIRED', clarifyAdjustment(instruction, ref))
  }
  const callerRepos = findCallerRepos({ listSpaces, workspaceRegistry, agent })
  if (callerRepos.length === 0) {
    throw new IssueIntakeError('WORKSPACE_MISMATCH', '当前会话不是任何已绑定空间的已登记原生工作区成员。')
  }
  const rootRecord = intakeStore.getTakeover(ref)
  if (!rootRecord) {
    throw new IssueIntakeError('ITERATION_NOT_FOUND', `工单 ${ref.owner}/${ref.repo}#${ref.number} 尚未被 Hive 接管，无法调整在途范围。`)
  }
  if (!rootRecord.plan) {
    throw new IssueIntakeError('ITERATION_PLAN_MISSING', `工单 ${ref.owner}/${ref.repo}#${ref.number} 不是带执行计划的迭代主单，无法调整在途范围。`)
  }
  const caller = callerRepos.find(entry => entry.space.id === rootRecord.spaceId)
  if (!caller) {
    throw new IssueIntakeError('SPACE_ACCESS_DENIED', `当前会话不属于迭代 ${ref.key} 的来源空间，拒绝跨空间调整。`)
  }
  const { space } = caller
  const sessionId = agent.session.id
  if (isSessionArchived(workspaceRegistry, sessionId)) {
    throw new IssueIntakeError('MAIN_ISSUE_SESSION_ARCHIVED', `会话 ${sessionId} 已归档，拒绝调整在途范围。`)
  }
  const isBoundCoordSession = activeCoordinationSessionId(rootRecord) === sessionId
  if (isBoundCoordSession) {
    assertMainIssueSessionAuthorized({ space, rootIntake: rootRecord, targetIntake: rootRecord, agent, workspaceRegistry, intakeStore })
  } else if (isRetiredCoordinationSession(rootRecord, sessionId) && space.managerSessionId !== sessionId) {
    throw new IssueIntakeError('MAIN_ISSUE_SESSION_RETIRED', `会话 ${sessionId} 已从主单 ${ref.key} 更换停用，拒绝调整在途范围。`)
  }
  const claimMainSession = !isBoundCoordSession && mainSessionClaim(space, caller.repo)
  if (claimMainSession) assertSpaceMainSession(intakeStore, space, sessionId)
  if (!claimMainSession && !isBoundCoordSession && !rootRecord.mainSessionId) {
    throw new IssueIntakeError('MAIN_SESSION_REQUIRED', '请在该迭代的总管主会话中调整在途范围。')
  }
  const model = agent.model?.current?.() ?? null
  const changes = []
  const scopeCache = new Map()
  for (const operation of instruction.operations) {
    if (operation.action === 'append') {
      for (const target of operation.refs) {
        const { repo, issue } = await readTargetIssue({ ref: target, space, readIssue, env, ghPath, exec })
        const existingItem = planItemForKey(rootRecord.plan, target.key)
        const item = await planItemFromIssue({ targetRef: target, issue, repo, space, readIssue, env, ghPath, exec, cache: scopeCache })
        item.iterationKey = ref.key
        item.parentKey = existingItem?.parentKey ?? ref.key
        changes.push({ action: 'append', ref: target, issue, repo, owner: ownerIdentity(repo), item })
      }
    } else if (operation.action === 'cancel') {
      for (const target of operation.refs) {
        const item = planItemForKey(rootRecord.plan, target.key)
        if (!item || !item.included) throw new IssueIntakeError('TARGET_NOT_IN_SCOPE', `${target.key} 不在当前迭代的执行清单中，无法取消。`)
        changes.push({ action: 'cancel', ref: target, owner: item.ownerIdentity ?? null })
      }
    } else {
      for (const pair of operation.pairs) {
        const fromItem = planItemForKey(rootRecord.plan, pair.from.key)
        if (!fromItem || !fromItem.included) throw new IssueIntakeError('TARGET_NOT_IN_SCOPE', `${pair.from.key} 不在当前迭代的执行清单中，无法修改。`)
        const toItem = planItemForKey(rootRecord.plan, pair.to.key)
        if (toItem?.included) throw new IssueIntakeError('TARGET_ALREADY_IN_SCOPE', `${pair.to.key} 已在当前迭代中，无需替换。`)
        const { repo, issue } = await readTargetIssue({ ref: pair.to, space, readIssue, env, ghPath, exec })
        const item = await planItemFromIssue({ targetRef: pair.to, issue, repo, space, readIssue, env, ghPath, exec, cache: scopeCache })
        item.iterationKey = ref.key
        item.parentKey = fromItem.role === 'root' ? null : (fromItem.parentKey ?? ref.key)
        changes.push({ action: 'modify', from: pair.from, to: pair.to, issue, repo, owner: ownerIdentity(repo), item })
      }
    }
  }
  const result = intakeStore.adjustScope({ space, rootRef: ref, changes, sessionId, model, claimMainSession })
  // An adjustment that changed nothing (repeated append, rejected replacement) must not replan.
  const changed = result.adjustments.some(adjustment => adjustment.changed === true)
  // Appending/replacing scope is not a requirement change: the new item keeps its
  // first revision and nothing is invalidated. Only these keys and their dependents
  // are re-evaluated, so unrelated items keep their queue order and receipts.
  const refreshKeys = changed ? result.adjustments.flatMap(adjustment => adjustment.changed !== true ? []
    : adjustment.action === 'modify' ? [adjustment.from, adjustment.to] : adjustment.targets.map(target => target.key)) : []
  const replan = changed && refreshKeys.length > 0 ? await replanIteration({
    space, rootRef: ref, intakeStore, executionStore, sessionId, claimMainSession,
    directKeys: [], refreshKeys, reason: '迭代范围已调整', readIssue, env, ghPath, exec,
  }) : null
  return { ...result, ref, space: { id: space.id, name: space.name }, replan: replan?.changed ? { direct: replan.direct, dependents: replan.dependents, supersededDeliveries: replan.supersededDeliveries } : null }
}

function clarifyAdjustment(instruction, ref) {
  const format = `「${ref.owner}/${ref.repo}#${ref.number} 追加 #N」/「… 取消 #N」/「… 修改 #N 为 #M」`
  if (instruction.kind === 'discussion') return `当前消息是在讨论是否调整在途范围；如需正式调整请发送明确指令 ${format}。`
  if (instruction.kind === 'scope-error') return `调整指令无法完整解析：${instruction.scopeError}。请使用 ${format}。`
  if (instruction.reason) return `当前消息未形成明确、直接的范围调整指令（${instruction.reason}）；请使用 ${format}。`
  return `当前消息未形成明确、直接的范围调整指令；请使用 ${format}。`
}

function recordRef(record) {
  return {
    host: record.host,
    owner: record.owner,
    repo: record.repo,
    number: record.number,
    repoKey: record.repoKey,
    key: `${record.repoKey}#${record.number}`,
    url: record.url,
  }
}

function planRecords(record, intakeStore) {
  const all = intakeStore.listTakeovers()
  const byKey = new Map(all.map(item => [item.repoKey + '#' + item.number, item]))
  const out = new Map([[record.repoKey + '#' + record.number, record]])
  for (const item of record.plan?.items ?? []) {
    if (!item.included || !item.key || item.role === 'root') continue
    const found = byKey.get(item.key)
    if (found) out.set(item.key, found)
  }
  return [...out.values()]
}

function observedOf(current, close) {
  return {
    title: current.title ?? null,
    body: current.body ?? current.bodyExcerpt ?? '',
    state: current.state ?? null,
    labels: current.labels ?? [],
    parent: current.parent?.key ?? null,
    relations: [
      ...(current.subIssues ?? []).map(item => item.key ?? 'unresolved#' + (item.number ?? '?')),
      ...(current.related?.explicit ?? []).map(item => item.key ?? 'unresolved#' + (item.number ?? '?')),
    ].sort(),
    dependencies: [
      ...(current.blockedBy ?? []).map(item => item.key ?? 'unresolved#' + (item.number ?? '?')),
    ].sort(),
    dependenciesTruncated: Boolean(current.blockedByTruncated) || (current.blockedByTotal ?? 0) > (current.blockedBy ?? []).length,
    close: close ? { actor: close.actor, eventId: close.eventId, eventAt: close.eventAt, closedAt: close.closedAt, source: close.source } : null,
  }
}

/**
 * Re-read already-taken-over issues and classify external changes. Ordinary clarifications are
 * referenced; substantive changes wait for confirmation; unverified closes pause only the affected
 * issue. Never writes to GitHub and never adds newly discovered sub-issues to the execution plan.
 */
export async function executeExternalChangeCheck({
  listSpaces,
  workspaceRegistry,
  intakeStore,
  executionStore = null,
  agent,
  reference,
  readIssue = readGitHubIssue,
  readCloseEvents = readIssueCloseEvents,
  integrationSettleStore = null,
  integrationMergeStore = null,
  mainSettleStore = null,
  env = process.env,
  ghPath = 'gh',
  exec = execFileAsync,
}) {
  const ref = parseIssueReference(reference)
  const existing = intakeStore.getTakeover(ref)
  if (!existing) return { found: false, ref }
  const callerRepos = findCallerRepos({ listSpaces, workspaceRegistry, agent })
  if (!callerRepos.some(entry => entry.space.id === existing.spaceId)) {
    throw new IssueIntakeError('SPACE_ACCESS_DENIED', `当前会话不属于接管 ${ref.owner}/${ref.repo}#${ref.number} 的来源空间，拒绝跨空间核对。`)
  }
  const space = listSpaces().find(item => item.id === existing.spaceId)
  if (!space) throw new IssueIntakeError('SPACE_NOT_FOUND', '接管记录所属空间已不存在，无法核对。')
  const repos = allSpaceRepos(space)
  const targets = []
  for (const record of planRecords(existing, intakeStore)) {
    const targetRef = recordRef(record)
    const repo = repos.find(item => repositoryKey(item) === record.repoKey)
    if (!repo) {
      targets.push({
        key: targetRef.key, title: record.title, state: null, baseline: 'missing', decision: 'wait-for-confirmation',
        items: [{ kind: 'unverifiable', severity: 'confirm', summary: `目标仓 ${record.repoKey} 未绑定到当前空间，无法只读核对` }],
        close: null, hiveCloseAcknowledged: false,
        observed: { error: 'repo-not-bound' },
      })
      continue
    }
    let current
    try {
      current = await readIssue({
        exec, repoPath: repo.workspacePath, originUrl: repo.remote?.url ?? null,
        ref: targetRef, env, ghPath,
      })
    } catch (error) {
      targets.push({
        key: targetRef.key, title: record.title, state: null, baseline: 'missing', decision: 'wait-for-confirmation',
        items: [{ kind: 'unverifiable', severity: 'confirm', summary: `只读读取工单失败：${error?.message ?? error}` }],
        close: null, hiveCloseAcknowledged: false,
        observed: { error: 'read-failed' },
      })
      continue
    }
    const baselineState = record.baseline?.state ?? record.issueState ?? 'OPEN'
    let events = null
    let eventsError = null
    if (current.state === 'CLOSED' && baselineState !== 'CLOSED') {
      try {
        events = await readCloseEvents({ exec, repoPath: repo.workspacePath, originUrl: repo.remote?.url ?? null, ref: targetRef, env, ghPath })
      } catch (error) {
        eventsError = error?.message ?? String(error)
      }
    }
    const accountLogin = repo.account?.status === 'verified' ? repo.account.login : null
    const target = classifyTarget({ record, current, events, eventsError, accountLogin, closeReceipt: deriveLedgerCloseReceipt({ record, integrationSettleStore, integrationMergeStore, mainSettleStore }), intakeRecords: intakeStore.listTakeovers() })
    target.observed = observedOf(current, target.close)
    targets.push(target)
  }
  const provisional = buildReview({ requestedKey: ref.key, targets })
  if (existing.externalReview?.fingerprint === provisional.fingerprint) {
    return { found: true, unchanged: true, ref, record: existing, review: existing.externalReview }
  }
  const review = { ...provisional, summary: summaryOf(provisional) }
  const holds = targets
    .filter(target => target.decision !== 'continue')
    .map(target => ({
      key: target.key,
      code: target.decision === 'pause-verify' ? 'close-or-source-verify' : 'external-change-confirm',
      reason: target.items.filter(item => item.severity !== 'info').map(item => item.summary).slice(0, 3).join('；') || '外部变更待确认',
    }))
  const result = intakeStore.recordExternalReview({ ref, sessionId: agent.session.id, review, holds })
  // Replan only the targets whose requirement really changed; typo/supplement stays reusable.
  const replanned = await replanIteration({
    space, rootRef: ref, intakeStore, executionStore, sessionId: agent.session.id, review,
    readIssue, env, ghPath, exec,
  })
  return {
    ...result, ref, review, unchanged: false,
    replan: replanned.changed ? { direct: replanned.direct, dependents: replanned.dependents, supersededDeliveries: replanned.supersededDeliveries } : null,
  }
}

/**
 * Narrow full-match for the explicit offline-reconcile command. Anything else
 * (including the takeover verb) keeps the ordinary progress behavior, so the
 * reconnect wording never doubles as a takeover/re-dispatch authorization.
 */
export function matchOfflineReconcileCommand(text, issueKey) {
  const match = /^(?:请[ \t]*)?核对[ \t]*(\S+?)[ \t]*的?[ \t]*离线(?:现场|记录|登记|工作|状态|情况)[。！!]?$/u.exec(String(text ?? '').trim())
  if (!match) return false
  try { return parseIssueReference(match[1]).key === issueKey } catch { return false }
}

/** Truthful plan-level notice: truncation can come from limits, pending reads or unreadable branches. */
export function incompleteExpansionNotice(plan) {
  if (plan?.truncated !== true) return null
  return '注意：展开不完整，未展开、待续取或不可读的分支见上方缺口说明；缺口未确认前不据此宣布整体完成。'
}

/** 显式离线核对（当前回合明确指令）：只读核对需求、绑定、提交与回执，不自动推进。 */
async function runOfflineReconcile({ offline, agent, ref, intake, requireOpen = false }) {
  if (typeof offline?.reconnect !== 'function') return null
  const text = await readCurrentTurnUserText(agent, { requireOpen })
  if (!matchOfflineReconcileCommand(text, intake.repoKey + '#' + intake.number)) return null
  const report = await offline.reconnect(intake.repoKey, intake.number)
  if (!report || report.state === 'none') return null
  const outcome = report.outcome ?? reconcileOutcome(report)
  return { found: true, record: intake, ref, offlineReconcile: outcome, report: { state: report.state, notes: report.notes ?? [] } }
}

function clarifyIntent(instruction, ref) {
  if (instruction.kind === 'discussion') return '当前在讨论工单，未接管。'
  if (instruction.kind === 'scope-error') return '限定短语无法完整解析：' + instruction.scopeError
  if (instruction.kind === 'ambiguous') return '当前涉及多张工单，未能确定要处理哪一张。'
  return `未能确定是否要处理 ${ref.owner}/${ref.repo}#${ref.number}，未接管。`
}

function ownerRootStartRequested(rootRecord) {
  if (!rootRecord) return false
  if (rootRecord.kindConversion?.originalStartRequested === true) return true
  const rootItem = rootRecord.plan?.items?.find(item => item.role === 'root')
  if (rootItem?.authorization?.startRequested === true) return true
  if (rootRecord.plan?.expansionCheckpoint?.startRequested === true) return true
  if (rootRecord.startIntent?.requested === true) return true
  return false
}

function findOwnerCaller({ listSpaces, workspaceRegistry, agent, ref }) {
  assertMainSessionHeader(agent)
  const sessionId = agent.session.id
  const rawCwd = callerDirectory(agent.session)
  const cwd = typeof rawCwd === 'string' && rawCwd.trim() ? canonicalOrResolved(rawCwd) : null
  for (const space of listSpaces() ?? []) {
    for (const repo of allSpaceRepos(space)) {
      if (repo?.owner?.sessionId !== sessionId) continue
      if (!repoMatchesReference(repo, ref)) continue
      if (spaceLifecycleOf(space) !== 'active') {
        throw new IssueIntakeError('SPACE_SPLIT_LIFECYCLE_INACTIVE', `空间「${space.name}」当前状态为 ${spaceLifecycleOf(space)}，仅 active 空间允许按授权拆分。`)
      }
      if (!cwd) throw new IssueIntakeError('WORKSPACE_MISMATCH', '负责人会话缺少有效的 cwd，无法确认位于绑定仓库工作区。')
      const workspace = workspaceRegistry?.get?.(repo.workspaceId)
      const directory = workspaceDirectory(workspaceRegistry, workspace)
      const repoPath = canonicalOrResolved(repo.workspacePath)
      if (!workspace || !directory || canonicalOrResolved(directory) !== repoPath) {
        throw new IssueIntakeError('WORKSPACE_MISMATCH', `无法核实仓库 ${repo.displayName ?? repo.repoName ?? ref.repo} 的绑定工作区主目录。`)
      }
      if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(sessionId)) {
        throw new IssueIntakeError('WORKSPACE_MISMATCH', '当前负责人会话未登记在该仓库绑定工作区的原生会话成员中。')
      }
      if (cwd !== repoPath) throw new IssueIntakeError('WORKSPACE_MISMATCH', '负责人会话的当前工作目录不在绑定仓库工作区。')
      return { space, repo }
    }
  }
  return null
}

/**
 * Repo-owner authorized split/adjustment of subordinate tasks (#160).
 * The caller must be the bound repo-owner native session. Authority is checked from
 * a persisted direct-user grant or the CURRENT real user turn; tool arguments and
 * model statements never authorize. Every constraint is verified before any GitHub
 * write, existing ownership is never overwritten, and new children inherit only the
 * original in-scope start permission. GitHub writes are injected for isolated tests.
 */
export async function executeOwnerSplit({
  listSpaces, workspaceRegistry = null, intakeStore, executionStore = null, agent, reference, children = [],
  readIssue = readGitHubIssue, createSubIssue = createGitHubSubIssue, canAct = () => true,
  env = process.env, ghPath = 'gh', exec = execFileAsync, now = new Date(),
}) {
  const ref = parseIssueReference(reference)
  const userText = await readCurrentTurnUserText(agent)
  const sessionId = agent.session.id
  const caller = findOwnerCaller({ listSpaces, workspaceRegistry, agent, ref })
  if (!caller) throw new IssueIntakeError('OWNER_SESSION_REQUIRED', `只有已登记为 ${ref.owner}/${ref.repo} 仓库负责人的原生会话才能按授权拆分该仓工单。`)
  const { space, repo } = caller
  const directRecord = intakeStore.getTakeover(ref)
  let rootRecord = null
  let parentKey = ref.key
  if (directRecord?.plan) rootRecord = directRecord
  else {
    rootRecord = intakeStore.listTakeovers().find(record => record.plan?.items?.some(item => item.key === ref.key && item.included && item.cancelled !== true))
    if (!rootRecord && directRecord) rootRecord = directRecord
  }
  if (!rootRecord) throw new IssueIntakeError('ITERATION_NOT_FOUND', `${ref.key} 尚未被 Hive 接管，无法按授权拆分。`)
  if (rootRecord.spaceId !== space.id) throw new IssueIntakeError('SPACE_ACCESS_DENIED', `当前负责人不属于迭代 ${ref.key} 的来源空间，拒绝跨空间拆分。`)
  const rootRef = { host: rootRecord.host, owner: rootRecord.owner, repo: rootRecord.repo, number: rootRecord.number, repoKey: rootRecord.repoKey, key: rootRecord.repoKey + '#' + rootRecord.number, url: rootRecord.url }
  const leafCancelled = rootRecord.cancelled === true || rootRecord.scope?.state === 'cancelled'
  const parentItem = rootRecord.plan
    ? rootRecord.plan.items.find(item => item.key === parentKey && item.included && item.cancelled !== true)
    : { key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number, title: rootRecord.title, role: rootRecord.role ?? 'root', summary: rootRecord.role === 'summary' || rootRecord.kindConversion?.state === 'summary', included: !leafCancelled, cancelled: leafCancelled }
  if (!parentItem) throw new IssueIntakeError('OWNER_SPLIT_PARENT_NOT_IN_SCOPE', `${parentKey} 不在迭代 ${rootRef.key} 的当前执行范围内，不能拆分。`)
  const specs = Array.isArray(children) ? children : []
  if (specs.length === 0) throw new IssueIntakeError('OWNER_SPLIT_CHILDREN_REQUIRED', '至少需要一项正式子单：既有工单 reference，或新增工单的 title 与 body。')
  if (specs.length > 50) throw new IssueIntakeError('OWNER_SPLIT_TOO_MANY_CHILDREN', '一次最多拆分 50 项正式子单。')
  const parentIssue = await readIssue({ exec, repoPath: repo.workspacePath, originUrl: repo.remote?.url ?? null, ref, env, ghPath })
  if (!parentIssue || parentIssue.state === 'CLOSED') throw new IssueIntakeError('OWNER_SPLIT_PARENT_CLOSED', `${ref.key} 已关闭或不可读，不能拆分。`)
  const githubLogin = repo.account?.login ?? null
  const ownerId = repo.owner?.id ?? null
  let storedGrant = null
  let rejectReason = null
  for (const priorGrant of collectOwnerSplitGrants(rootRecord)) {
    if (priorGrant?.repoKey !== ref.repoKey) continue
    if (priorGrant.grantedForKey !== parentKey && priorGrant.grantedForKey !== rootRef.key) continue
    const priorCheck = validateOwnerSplitGrant(priorGrant, { rootKey: rootRef.key, parentKey, repoKey: ref.repoKey, ownerId, ownerSessionId: sessionId, githubLogin })
    if (priorCheck.valid) { storedGrant = structuredClone(priorGrant); break }
    if (!rejectReason) rejectReason = priorCheck.reason
  }
  if (!storedGrant) {
    const parsed = parseOwnerSplitGrant(userText, {
      targetKey: ref.key, rootKey: rootRef.key, parentKey, repoKey: ref.repoKey,
      ownerId, ownerSessionId: sessionId, githubLogin, sessionId, now: now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
      context: 'owner-tool-user-turn',
    })
    if (!parsed.grant) throw new IssueIntakeError('OWNER_SPLIT_AUTHORIZATION_REQUIRED', `缺少真实用户直接授予的负责人拆分权限或直接拆分指令${rejectReason ? '（' + rejectReason + '）' : ''}：${parsed.reason ?? '当前回合没有明确授权'}。模型自述、工具参数和普通 GitHub 内容不能代替授权。`)
    storedGrant = { ...parsed.grant, rootKey: rootRef.key, parentRequirementDigest: ownerSplitRequirementDigest(parentIssue), parentTitle: parentIssue.title }
  }
  const checkSplit = () => {
    const live = findOwnerCaller({ listSpaces, workspaceRegistry, agent, ref })
    if (!live || live.space.id !== space.id || live.repo.workspaceId !== repo.workspaceId || live.repo.owner.id !== ownerId) {
      throw new IssueIntakeError('OWNER_SESSION_REQUIRED', '仓库负责人或绑定已变更，请由现任负责人重新核实。')
    }
    const latest = intakeStore.getTakeover(rootRef)
    if (!canAct(space.id) || !latest || latest.spaceId !== space.id || JSON.stringify(latest.plan) !== JSON.stringify(rootRecord.plan)) {
      throw new IssueIntakeError('OWNER_SPLIT_CONTEXT_CHANGED', '空间或计划已变化，请重新核实拆分范围。')
    }
    if (!parentItem.summary && executionStore?.getByIssue?.(ref.repoKey, ref.number)) {
      throw new IssueIntakeError('OWNER_SPLIT_PARENT_STARTED_VERIFY_FIRST', '原单已开始执行，需要先核实已有成果。')
    }
    const valid = evaluateOwnerSplitPreconditions({ parentIssue, parentItem, grant: storedGrant, rootKey: rootRef.key, parentKey, repoKey: ref.repoKey,
      ownerId, ownerSessionId: sessionId, githubLogin: live.repo.account?.login ?? null, repoProhibitions: collectRepoProhibitions(live.space, live.repo) })
    if (!valid.allowed) throw new IssueIntakeError(valid.code, valid.reason)
  }
  checkSplit()
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString()
  const seen = new Set()
  const planned = []
  for (const spec of specs) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new IssueIntakeError('OWNER_SPLIT_CHILD_INVALID', '每项拆分必须是既有工单的 reference，或新增工单的 title 与 body。')
    if (spec.reference !== undefined) {
      if (spec.title !== undefined || spec.body !== undefined) throw new IssueIntakeError('OWNER_SPLIT_CHILD_INVALID', 'reference 与新增 title/body 不能同时提供。')
      const childRef = parseIssueReference(spec.reference)
      if (childRef.key === ref.key) throw new IssueIntakeError('OWNER_SPLIT_SELF_FORBIDDEN', '不能把父单本身作为自己的子单。')
      if (childRef.repoKey !== ref.repoKey) throw new IssueIntakeError('OWNER_SPLIT_CROSS_REPO_FORBIDDEN', '只能拆分原仓内的下属任务，不得改变跨仓契约或挂入其他仓库工单。')
      if (seen.has(childRef.key)) throw new IssueIntakeError('OWNER_SPLIT_DUPLICATE_CHILD', `同一子单在本次拆分重复出现：${childRef.key}`)
      seen.add(childRef.key)
      const existingItem = rootRecord.plan?.items?.find(item => item.key === childRef.key)
      if (existingItem?.included && existingItem.cancelled !== true) {
        if (existingItem.ownerSplit === true && existingItem.parentKey === parentKey) planned.push({ kind: 'unchanged', ref: childRef, title: existingItem.title })
        else throw new IssueIntakeError('TICKET_OWNERSHIP_CONFLICT', `${childRef.key} 已在当前迭代范围内且不是本次负责人拆分子单，不能重复归属或覆盖既有安排。`)
        continue
      }
      if (existingItem?.cancelled === true) throw new IssueIntakeError('OWNER_SPLIT_CHILD_CANCELLED', `${childRef.key} 已被明确取消，不能借拆分重新纳入。`)
      const existingRecord = intakeStore.getTakeover(childRef)
      if (existingRecord) throw new IssueIntakeError('TICKET_OWNERSHIP_CONFLICT', `${childRef.key} 已有接管/归属记录；保留既有归属，不并入本次拆分。`)
      const { issue: childIssue } = await readTargetIssue({ ref: childRef, space, readIssue, env, ghPath, exec })
      const own = evaluateOwnerSplitChild({ parentIssue, child: childIssue, grant: storedGrant, repoKey: childRef.repoKey })
      if (!own.allowed) throw new IssueIntakeError(own.code, own.reason)
      planned.push({ kind: 'existing', ref: childRef, issue: childIssue, created: false })
    } else {
      if (typeof spec.title !== 'string' || !spec.title.trim()) throw new IssueIntakeError('OWNER_SPLIT_CHILD_TITLE_REQUIRED', '新增正式子单需要非空标题。')
      if (spec.body !== undefined && typeof spec.body !== 'string') throw new IssueIntakeError('OWNER_SPLIT_CHILD_INVALID', '新增正式子单的 body 必须是文本。')
      const own = evaluateOwnerSplitChild({ parentIssue, child: { title: spec.title, body: spec.body ?? '' }, grant: storedGrant, repoKey: ref.repoKey })
      if (!own.allowed) throw new IssueIntakeError(own.code, own.reason)
      planned.push({ kind: 'create', spec, title: spec.title.trim(), body: spec.body ?? '' })
    }
  }
  const inheritedStart = ownerRootStartRequested(rootRecord)
  const authorization = {
    source: 'owner-authorized-split', authorized: true, inheritedStart,
    baselineAt: storedGrant.grantedAt, createdAt: null, relationAddedAt: nowIso,
    addedBy: storedGrant.githubLogin ?? null,
    grantedBy: { source: storedGrant.source, sessionId: storedGrant.sessionId, grantedAt: storedGrant.grantedAt, grantId: storedGrant.id, ownerId: storedGrant.ownerId, ownerSessionId: storedGrant.ownerSessionId },
    scope: { rootKey: rootRef.key, parentKey, repoKey: ref.repoKey },
    parentRequirementDigest: storedGrant.parentRequirementDigest,
    ownerSplit: true,
  }
  const entries = []
  const unchanged = []
  const added = []
  const applyCreated = () => {
    if (entries.length === 0) return null
    checkSplit()
    const result = intakeStore.applyOwnerSplit({ space, rootRef, parentKey, grant: storedGrant, entries, sessionId, model: agent.model?.current?.() ?? null, now: nowIso })
    for (const entry of result.added) added.push(entry)
    for (const entry of result.unchanged) unchanged.push(entry)
    return result
  }
  let lastResult = null
  try {
    for (const plan of planned) {
      if (plan.kind === 'unchanged') { unchanged.push({ key: plan.ref.key, title: plan.title ?? null, alreadyInScope: true }); continue }
      let childRef, childIssue, created = plan.kind === 'create'
      if (created) {
        checkSplit()
        const outcome = await createSubIssue({
          parentRef: ref, parentIssue, title: plan.title, body: plan.body, spec: plan.spec,
          repo, space, exec, env, ghPath,
        })
        const rawRef = outcome?.ref ?? outcome
        try { childRef = typeof rawRef === 'string' ? parseIssueReference(rawRef) : parseIssueReference(rawRef?.url ?? rawRef?.key ?? rawRef) } catch { throw new IssueIntakeError('OWNER_SPLIT_CHILD_INVALID', '新增子单返回的目标工单引用无效。') }
        if (childRef.repoKey !== ref.repoKey || childRef.number === ref.number) {
          const error = new IssueIntakeError('OWNER_SPLIT_CROSS_REPO_FORBIDDEN', '新增子单不属于原仓或指向父单本身，拒绝纳入范围。')
          error.createdIssue = outcome?.url ?? childRef.url ?? null
          throw error
        }
        if (intakeStore.getTakeover(childRef)) { const error = new IssueIntakeError('TICKET_OWNERSHIP_CONFLICT', `${childRef.key} 已有接管/归属记录，保留既有归属。`); error.createdIssue = childRef.url; throw error }
        childIssue = outcome?.issue ?? await readIssue({ exec, repoPath: repo.workspacePath, originUrl: repo.remote?.url ?? null, ref: childRef, env, ghPath })
        if (!childIssue || childIssue.state === 'CLOSED') { const error = new IssueIntakeError('OWNER_SPLIT_CHILD_UNREADABLE', `${childRef.key} 已创建但读取不到 OPEN 工单，未纳入范围。`); error.createdIssue = childRef.url; throw error }
        const own = evaluateOwnerSplitChild({ parentIssue, child: childIssue, grant: storedGrant, repoKey: childRef.repoKey })
        if (!own.allowed) { const error = new IssueIntakeError(own.code, own.reason); error.createdIssue = childRef.url; throw error }
      } else { childRef = plan.ref; childIssue = plan.issue }
      const item = await planItemFromIssue({ targetRef: childRef, issue: childIssue, repo, space, readIssue, env, ghPath, exec, cache: new Map() })
      Object.assign(item, {
        parentKey, iterationKey: rootRef.key, relation: 'owner-split', ownerSplit: true,
        inheritedStart,
        authorization: { ...authorization, createdAt: childIssue.createdAt ?? null },
        relationAddedAt: nowIso, addedBy: storedGrant.githubLogin ?? null,
      })
      entries.push({ ref: childRef, issue: childIssue, item, inheritedStart, created })
    }
    lastResult = applyCreated()
  } catch (error) {
    if (entries.length > 0) {
      try { applyCreated(); error.createdIssuesRetained = entries.map(entry => entry.ref.key) } catch { /* the original failure stays authoritative */ }
    }
    throw error
  }
  if (!lastResult) lastResult = { root: intakeStore.getTakeover(rootRef), added: [], unchanged }
  return {
    found: true, ref, rootRef, parentKey, added: lastResult.added ?? added, unchanged, grant: storedGrant,
    root: lastResult.root, plan: lastResult.root?.plan ?? null,
    ownerSplitTrace: buildOwnerSplitTrace({ record: intakeStore.getTakeover(ref) ?? lastResult.root, intakeStore, executionStore }),
  }
}

/**
 * Convert an execution ticket to a summary ticket or back (#213).
 * Authority comes only from the CURRENT real user turn in the bound owner or space-main
 * native session inside an active space; summary tickets never hold execution seats.
 */
function findConvertCaller({ listSpaces, workspaceRegistry, intakeStore, agent, ref, requireOwner = false }) {
  assertMainSessionHeader(agent)
  const sessionId = agent.session.id
  const record = intakeStore.getTakeover(ref)
  const spaces = listSpaces() ?? []
  let matchedRepoSpace = null
  for (const space of spaces) {
    for (const repo of allSpaceRepos(space)) {
      if (!repoMatchesReference(repo, ref)) continue
      if (record && space.id !== record.spaceId) continue
      matchedRepoSpace = { space, repo }
      break
    }
    if (matchedRepoSpace) break
  }
  if (!matchedRepoSpace) throw new IssueIntakeError('ITERATION_NOT_FOUND', ref.key + ' 不在已绑定空间的接管记录中，不能转换。')
  const { space, repo } = matchedRepoSpace
  if (spaceLifecycleOf(space) !== 'active') {
    throw new IssueIntakeError('SPACE_CONVERT_LIFECYCLE_INACTIVE', '空间「' + space.name + '」当前状态为 ' + spaceLifecycleOf(space) + '，仅 active 空间允许转换工单类型。')
  }
  const isOwner = repo.owner?.sessionId === sessionId
  const mainDeclarations = new Set()
  if (space.managerSessionId) mainDeclarations.add(space.managerSessionId)
  for (const item of intakeStore.listTakeovers()) {
    if (item.spaceId === space.id && item.mainSessionId) mainDeclarations.add(item.mainSessionId)
  }
  const isMain = mainDeclarations.has(sessionId)
  if (!isOwner && !isMain) throw new IssueIntakeError('OWNER_CONVERT_CALLER_FORBIDDEN', '只有绑定仓库负责人会话或空间总管主会话可以执行工单类型转换。')
  if (requireOwner && !isOwner) throw new IssueIntakeError('OWNER_CONVERT_CALLER_FORBIDDEN', '核实全部移交并转纯汇总只能由绑定仓库负责人会话执行。')
  if (isMain && mainDeclarations.size > 1) {
    throw new IssueIntakeError('OWNER_CONVERT_MAIN_SESSION_CONFLICT', '空间总管主会话存在多个冲突声明（' + [...mainDeclarations].join('、') + '），拒绝转换。')
  }
  const scopeWorkspaceRepo = isMain ? (space.multiRepoMode ? space.coordinationRepo : space.repo) ?? repo : repo
  const rawCwd = callerDirectory(agent.session)
  const cwd = typeof rawCwd === 'string' && rawCwd.trim() ? canonicalOrResolved(rawCwd) : null
  const repoPath = canonicalOrResolved(scopeWorkspaceRepo.workspacePath)
  if (!cwd || cwd !== repoPath) throw new IssueIntakeError('WORKSPACE_MISMATCH', '当前会话工作目录不在' + (isMain ? '空间协调/主绑定' : '目标仓库绑定') + '工作区内，拒绝跨目录转换。')
  const workspace = workspaceRegistry?.get?.(scopeWorkspaceRepo.workspaceId)
  const directory = workspaceDirectory(workspaceRegistry, workspace)
  if (!workspace || !directory || canonicalOrResolved(directory) !== repoPath) {
    throw new IssueIntakeError('WORKSPACE_MISMATCH', '无法核实' + (isMain ? '空间协调/主绑定' : '目标仓库绑定') + '工作区主目录。')
  }
  if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(sessionId)) {
    throw new IssueIntakeError('WORKSPACE_MISMATCH', '当前会话未登记在该仓库绑定工作区的原生会话成员中。')
  }
  return { space, repo, sessionId, record }
}

async function loadCompleteSubIssues({ parentIssue, ref, readSubIssuesPage, exec, repoPath, originUrl, env, ghPath }) {
  if (parentIssue?.subIssuesTruncated !== true) return parentIssue
  const byKey = new Map()
  for (const sub of Array.isArray(parentIssue.subIssues) ? parentIssue.subIssues : []) {
    if (sub?.key && sub.repoKey === ref.repoKey) byKey.set(sub.key, sub)
  }
  let after = parentIssue.subIssuesPageInfo?.endCursor ?? null
  if (parentIssue.subIssuesPageInfo?.hasNextPage !== true || !after) {
    throw new OwnerConvertError('OWNER_CONVERT_GITHUB_UNVERIFIED', 'GitHub 子单列表被截断且缺少续页游标，无法核实全部移交。')
  }
  for (let pageIndex = 0; pageIndex < 100 && after; pageIndex += 1) {
    let page
    try {
      page = await readSubIssuesPage({ exec, repoPath, originUrl, ref, env, ghPath, after, first: 50 })
    } catch (error) {
      throw new OwnerConvertError('OWNER_CONVERT_GITHUB_UNVERIFIED', '读取 GitHub 子单分页失败（' + String(error?.message ?? error) + '），无法核实全部移交。')
    }
    for (const sub of Array.isArray(page?.items) ? page.items : []) {
      if (sub?.key && sub.repoKey === ref.repoKey) byKey.set(sub.key, sub)
    }
    const hasNext = page?.pageInfo?.hasNextPage === true
    const nextCursor = typeof page?.pageInfo?.endCursor === 'string' && page.pageInfo.endCursor ? page.pageInfo.endCursor : null
    if (!hasNext) return { ...parentIssue, subIssues: [...byKey.values()], subIssuesTruncated: false, subIssuesTotal: byKey.size }
    if (!nextCursor || nextCursor === after) {
      throw new OwnerConvertError('OWNER_CONVERT_GITHUB_UNVERIFIED', 'GitHub 子单分页游标未推进，无法核实全部移交。')
    }
    after = nextCursor
  }
  throw new OwnerConvertError('OWNER_CONVERT_GITHUB_UNVERIFIED', 'GitHub 子单分页超过安全上限，无法核实全部移交。')
}

async function executeOwnerHandoverSummary({
  listSpaces, workspaceRegistry = null, intakeStore, executionStore = null, worktreeStore = null,
  workStore = null, participationStore = null, exclusiveResourceStore = null,
  agent, ref, targetKind: requestedTargetKind = null, handover = null, worktreePath = null,
  readIssue = readGitHubIssue, readPlan = readIssuePlan, readSubIssuesPage = readGitHubSubIssuesPage,
  expectedLogin = null, sessionController = null,
  env = process.env, ghPath = 'gh', exec = execFileAsync, now = new Date(), signal = undefined, canAct = null,
}) {
  if (typeof canAct === 'function' && !canAct()) {
    throw new OwnerConvertError('OWNER_CONVERT_LIFECYCLE_INACTIVE', 'Hive 已停用或处于停用待核对状态，拒绝执行移交转汇总（零写入）。')
  }
  if (requestedTargetKind !== null && requestedTargetKind !== undefined && requestedTargetKind !== 'summary') {
    throw new IssueIntakeError('OWNER_CONVERT_DIRECTION_MISMATCH', '全部移交核实模式只支持转为 summary。')
  }
  const { space, repo, sessionId } = findConvertCaller({ listSpaces, workspaceRegistry, intakeStore, agent, ref, requireOwner: true })
  const record = intakeStore.getTakeover(ref)
  if (!record) throw new IssueIntakeError('ITERATION_NOT_FOUND', ref.key + ' 尚未被 Hive 接管，不能转换。')
  if (record.spaceId !== space.id) throw new IssueIntakeError('SPACE_ACCESS_DENIED', '工单所属空间与当前会话空间不一致。')
  if (record.scope?.state === 'cancelled' || record.cancelled === true) throw new IssueIntakeError('OWNER_CONVERT_SCOPE_CANCELLED', ref.key + ' 已取消，不能转换工单类型。')
  if (record.issueState === 'CLOSED') throw new IssueIntakeError('OWNER_CONVERT_ISSUE_CLOSED', ref.key + ' 已关闭，不能转换工单类型。')
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString()
  const execution = executionStore?.getByIssue?.(ref.repoKey, ref.number) ?? null
  const wtRecord = worktreeStore?.getByIssue?.(ref.repoKey, ref.number) ?? null
  const releaseSeatAndBlockWakeups = ({ targetExec, recipients, preservedWorktreePath }) => {
    if (!targetExec || !executionStore) return false
    let seatReleased = false
    const latest = targetExec.seats?.at(-1) ?? null
    if (latest?.status === 'held') {
      executionStore.releaseSeat(targetExec.id, {
        reason: 'converted-to-summary:complete-handover',
        evidence: { convertedAt: nowIso, bySessionId: sessionId, recipients, preservedWorktreePath, preservedSessionId: targetExec.sessionId ?? null },
      })
      seatReleased = true
    }
    executionStore.update(targetExec.id, next => {
      next.autoResendBlocked = true
      next.autoResendBlockedAt = nowIso
      next.autoResendBlockReason = 'converted-to-summary'
      next.convertedToSummary = { at: nowIso, bySessionId: sessionId, reason: 'complete-handover', recipients }
      if (next.safeWait?.active || (next.safeWait?.kind === 'plan' && !next.safeWait.consumedAt)) {
        next.safeWait = { ...next.safeWait, active: false, resolvedAt: next.safeWait.resolvedAt ?? nowIso, consumedAt: next.safeWait.consumedAt ?? nowIso, resolvedReason: 'converted-to-summary' }
      }
      if (next.handoffRecall && ['requested', 'delivered'].includes(next.handoffRecall.status)) {
        next.handoffRecall = { ...next.handoffRecall, status: 'resolved', resolvedAt: nowIso, resolvedReason: 'converted-to-summary' }
      }
    })
    return seatReleased
  }
  if (isSummaryIntake(record) && record.kindConversion?.reason === 'complete-handover') {
    const savedRecipients = (record.kindConversion?.evidence?.handoverVerification?.recipients ?? []).map(r => r.key)
    const preservedWorktreePath = record.kindConversion?.worktreeBaseline?.worktreePath ?? execution?.worktreePath ?? wtRecord?.path ?? null
    const seatReleased = releaseSeatAndBlockWakeups({ targetExec: execution, recipients: savedRecipients, preservedWorktreePath })
    return {
      reference: ref.key, mode: 'handover-summary', targetKind: 'summary', summaryOnly: true,
      changed: false, idempotent: true, seatReleased, issueClosed: false, autoClosed: false,
      started: Boolean(execution || wtRecord || record.kindConversion?.worktreeBaseline),
      preserved: {
        sessionId: execution?.sessionId ?? null,
        sessionsCount: execution?.sessions?.length ?? 0,
        deliveriesCount: execution?.deliveries?.length ?? 0,
        worktreePath: preservedWorktreePath,
        worktreeId: wtRecord?.id ?? execution?.worktreeId ?? null,
      },
      handover: record.kindConversion?.evidence?.handoverVerification ?? null,
      worktree: record.kindConversion?.worktreeBaseline ?? null,
      record: intakeStore.getTakeover(ref),
    }
  }
  const repoPath = repo.workspacePath
  const originUrl = repo.remote?.url ?? null
  let parentIssue
  try {
    parentIssue = await readIssue({ exec, repoPath, originUrl, ref, env, ghPath })
  } catch (error) {
    throw new OwnerConvertError('OWNER_CONVERT_GITHUB_UNVERIFIED', '读取原单 GitHub 状态失败（' + String(error?.message ?? error) + '），无法核实全部移交。')
  }
  if (!parentIssue || typeof parentIssue !== 'object' || !parentIssue.state) {
    throw new OwnerConvertError('OWNER_CONVERT_GITHUB_UNVERIFIED', '原单 GitHub 信息无效，无法核实全部移交。')
  }
  if (parentIssue.state === 'CLOSED') throw new IssueIntakeError('OWNER_CONVERT_ISSUE_CLOSED', ref.key + ' 在 GitHub 已关闭，不能转为汇总单。')
  if (parentIssue.bodyTruncated === true) throw new OwnerConvertError('OWNER_CONVERT_GITHUB_UNVERIFIED', ref.key + ' 正文被截断，无法逐项核实必要验收。')
  parentIssue = await loadCompleteSubIssues({ parentIssue, ref, readSubIssuesPage, exec, repoPath, originUrl, env, ghPath })
  let planResult
  try {
    planResult = await readPlan({ exec, env, ghPath, repoPath, originUrl, expectedLogin: expectedLogin ?? repo.account?.login ?? null, reference: ref.key })
  } catch (error) {
    throw new OwnerConvertError('OWNER_CONVERT_PLAN_UNVERIFIED', '读取原单执行计划评论失败（' + String(error?.message ?? error) + '），无法逐项核实全部移交。')
  }
  const candidateKeys = new Map()
  if (planResult?.plan) {
    for (const [key, info] of collectPlanHandoverState(planResult.plan, ref).splitLinks.entries()) candidateKeys.set(key, info.ref)
  }
  const allRecords = intakeStore.listTakeovers()
  const rootRecord = record.plan ? record : (allRecords.find(r => r.spaceId === space.id && r.plan?.items?.some(i => i?.key === ref.key)) ?? null)
  for (const sub of Array.isArray(parentIssue.subIssues) ? parentIssue.subIssues : []) {
    if (sub?.key && sub.repoKey === ref.repoKey && !candidateKeys.has(sub.key)) {
      try { candidateKeys.set(sub.key, parseIssueReference(sub.key)) } catch { /* handled by verifier */ }
    }
  }
  for (const source of [rootRecord, record]) {
    for (const entry of Array.isArray(source?.plan?.ownerSplits) ? source.plan.ownerSplits : []) {
      if (entry?.parentKey === ref.key && entry?.key && !candidateKeys.has(entry.key)) {
        try {
          const splitRef = parseIssueReference(entry.key)
          if (splitRef.repoKey === ref.repoKey) candidateKeys.set(entry.key, splitRef)
        } catch { /* handled by verifier */ }
      }
    }
  }
  const childIssuesByKey = new Map()
  for (const [childKey, childRef] of candidateKeys.entries()) {
    try {
      const childIssue = await readIssue({ exec, repoPath, originUrl, ref: childRef, env, ghPath })
      if (childIssue && typeof childIssue === 'object' && childIssue.state) {
        const resolvedKey = childIssue.key ?? (childRef.repoKey + '#' + childRef.number)
        childIssuesByKey.set(childKey, { ...childIssue, key: resolvedKey, repoKey: childIssue.repoKey ?? childRef.repoKey, number: childIssue.number ?? childRef.number })
      }
    } catch (error) {
      throw new OwnerConvertError('OWNER_CONVERT_GITHUB_UNVERIFIED', '读取接收子单 ' + childKey + ' 失败（' + String(error?.message ?? error) + '），无法核实全部移交。')
    }
  }
  const workSnapshot = workStore && typeof workStore.list === 'function' ? JSON.stringify(workStore.list({ issueKey: ref.key }) ?? []) : null
  const participationSnapshot = participationStore && typeof participationStore.getIssue === 'function' ? (participationStore.getIssue(ref.key) ?? null) : null
  const participationDigest = participationStore && typeof participationStore.getIssue === 'function' ? JSON.stringify(participationSnapshot) : null
  const readExclusiveDigest = () => {
    if (!exclusiveResourceStore || typeof exclusiveResourceStore.listActive !== 'function') return null
    try {
      const list = exclusiveResourceStore.listActive()
      if (!Array.isArray(list)) return 'unreadable'
      return JSON.stringify(list.filter(entry => entry?.issueKey === ref.key && (!entry.spaceId || entry.spaceId === space.id)))
    } catch {
      return 'unreadable'
    }
  }
  const exclusiveResourceDigest = readExclusiveDigest()
  const verdict = evaluateCompleteHandover({
    ref, record, rootRecord, parentIssue, parentPlan: planResult?.plan ?? null,
    planStatus: planResult?.status ?? 'none', childIssuesByKey, intakeRecords: allRecords, handover,
    workStore, spaceId: space.id, participation: participationSnapshot, exclusiveResourceStore,
  })
  if (!verdict.complete) {
    throw new OwnerConvertError(verdict.code, verdict.reason, {
      partial: verdict.partial, missing: verdict.missing ?? [],
      remainingSteps: verdict.remainingSteps ?? [], unverifiedAcceptance: verdict.unverifiedAcceptance ?? [],
      pending: verdict.pending ?? [],
    })
  }
  const candidatePath = worktreePath ?? execution?.worktreePath ?? wtRecord?.path ?? record.worktreePath ?? null
  let worktree = null
  if (candidatePath) {
    worktree = await inspectWorktreeEvidence({ worktreePath: candidatePath, baseCommit: wtRecord?.baseCommit ?? execution?.baseCommit ?? null, baseRef: wtRecord?.baseRef ?? null, exec: (file, args, opts) => exec(file, args, opts) })
  }
  if (execution) {
    let nativeState = null
    if (typeof sessionController?.state === 'function' && execution.sessionId) {
      try {
        nativeState = await sessionController.state({ sessionId: execution.sessionId }, signal)
      } catch (error) {
        const message = String(error?.message ?? error)
        if (!/not found|no such session|不存在|未找到/i.test(message)) nativeState = { error: message }
      }
    }
    const q = evaluateExecutionQuiescence({ execution, nativeState, allowHeldSeat: true })
    if (!q.settled) throw new OwnerConvertError(q.code, q.reason)
  }
  const forwardOverlap = findWorktreeOverlaps({ intakeRecords: intakeStore.listTakeovers(), executionStore, targetKey: ref.key, worktreePath: worktree?.worktreePath ?? null })
  if (forwardOverlap.overlappingOwners.length > 0) {
    throw new OwnerConvertError('OWNER_CONVERT_EXECUTION_OVERLAP', '其他活跃执行单仍占用本单工作树：' + forwardOverlap.overlappingOwners.join('、') + '，拒绝转为汇总单以免父子或同级重叠。')
  }
  if (typeof canAct === 'function' && !canAct()) throw new OwnerConvertError('OWNER_CONVERT_LIFECYCLE_INACTIVE', '当前暂停或停用，保留工单原类型。')
  const freshCaller = findConvertCaller({ listSpaces, workspaceRegistry, intakeStore, agent, ref, requireOwner: true })
  const freshRecord = intakeStore.getTakeover(ref)
  const freshAllRecords = intakeStore.listTakeovers()
  const freshRootRecord = freshRecord?.plan ? freshRecord : (freshAllRecords.find(r => r.spaceId === space.id && r.plan?.items?.some(i => i?.key === ref.key)) ?? null)
  const freshExec = executionStore?.getByIssue?.(ref.repoKey, ref.number) ?? null
  const freshUnresolved = findUnresolvedPendingSplits({ ref, record: freshRecord, rootRecord: freshRootRecord })
  if (freshUnresolved.length > 0) {
    const labels = freshUnresolved.map(u => u.kind === 'split-replace' ? (u.oldKey + ':' + u.stage) : (u.stepId + ':' + u.stage))
    throw new OwnerConvertError('OWNER_CONVERT_SPLIT_PENDING', '核实期间出现尚未核实结果的拆分或替换请求（' + labels.join('、') + '），保留原工单类型。', { partial: true, missing: freshUnresolved.map(u => u.kind === 'split-replace' ? u.oldKey : u.stepId), remainingSteps: freshUnresolved })
  }
  const freshWorkSnapshot = workStore && typeof workStore.list === 'function' ? JSON.stringify(workStore.list({ issueKey: ref.key }) ?? []) : null
  const freshParticipationDigest = participationStore && typeof participationStore.getIssue === 'function' ? JSON.stringify(participationStore.getIssue(ref.key) ?? null) : null
  const freshExclusiveResourceDigest = readExclusiveDigest()
  if (freshCaller.space.id !== space.id || freshCaller.repo.workspaceId !== repo.workspaceId || !freshRecord
    || freshRecord.id !== record.id || freshRecord.issueState !== record.issueState || freshRecord.role !== record.role
    || JSON.stringify(freshRecord.scope) !== JSON.stringify(record.scope) || JSON.stringify(freshRecord.plan) !== JSON.stringify(record.plan)
    || JSON.stringify(freshRootRecord?.plan) !== JSON.stringify(rootRecord?.plan)
    || JSON.stringify(freshExec) !== JSON.stringify(execution)
    || freshWorkSnapshot !== workSnapshot || freshParticipationDigest !== participationDigest
    || freshExclusiveResourceDigest !== exclusiveResourceDigest) {
    throw new OwnerConvertError('OWNER_CONVERT_CONTEXT_CHANGED', '核实期间工单、工作记录、参与台账或执行状态发生变化，保留原工单类型。')
  }
  const started = Boolean(worktree || execution)
  const verifiedSummary = { ...verdict.summary, verifiedAt: nowIso, verifiedBy: sessionId }
  const applied = intakeStore.applyOwnerConvert({
    space, ref, targetKind: 'summary', sessionId, now: nowIso,
    evidence: { started, reason: 'complete-handover', worktreeBaseline: worktree, verifiedBy: sessionId, handoverVerification: verifiedSummary },
  })
  const seatReleased = releaseSeatAndBlockWakeups({
    targetExec: freshExec,
    recipients: verdict.recipients.map(r => r.key),
    preservedWorktreePath: worktree?.worktreePath ?? freshExec?.worktreePath ?? wtRecord?.path ?? null,
  })
  return {
    reference: ref.key, mode: 'handover-summary', targetKind: 'summary', summaryOnly: true,
    changed: applied.changed, idempotent: false, started, seatReleased,
    preserved: {
      sessionId: freshExec?.sessionId ?? null,
      sessionsCount: freshExec?.sessions?.length ?? 0,
      deliveriesCount: freshExec?.deliveries?.length ?? 0,
      worktreePath: worktree?.worktreePath ?? freshExec?.worktreePath ?? wtRecord?.path ?? null,
      worktreeId: wtRecord?.id ?? freshExec?.worktreeId ?? null,
    },
    handover: verifiedSummary,
    issueClosed: false,
    autoClosed: false,
    record: intakeStore.getTakeover(ref),
    worktree,
  }
}

export async function executeOwnerConvert({
  listSpaces, workspaceRegistry = null, intakeStore, executionStore = null, worktreeStore = null,
  workStore = null, participationStore = null, exclusiveResourceStore = null,
  agent, reference, targetKind: requestedTargetKind = null, mode = null, handover = null, worktreePath = null,
  readIssue = readGitHubIssue, readPlan = readIssuePlan, readSubIssuesPage = readGitHubSubIssuesPage,
  expectedLogin = null, sessionController = null,
  env = process.env, ghPath = 'gh', exec = execFileAsync, now = new Date(), signal = undefined, canAct = null,
}) {
  if (mode !== null && mode !== undefined && mode !== 'user-command' && mode !== 'handover-summary') {
    throw new IssueIntakeError('OWNER_CONVERT_MODE_INVALID', 'mode 只能是 user-command 或 handover-summary。')
  }
  const ref = parseIssueReference(reference)
  if (mode === 'handover-summary') {
    return executeOwnerHandoverSummary({
      listSpaces, workspaceRegistry, intakeStore, executionStore, worktreeStore,
      workStore, participationStore, exclusiveResourceStore,
      agent, ref, targetKind: requestedTargetKind, handover, worktreePath,
      readIssue, readPlan, readSubIssuesPage, expectedLogin, sessionController,
      env, ghPath, exec, now, signal, canAct,
    })
  }
  if (typeof canAct === 'function' && !canAct()) {
    throw new OwnerConvertError('OWNER_CONVERT_LIFECYCLE_INACTIVE', 'Hive 已停用或处于停用待核对状态，拒绝执行工单类型转换（零写入）。')
  }
  const userText = await readCurrentTurnUserText(agent)
  const command = parseOwnerConvertCommand(userText, ref)
  if (command.kind !== 'convert') {
    throw new IssueIntakeError('OWNER_CONVERT_EXPLICIT_COMMAND_REQUIRED', '当前真实用户回合没有针对 ' + ref.key + ' 的明确转换指令：' + (command.reason ?? '缺少明确转换方向。'))
  }
  if (requestedTargetKind !== null && requestedTargetKind !== undefined) {
    if (requestedTargetKind !== 'summary' && requestedTargetKind !== 'execution') {
      throw new IssueIntakeError('OWNER_CONVERT_KIND_INVALID', 'targetKind 只能是 summary 或 execution。')
    }
    if (requestedTargetKind !== command.targetKind) {
      throw new IssueIntakeError('OWNER_CONVERT_DIRECTION_MISMATCH', '参数 targetKind=' + requestedTargetKind + ' 与当前真实用户指令方向（' + command.targetKind + '）不一致。')
    }
  }
  const targetKind = command.targetKind
  const { space, repo, sessionId } = findConvertCaller({ listSpaces, workspaceRegistry, intakeStore, agent, ref })
  const record = intakeStore.getTakeover(ref)
  if (!record) throw new IssueIntakeError('ITERATION_NOT_FOUND', ref.key + ' 尚未被 Hive 接管，不能转换。')
  if (record.spaceId !== space.id) throw new IssueIntakeError('SPACE_ACCESS_DENIED', '工单所属空间与当前会话空间不一致。')
  if (record.scope?.state === 'cancelled' || record.cancelled === true) throw new IssueIntakeError('OWNER_CONVERT_SCOPE_CANCELLED', ref.key + ' 已取消，不能转换工单类型。')
  if (record.issueState === 'CLOSED') throw new IssueIntakeError('OWNER_CONVERT_ISSUE_CLOSED', ref.key + ' 已关闭，不能转换工单类型。')
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString()
  const execution = executionStore?.getByIssue?.(ref.repoKey, ref.number) ?? null
  const wtRecord = worktreeStore?.getByIssue?.(ref.repoKey, ref.number) ?? null
  let childrenForSeatCheck = null
  const assertConversionCurrent = () => {
    if (canAct && !canAct()) throw new OwnerConvertError('OWNER_CONVERT_LIFECYCLE_INACTIVE', '当前暂停或停用，保留工单原类型。')
    const caller = findConvertCaller({ listSpaces, workspaceRegistry, intakeStore, agent, ref })
    const current = intakeStore.getTakeover(ref)
    if (caller.space.id !== space.id || caller.repo.workspaceId !== repo.workspaceId || !current
      || current.id !== record.id || current.issueState !== record.issueState || current.role !== record.role
      || JSON.stringify(current.scope) !== JSON.stringify(record.scope) || JSON.stringify(current.plan) !== JSON.stringify(record.plan)) {
      throw new OwnerConvertError('OWNER_CONVERT_CONTEXT_CHANGED', '核实期间范围发生变化，保留原工单类型。')
    }
    const fresh = executionStore?.getByIssue?.(ref.repoKey, ref.number) ?? null
    const result = evaluateExecutionQuiescence({ execution: fresh })
    if (!result.settled || JSON.stringify(fresh) !== JSON.stringify(execution)) throw new OwnerConvertError('OWNER_CONVERT_EXECUTION_NOT_SETTLED', result.reason ?? '执行记录已变化，需重新核实。')
    if (childrenForSeatCheck) {
      const allRecords = intakeStore.listTakeovers()
      for (const childKey of childrenForSeatCheck.cancelledChildKeys ?? []) {
        const cr = allRecords.find(item => `${item.repoKey}#${item.number}` === childKey)
        if (!cr) continue
        const childExec = executionStore?.getByIssue?.(cr.repoKey, cr.number) ?? null
        const cq = evaluateExecutionQuiescence({ execution: childExec, nativeState: null })
        if (!cq.settled) throw new OwnerConvertError('OWNER_CONVERT_CHILDREN_NOT_SETTLED', '已取消子单 ' + childKey + ' 的执行尚未停稳（' + (cq.reason ?? '存在未释放席位或未确认投递') + '），拒绝转回执行单以免父子重叠。')
      }
    }
  }
  const checkNativeQuiescence = async () => {
    let nativeState = null
    if (typeof sessionController?.state === 'function') {
      try {
        nativeState = await sessionController.state({ sessionId: execution?.sessionId ?? null }, signal)
      } catch (error) {
        const message = String(error?.message ?? error)
        if (!/not found|no such session|不存在|未找到/i.test(message)) nativeState = { error: message }
      }
    }
    const q = evaluateExecutionQuiescence({ execution, nativeState })
    if (!q.settled) throw new OwnerConvertError(q.code, q.reason)
  }

  if (targetKind === 'summary') {
    const candidatePath = worktreePath ?? execution?.worktreePath ?? wtRecord?.path ?? record.worktreePath ?? null
    let worktree = null
    if (candidatePath || execution) {
      worktree = await inspectWorktreeEvidence({ worktreePath: candidatePath, baseCommit: wtRecord?.baseCommit ?? execution?.baseCommit ?? null, baseRef: wtRecord?.baseRef ?? null, exec: (file, args, opts) => exec(file, args, opts) })
    }
    const started = Boolean(worktree || execution)
    if (started) await checkNativeQuiescence()
    const forwardOverlap = findWorktreeOverlaps({ intakeRecords: intakeStore.listTakeovers(), executionStore, targetKey: ref.key, worktreePath: worktree?.worktreePath ?? null })
    if (forwardOverlap.overlappingOwners.length > 0) {
      throw new OwnerConvertError('OWNER_CONVERT_EXECUTION_OVERLAP', '其他活跃执行单仍占用本单工作树：' + forwardOverlap.overlappingOwners.join('、') + '，拒绝转为汇总单以免父子或同级重叠。')
    }
    assertConversionCurrent()
    const applied = intakeStore.applyOwnerConvert({
      space, ref, targetKind: 'summary', sessionId, now: nowIso,
      evidence: { started, worktreeBaseline: worktree, verifiedBy: sessionId },
    })
    return { reference: ref.key, targetKind, started, record: intakeStore.getTakeover(ref), worktree, changed: applied.changed }
  }

  const targetPlanItem = (record.plan?.items ?? []).find(item => item?.key === ref.key) ?? null
  const isSummaryTicket = record.role === 'summary' || record.kindConversion?.state === 'summary' || targetPlanItem?.summary === true
  if (!isSummaryTicket) throw new IssueIntakeError('OWNER_CONVERT_DIRECTION_MISMATCH', ref.key + ' 当前不是汇总单，不能转回执行单。')
  // Original executor must also be stopped before re-arming this ticket.
  if (execution) await checkNativeQuiescence()
  let githubSubIssues = []
  let subIssuesTruncated = false
  let subIssuesTotal = null
  try {
    const gh = await readIssue({ exec, repoPath: repo.workspacePath, originUrl: repo.remote?.url ?? null, ref, env, ghPath })
    if (gh?.state === 'CLOSED') throw new IssueIntakeError('OWNER_CONVERT_ISSUE_CLOSED', ref.key + ' 在 GitHub 已关闭，不能转回执行单。')
    if (Array.isArray(gh?.subIssues)) githubSubIssues = gh.subIssues
    subIssuesTruncated = gh?.subIssuesTruncated === true
    subIssuesTotal = Number.isSafeInteger(gh?.subIssuesTotal) ? gh.subIssuesTotal : null
  } catch (error) {
    if (error instanceof IssueIntakeError && error.code === 'OWNER_CONVERT_ISSUE_CLOSED') throw error
    throw new OwnerConvertError('OWNER_CONVERT_GITHUB_UNVERIFIED', '读取 GitHub 主单/子单状态失败（' + String(error?.message ?? error) + '），无法确认所有子单已取消，拒绝转回执行单。')
  }
  if (subIssuesTruncated || (subIssuesTotal !== null && subIssuesTotal > githubSubIssues.length)) {
    throw new OwnerConvertError('OWNER_CONVERT_GITHUB_UNVERIFIED', 'GitHub 子单列表未完整读取（截断或返回 ' + githubSubIssues.length + '/' + (subIssuesTotal ?? '?') + '），无法确认所有子单已取消，拒绝转回执行单。')
  }
  const children = collectSummaryChildren({ intakeRecords: intakeStore.listTakeovers(), targetKey: ref.key, githubSubIssues })
  if (children.activeChildKeys.length > 0 || children.cancelledChildKeys.length === 0) {
    throw new OwnerConvertError('OWNER_CONVERT_CHILDREN_NOT_CANCELLED', '汇总单 ' + ref.key + ' 的子单尚未全部取消，不能转回执行单。未取消：' + (children.activeChildKeys.join('、') || '（未找到已取消的子单记录）'))
  }
  const worktreeBaseline = record.kindConversion?.worktreeBaseline ?? null
  const candidatePath = worktreePath ?? worktreeBaseline?.worktreePath ?? execution?.worktreePath ?? wtRecord?.path ?? null
  let currentGit = null
  if (candidatePath) {
    currentGit = await inspectWorktreeEvidence({ worktreePath: candidatePath, baseCommit: worktreeBaseline?.baseCommit ?? wtRecord?.baseCommit ?? execution?.baseCommit ?? null, baseRef: worktreeBaseline?.baseRef ?? wtRecord?.baseRef ?? null, exec: (file, args, opts) => exec(file, args, opts) })
  } else if (worktreeBaseline) {
    throw new OwnerConvertError('OWNER_CONVERT_WORKTREE_UNVERIFIED', '汇总单 ' + ref.key + ' 转换前的原工作树路径缺失，无法确认保留现场，拒绝重派。')
  }
  const overlap = findWorktreeOverlaps({ intakeRecords: intakeStore.listTakeovers(), executionStore, targetKey: ref.key, worktreePath: currentGit?.worktreePath ?? worktreeBaseline?.worktreePath ?? null })
  if (overlap.overlappingOwners.length > 0) {
    throw new OwnerConvertError('OWNER_CONVERT_EXECUTION_OVERLAP', '存在其他仍占座或已请求开工的执行记录共享该工作树：' + overlap.overlappingOwners.join('、') + '。')
  }
  const remaining = planRemainingWork({ record, worktreeBaseline, currentGit, children })
  childrenForSeatCheck = children
  const preReadyKeys = new Set(collectReadyQueue(intakeStore.listTakeovers()).map(entry => entry.key))
  for (const cancelledKey of children.cancelledChildKeys) {
    if (preReadyKeys.has(cancelledKey)) {
      throw new OwnerConvertError('OWNER_CONVERT_EXECUTION_OVERLAP', '已取消子单 ' + cancelledKey + ' 仍在就绪队列中，拒绝转换。')
    }
  }
  if (typeof sessionController?.state === 'function') {
    const allRecords = intakeStore.listTakeovers()
    for (const childKey of children.cancelledChildKeys) {
      const cr = allRecords.find(item => `${item.repoKey}#${item.number}` === childKey)
      if (!cr) continue
      const childExec = executionStore?.getByIssue?.(cr.repoKey, cr.number) ?? null
      // Only real execution sessions count: intake/takeover metadata sessions are never a running child executor.
      const lineageSessionIds = Array.isArray(childExec?.sessions)
        ? childExec.sessions.map(entry => typeof entry === 'string' ? entry : entry?.sessionId).filter(id => typeof id === 'string' && id.length > 0)
        : []
      const candidateSessionIds = [...new Set([childExec?.sessionId, ...lineageSessionIds].filter(id => typeof id === 'string' && id.length > 0))]
      for (const childSessionId of candidateSessionIds) {
        let childNativeState = null
        try {
          childNativeState = await sessionController.state({ sessionId: childSessionId }, signal)
        } catch (error) {
          const message = String(error?.message ?? error)
          if (!/not found|no such session|不存在|未找到/i.test(message)) childNativeState = { error: message }
        }
        const childQ = evaluateExecutionQuiescence({ execution: { sessionId: childSessionId }, nativeState: childNativeState })
        if (!childQ.settled) throw new OwnerConvertError('OWNER_CONVERT_CHILDREN_NOT_SETTLED', '已取消子单 ' + childKey + ' 的原生会话尚未停稳（' + (childQ.reason ?? '') + '），拒绝转回执行单。')
      }
    }
  }
  assertConversionCurrent()
  intakeStore.applyOwnerConvert({ space, ref, targetKind: 'execution', sessionId, remaining, now: nowIso })
  const readyKeys = new Set(collectReadyQueue(intakeStore.listTakeovers()).map(entry => entry.key))
  const inReadyQueue = readyKeys.has(ref.key)
  const updatedRecord = intakeStore.getTakeover(ref)
  return {
    reference: ref.key, targetKind, started: true, record: updatedRecord, worktree: currentGit,
    remaining,
    uniqueExecutionOwnership: { unique: true, effectiveOwners: [ref.key], overlappingOwners: overlap.overlappingOwners },
    redispatch: { inReadyQueue, instruction: remaining.instruction },
  }
}
