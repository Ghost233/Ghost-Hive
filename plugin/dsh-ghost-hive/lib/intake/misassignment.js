import { execFile as nodeExecFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { parseIssueReference, IssueIntakeError, readCurrentTurnUserText, readGitHubIssue, createGitHubIssue, closeGitHubIssue } from '../github-issue.js'
import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { spaceLifecycleOf } from '../store.js'
import { assertSpaceManagerSession, assertMainSessionHeader, findCallerRepos, refreshPlanDependencies } from '../intake.js'
import { resolveActionPolicy, matchStartAllowlist } from '../authorization/start-policy.js'

const execFileAsync = promisify(nodeExecFile)
const HOLD_PREFIX = '[错派退回 '
const isPlain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const fail = (code, message) => { throw new IssueIntakeError(code, message) }
const escapeRe = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function parseFlexibleReference(value) {
  if (value && typeof value === 'object' && value.number) {
    const repoKey = value.repoKey ?? (typeof value.key === 'string' ? value.key.split('#')[0] : null)
    const short = (value.owner && value.repo) ? value.owner + '/' + value.repo : String(repoKey ?? '').replace(/^github\.com\//i, '')
    if (short && Number.isSafeInteger(value.number)) return parseIssueReference(short + '#' + value.number)
  }
  const raw = typeof value === 'string' ? value.trim() : ''
  if (/^github\.com\/[^/\s#]+\/[^/\s#]+#\d+$/i.test(raw)) return parseIssueReference(raw.slice('github.com/'.length))
  return parseIssueReference(raw)
}

function findRepoByKey(space, repoKey) {
  if (!repoKey || typeof repoKey !== 'string') return null
  const lower = repoKey.toLowerCase()
  return allSpaceRepos(space).find(repo => {
    const full = repositoryKey(repo).toLowerCase()
    const short = (repo.remote?.owner && repo.remote?.repo) ? (repo.remote.owner + '/' + repo.remote.repo).toLowerCase() : ''
    return full === lower || (short && short === lower)
  }) ?? null
}

function canonicalRepoKey(space, selector) {
  if (typeof selector !== 'string' || selector.trim() === '') return null
  const matched = findRepoByKey(space, selector.trim())
  return matched ? repositoryKey(matched) : selector.trim()
}

function sameRepoPlaceholder(itemKey, targetFullKey) {
  return String(itemKey).replace(/#\d+$/, '') === targetFullKey
}

function holdBlockerPrefix(requestId) { return HOLD_PREFIX + requestId + ']' }

function itemByKey(plan, key) {
  return (plan?.items ?? []).find(item => item.key === key && item.included !== false && item.cancelled !== true) ?? null
}

function isActiveExecution(record) {
  if (!record) return false
  if (['active', 'running', 'dispatched', 'in-progress', 'executing', 'submitted'].includes(String(record.status))) return true
  return Array.isArray(record.deliveries) && record.deliveries.some(entry => entry?.status === 'accepted' && !entry?.finishedAt)
}

function syncItemQueue(item, nowIso) {
  if (!item) return
  const blockers = [...new Set([...(item.baseBlockers ?? []), ...(item.dependencyBlockers ?? [])])]
  item.readiness = { ...(item.readiness ?? {}), blockers, readyToStart: blockers.length === 0 }
  item.missing = [...blockers]
  item.executableScope = item.summary === true || item.role === 'summary' ? 'summary' : (item.included === false ? 'not-selected' : (blockers.length === 0 ? 'ready' : 'takeover-blocked'))
  const ready = item.executableScope === 'ready'
  item.queue = { ...(item.queue ?? {}), ready, readyAt: ready ? (item.queue?.readyAt ?? nowIso) : null }
}

function applyHoldToItem(item, record, reason, nowIso) {
  if (!item) return
  const prefix = holdBlockerPrefix(record.requestId)
  const base = (item.baseBlockers ?? []).filter(blocker => !String(blocker).startsWith(prefix))
  item.baseBlockers = [...new Set([...base, prefix + ' ' + reason])]
  item.misassignmentHold = {
    ...(isPlain(item.misassignmentHold) ? item.misassignmentHold : {}),
    requestId: record.requestId, active: true, issueKey: record.issueKey, fromRepoKey: record.fromRepoKey,
    reason, reportedBySessionId: record.reportedBySessionId, reportedByRole: record.reportedByRole,
    createdAt: item.misassignmentHold?.createdAt ?? record.reportedAt ?? nowIso, updatedAt: nowIso,
  }
  item.queue = { ...(item.queue ?? {}), ready: false, readyAt: null }
  item.executableScope = 'takeover-blocked'
  syncItemQueue(item, nowIso)
}

function clearHoldFromItem(item, requestId, reason, nowIso) {
  if (!item) return
  const prefix = holdBlockerPrefix(requestId)
  item.baseBlockers = (item.baseBlockers ?? []).filter(blocker => !String(blocker).startsWith(prefix))
  item.misassignmentHold = {
    ...(isPlain(item.misassignmentHold) ? item.misassignmentHold : {}),
    requestId, active: false, reason: item.misassignmentHold?.reason ?? reason, clearedAt: nowIso,
  }
  syncItemQueue(item, nowIso)
}

async function recomputePlan({ space, plan, only, readIssue, env, ghPath, exec, now }) {
  const refreshed = await refreshPlanDependencies({ space, plan, only, readIssue, env, ghPath, exec, now })
  return refreshed?.plan ?? refreshed
}

// Strict trusted-instruction parsing: exact action + exact repository or full reference.
// A suffix, bare number, negation, quoted/reported speech, question, conditional or past action never authorizes.
const BLOCKED_CLAUSE_RE = /(?:讨论|商量|考虑|建议|要不要|是否|能否|可否|可不可以|可以吗|也许|或许|大概|可能|听说|据说|相传|转述|转告|转达|传达|通知说|声称|原话|引用|假如|假设|要是|倘若|如果|若是|一旦|等到|待会|稍后|回头|明天|以后再说|暂不|暂缓|先别|暂时不|无需|不用|不需要|不要|不能|不得|不可|禁止|请勿|勿|而不是|并非|不是|吗|呢)/
const REPORTED_SPEECH_RE = /(?:主管|负责人|经理|老板|总管|用户|对方|有人|别人|他|她|他们|她们|领导|同事|客户)\s*(?:说|讲|提到|声称|表示|提出|要求|让我|叫我)/
const COMPLETION_RE = /(?:已经?|曾|此前|之前|刚才|刚刚|上次|昨天|前天|早先)\s*[^，。；]{0,80}(?:关闭|创建|新建|另建|补建|建单|开单|迁移|迁往|改派|重新分配|转给|交给)|(?:关闭|创建|新建|另建|补建|建单|开单|迁移|迁往|改派|重新分配|转给|交给)\s*(?:了|过)/
const ACTION_NEGATION_RE = /(?:未|没有|没)\s*[^，。；]{0,80}(?:关闭|创建|新建|另建|补建|建单|开单|迁移|迁往|分配|改派|转给|交给)/

function directClauses(text) {
  const raw = String(text ?? '')
  const sentences = raw.split(/[。！!\n]+/).map(part => part.trim()).filter(Boolean)
  const clauses = []
  for (const sentence of sentences) {
    if (/[?？]|如果|假如|假设|倘若|一旦|若|转述|据说|听说|原话|引用|[“”「」『』]/.test(sentence) || REPORTED_SPEECH_RE.test(sentence)) continue
    for (const clause of sentence.split(/[，；,;]+/).map(part => part.trim()).filter(Boolean)) {
      if (/[“”"「」『』]/.test(clause)) continue
      if (BLOCKED_CLAUSE_RE.test(clause) || /别|不准|不许/.test(clause)) continue
      if (REPORTED_SPEECH_RE.test(clause)) continue
      if (COMPLETION_RE.test(clause)) continue
      if (ACTION_NEGATION_RE.test(clause)) continue
      clauses.push(clause)
    }
  }
  return clauses
}

function repoMentionTest(clause, fullRepoKey) {
  const parts = String(fullRepoKey ?? '').split('/')
  if (parts.length !== 3) return false
  const [host, owner, repo] = parts
  const short = owner + '/' + repo
  const patterns = [
    new RegExp('(?<![A-Za-z0-9_.\\-/])' + escapeRe(host + '/' + owner + '/' + repo) + '(?=$|[^A-Za-z0-9._\\-/])', 'i'),
    new RegExp('(?<![A-Za-z0-9_.\\-/])' + escapeRe(short) + '(?=$|[^A-Za-z0-9._\\-/])', 'i'),
    new RegExp('(?<![A-Za-z0-9])https?:\\/\\/' + escapeRe(host) + '\\/' + escapeRe(owner) + '\\/' + escapeRe(repo) + '(?=$|[^A-Za-z0-9._-])', 'i'),
  ]
  return patterns.some(re => re.test(clause))
}

function exactIssueMention(clause, itemKey) {
  const match = /^([^/]+)\/([^/]+)\/([^#]+)#(\d+)$/.exec(String(itemKey ?? ''))
  if (!match) return false
  const [, host, owner, repo, number] = match
  const short = owner + '/' + repo + '#' + number
  const patterns = [
    new RegExp('(?<![A-Za-z0-9_.\\-/])' + escapeRe(host + '/' + owner + '/' + repo + '#' + number) + '(?![A-Za-z0-9_.#/-])', 'i'),
    new RegExp('(?<![A-Za-z0-9_.\\-/])' + escapeRe(short) + '(?![A-Za-z0-9_.#/-])', 'i'),
    new RegExp('(?<![A-Za-z0-9])https?:\\/\\/' + escapeRe(host) + '\\/' + escapeRe(owner) + '\\/' + escapeRe(repo) + '\\/issues\\/' + number + '(?![A-Za-z0-9_.#/-])', 'i'),
  ]
  return patterns.some(re => re.test(clause))
}

function otherIssueRefsIn(clause, itemKey) {
  const expectedShort = String(itemKey).replace(/^github\.com\//i, '').toLowerCase()
  const found = []
  const shortRe = /([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)/g
  let match
  while ((match = shortRe.exec(clause))) {
    const token = (match[1] + '/' + match[2] + '#' + match[3]).toLowerCase()
    if (token !== expectedShort) found.push(token)
  }
  const urlRe = /https?:\/\/([A-Za-z0-9.-]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)/gi
  while ((match = urlRe.exec(clause))) {
    const token = (match[1] + '/' + match[2] + '/' + match[3] + '#' + match[4]).toLowerCase()
    if (token !== String(itemKey).toLowerCase()) found.push(token)
  }
  return found
}

export function evaluateCreatePermission({ text, targetRepo, targetRepoKey, policyForbidden }) {
  if (policyForbidden) return { allowed: false, code: 'MISASSIGNMENT_CREATE_FORBIDDEN', reason: '动作策略明确禁止目标仓操作（禁止优先），不可建单。' }
  const fullKey = targetRepoKey ?? (targetRepo ? repositoryKey(targetRepo) : null)
  const clean = String(text ?? '').trim()
  if (!clean) return { allowed: false, code: 'MISASSIGNMENT_CREATE_AUTHORIZATION_REQUIRED', reason: '缺少当前真实用户回合对该目标仓的明确建单指令；模型参数或主管推测不能代替用户授权。' }
  const matched = directClauses(clean).find(clause => {
    if (!/(?:创建|新建|另建|补建|开设)\s*(?:正式|新)?(?:工单|issue)|建单|开单/i.test(clause)) return false
    if (!repoMentionTest(clause, fullKey)) return false
    return true
  })
  return matched
    ? { allowed: true, code: null, reason: '当前真实用户回合明确授权在目标仓（' + fullKey + '）建单。', source: 'current-user-turn', clause: matched }
    : { allowed: false, code: 'MISASSIGNMENT_CREATE_AUTHORIZATION_REQUIRED', reason: '当前用户回合没有针对目标仓（' + fullKey + '）的明确、非否定、非转述建单指令；仅仓库后缀或同号引用不构成授权。' }
}

export function evaluateClosePermission({ text, itemKey, number, itemRepoKey = null, policyForbidden }) {
  if (policyForbidden) return { allowed: false, code: 'MISASSIGNMENT_CLOSE_FORBIDDEN', reason: '原仓动作策略明确禁止关闭操作（禁止优先），不可关闭原单。' }
  const clean = String(text ?? '').trim()
  if (!clean) return { allowed: false, code: 'MISASSIGNMENT_CLOSE_AUTHORIZATION_REQUIRED', reason: '关闭原单需要当前用户回合针对原单完整引用的明确关闭指令，迁移/建单许可不覆盖关闭。' }
  const matched = directClauses(clean).find(clause => {
    if (!/(?:关闭|关单)/.test(clause) || /(?:的|相关)?(?:通知|提醒|页面|窗口|自动化|评论|关联)/.test(clause)) return false
    if (!exactIssueMention(clause, itemKey)) return false
    if (otherIssueRefsIn(clause, itemKey).length > 0) return false
    return true
  })
  return matched
    ? { allowed: true, code: null, reason: '当前真实用户回合明确授权关闭原单 ' + itemKey + '（原仓策略未禁止）。', source: 'current-user-turn', clause: matched }
    : { allowed: false, code: 'MISASSIGNMENT_CLOSE_AUTHORIZATION_REQUIRED', reason: '当前用户回合没有针对原单 ' + itemKey + ' 完整引用（含原仓）的明确关闭指令；同号其他仓、裸编号、目标仓后缀、否定或转述均不构成授权，原单保持未关闭。' }
}

export function evaluateMigrationPermission({ text, targetRepo, targetRepoKey, policyForbidden, policyMode = null, policyAutoAllowed = false }) {
  if (policyForbidden) return { allowed: false, code: 'MISASSIGNMENT_MIGRATE_FORBIDDEN', reason: '目标仓动作策略明确禁止（禁止优先），迁移被拒绝。' }
  const fullKey = targetRepoKey ?? (targetRepo ? repositoryKey(targetRepo) : null)
  if (policyAutoAllowed) return { allowed: true, code: null, reason: '目标仓策略在当前模式（' + (policyMode ?? 'auto') + '）下自动允许迁移。', source: 'policy' }
  const clean = String(text ?? '').trim()
  const matched = clean ? directClauses(clean).find(clause => {
    const action = /迁移|迁往|迁到|转入|转到|移交|交给|交由|改派|重新分配|重分配|调给|转给/.exec(clause)
    if (!action) return false
    const destination = clause.slice(action.index + action[0].length)
    if (!repoMentionTest(destination, fullKey) && !(/本仓内/.test(clause) && repoMentionTest(clause, fullKey))) return false
    return true
  }) : null
  if (matched) return { allowed: true, code: null, reason: '当前真实用户回合明确指令将任务重新分配至目标仓（' + fullKey + '），满足策略的人工确认要求。', source: 'current-user-turn', clause: matched }
  return { allowed: false, code: 'MISASSIGNMENT_MIGRATE_AUTHORIZATION_REQUIRED', reason: '目标仓策略模式为 ' + (policyMode ?? 'manual') + '，仅“未禁止”不等于允许；需要目标仓策略 full/白名单命中，或当前用户回合明确指令迁移/重新分配至目标仓。' }
}

export function evaluateTrustedScopeBasis({ root, item }) {
  const reasons = []
  const startRequested = root?.startIntent?.requested === true
  const planMode = root?.plan?.authorization?.mode ?? null
  const dispatchStarted = root?.plan?.dispatch?.started === true
  if (!root?.plan) reasons.push('缺少持久化迭代计划')
  if (!startRequested && !(dispatchStarted && planMode !== null && planMode !== 'none')) reasons.push('原迭代没有可信的开工/执行授权（startIntent 未请求，且计划未开始）')
  if (planMode === 'none') reasons.push('原计划为只读讨论（authorization.mode=none），不作为迁移依据')
  const auth = item?.authorization
  if (!isPlain(auth)) reasons.push('原单缺少可信授权来源记录（item.authorization 缺失）')
  else {
    if (auth.authorized !== true) reasons.push('原单未被原计划授权（authorization.authorized 不为 true）')
    if (auth.ownershipBlocked === true) reasons.push('原单存在归属冲突（ownershipBlocked），归属需先核实')
    const positive = auth.inUserInstruction === true || auth.registeredIntake === true || auth.registeredStart === true
      || ['direct-takeover-user-turn', 'owner-authorized-split', 'trusted-relation-added-at', 'original-snapshot-observed-at-baseline', 'original-listing-version-consistent-with-baseline'].includes(auth.source)
    if (!positive) reasons.push('原单授权证据不足以证明来自可信范围（无用户指令或已登记开工/拆分来源）')
  }
  if (item?.included === false || item?.cancelled === true) reasons.push('原单已不在原执行范围内或被取消')
  return {
    trusted: reasons.length === 0,
    reasons,
    basis: {
      startRequested, planMode, dispatchStarted,
      itemAuthorized: auth?.authorized === true,
      itemAuthorizationSource: auth?.source ?? null,
    },
  }
}

function evaluatePolicySummary(policy, target) {
  const resolved = resolveActionPolicy(policy ?? null, target, 'start')
  const match = matchStartAllowlist(target, resolved.allowlist)
  const forbidden = resolved.forbidden === true
  const mode = resolved.mode ?? null
  const autoAllowed = !forbidden && (mode === 'full' || ((mode === 'allowlist' || mode === 'model') && match.hit === true))
  return { forbidden, mode, modeSourceRule: resolved.modeSourceRule ?? null, allowlistHit: match.hit === true, allowlistMatched: match.matched ?? null, autoAllowed }
}

function emptyPermissions() {
  return {
    migrate: { requested: false, allowed: false, code: null, reason: '未请求迁移' },
    create: { requested: false, allowed: false, code: null, reason: '未请求建单' },
    close: { requested: false, allowed: false, code: null, reason: '未请求关闭' },
  }
}

function baseSummary(returns, extra = {}) {
  return {
    current: returns.length,
    pending: returns.filter(r => r.status === 'pending-verification').length,
    reassigned: returns.filter(r => r.status === 'reassigned').length,
    awaitingUser: returns.filter(r => r.status === 'awaiting-user').length,
    notMisassigned: returns.filter(r => r.status === 'not-misassigned').length,
    ...extra,
  }
}

export async function executeMisassignmentReassignment({
  listSpaces, workspaceRegistry = null, intakeStore, executionStore = null, consult = null, agent,
  reference, issueKey = null, action = null, reason = null, targetRepoKey = null,
  requestId = null, resolution = null,
  createIssue = false, createTitle = null, createBody = null, closeOriginal = false,
  readIssue = readGitHubIssue, issueCreator = createGitHubIssue, issueCloser = closeGitHubIssue,
  policyProvider = null, canAct = () => true,
  env = process.env, ghPath = 'gh', exec = execFileAsync, now = new Date(),
}) {
  assertMainSessionHeader(agent)
  const sessionId = agent.session.id
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString()
  const ref0 = parseFlexibleReference(reference)
  const candidateKeys = [...new Set([issueKey ? parseFlexibleReference(issueKey).key : null, ref0.key].filter(Boolean))]

  const list = () => (typeof listSpaces === 'function' ? listSpaces() : []) ?? []
  const findRoot = () => {
    const direct = intakeStore.getTakeover(ref0)
    if (direct?.plan && candidateKeys.some(key => itemByKey(direct.plan, key))) return direct
    return intakeStore.listTakeovers().find(record => record.spaceId && record.plan && candidateKeys.some(key => itemByKey(record.plan, key)))
      ?? (direct?.plan ? direct : null)
  }
  const rootRecord = findRoot()
  if (!rootRecord?.plan) fail('MISASSIGNMENT_PLAN_NOT_FOUND', '未找到包含原单的接管执行计划：' + ref0.key)
  const space = list().find(entry => entry.id === rootRecord.spaceId)
  if (!space || spaceLifecycleOf(space) !== 'active') fail('SPACE_LIFECYCLE_INACTIVE', '所属空间不存在或不在 active 状态，拒绝错派重分配。')
  if (typeof canAct === 'function' && canAct(space.id) !== true) fail('SPACE_ACCESS_DENIED', '当前空间未允许执行错派重分配动作。')
  const rootRef = parseFlexibleReference({ repoKey: rootRecord.repoKey, owner: rootRecord.owner, repo: rootRecord.repo, number: rootRecord.number })

  const mode = action ?? (resolution !== null ? 'reassign' : (reason !== null && issueKey ? 'report' : 'reassign'))
  const returns = []
  const userDecisions = []
  const resumed = []
  const alreadyActive = []
  let currentPlanJson = null

  const assertSpaceOpen = () => {
    const freshSpace = list().find(entry => entry.id === space.id)
    if (!freshSpace || spaceLifecycleOf(freshSpace) !== 'active') fail('SPACE_LIFECYCLE_INACTIVE', '空间状态已变化，停止重分配。')
    if (typeof canAct === 'function' && canAct(space.id) !== true) fail('SPACE_ACCESS_DENIED', '空间许可已撤回，停止重分配。')
  }
  const readFreshPolicy = () => {
    const value = typeof policyProvider === 'function' ? policyProvider() : null
    return value && typeof value === 'object' ? value : { global: { mode: 'manual' } }
  }
  const policyTarget = (repoKey, issueKeyValue = null) => ({ repoKey, issueKey: issueKeyValue, spaceId: space.id })

  if (mode === 'report') {
    const itemKey = issueKey ? parseFlexibleReference(issueKey).key : ref0.key
    const expectedPlanJson = JSON.stringify(rootRecord.plan)
    currentPlanJson = expectedPlanJson
    const item = itemByKey(rootRecord.plan, itemKey)
    if (!item) fail('MISASSIGNMENT_TICKET_NOT_IN_PLAN', itemKey + ' 不在迭代 ' + rootRecord.key + ' 的执行范围内，退回理由必须对应原单。')
    const cleanReason = typeof reason === 'string' ? reason.trim() : ''
    if (!cleanReason) fail('MISASSIGNMENT_REASON_REQUIRED', '负责人说明错派退回必须提供非空原因 reason。')
    const freshCaller = () => {
      const fromRepo = findRepoByKey(space, item.repoKey)
      const isOwnerCaller = Boolean(fromRepo && fromRepo.owner?.sessionId === sessionId
        && findCallerRepos({ listSpaces, workspaceRegistry, agent }).some(entry => entry.space.id === space.id && repositoryKey(entry.repo) === item.repoKey))
      let isManagerCaller = false
      try {
        const existing = intakeStore.getTakeover(rootRef)
        assertSpaceManagerSession({ listSpaces, workspaceRegistry, intakeStore, agent, existing })
        isManagerCaller = true
      } catch { isManagerCaller = false }
      return { isOwnerCaller, isManagerCaller }
    }
    const caller = freshCaller()
    const { isOwnerCaller, isManagerCaller } = caller
    if (!isOwnerCaller && !isManagerCaller) {
      fail('MISASSIGNMENT_REPORT_FORBIDDEN', '只有 ' + item.repoKey + ' 的现任负责人原生会话或空间主管主会话才能说明错派原因并退回原单。')
    }
    const rid = (typeof requestId === 'string' && requestId.trim()) ? requestId.trim() : 'misret-' + createHash('sha256').update(rootRecord.key + '|' + itemKey).digest('hex').slice(0, 16)
    const suggested = canonicalRepoKey(space, targetRepoKey)
    let nextPlan = structuredClone(rootRecord.plan)
    const prior = (nextPlan.misassignmentReturns ?? []).find(entry => entry.requestId === rid)
      ?? (nextPlan.misassignmentReturns ?? []).find(entry => entry.issueKey === itemKey && (entry.status === 'pending-verification' || entry.status === 'awaiting-user'))
    if (prior?.status === 'reassigned') {
      return { reference: rootRef.key, action: mode, changed: false, returns: [structuredClone(prior)], userDecisions: [], resumed: [], alreadyActive: [], summary: baseSummary([prior]) }
    }
    if (prior && prior.issueKey !== item.key) fail('MISASSIGNMENT_REQUEST_CONFLICT', 'requestId 已绑定原单 ' + prior.issueKey + '，退回理由必须对应原单，不能覆盖其他工单记录。')
    const effectiveRequestId = prior?.requestId ?? rid
    let record = {
      ...(prior ? structuredClone(prior) : {}),
      requestId: effectiveRequestId, rootKey: rootRef.key, issueKey: item.key, fromRepoKey: item.repoKey,
      reason: cleanReason, suggestedTargetRepoKey: suggested ?? prior?.suggestedTargetRepoKey ?? null,
      reportedBySessionId: prior?.reportedBySessionId ?? sessionId, reportedByRole: prior?.reportedByRole ?? (isOwnerCaller ? 'repo-owner' : 'space-manager'),
      reportedAt: prior?.reportedAt ?? nowIso, updatedAt: nowIso,
      status: prior?.status === 'awaiting-user' ? 'pending-verification' : (prior?.status ?? 'pending-verification'),
      resolution: prior?.status === 'awaiting-user' ? null : (prior?.resolution ?? null),
      userDecision: null,
    }
    applyHoldToItem(itemByKey(nextPlan, item.key), record, cleanReason, nowIso)
    nextPlan = await recomputePlan({ space, plan: nextPlan, only: [item.key], readIssue, env, ghPath, exec, now: new Date(nowIso) })
    const recomputedItem = nextPlan.items.find(entry => entry.key === item.key)
    applyHoldToItem(recomputedItem, record, cleanReason, nowIso)
    nextPlan.misassignmentReturns = [...(nextPlan.misassignmentReturns ?? []).filter(entry => entry.requestId !== effectiveRequestId), record]
      .sort((a, b) => String(a.reportedAt ?? '').localeCompare(String(b.reportedAt ?? '')))

    const execRecord = executionStore?.getByIssue ? executionStore.getByIssue(item.repoKey, item.number) : null
    if (isActiveExecution(execRecord)) record.duplicateExecutionAvoided = [...new Set([...(record.duplicateExecutionAvoided ?? []), item.key])]

    assertSpaceOpen()
    const freshNow = intakeStore.getTakeover(rootRef)
    if (!freshNow?.plan || JSON.stringify(freshNow.plan) !== expectedPlanJson) {
      throw new IssueIntakeError('MISASSIGNMENT_PLAN_CONFLICT', '退回写入前发现计划已变化，未覆盖旧结果，请重新读取。')
    }
    const callerNow = freshCaller()
    if (!callerNow.isOwnerCaller && !callerNow.isManagerCaller) {
      fail('MISASSIGNMENT_REPORT_FORBIDDEN', '写入前复核：当前会话已不再具有该原单负责人或主管主会话角色，未写入退回记录。')
    }
    const policyNow = readFreshPolicy()
    record.preWriteProofs = [...(record.preWriteProofs ?? []), {
      stage: 'report-persist', at: new Date().toISOString(),
      role: { verified: true, sessionId, role: callerNow.isOwnerCaller ? 'repo-owner' : 'space-manager' },
      plan: { matched: true },
      policy: { original: evaluatePolicySummary(policyNow, policyTarget(item.repoKey, item.key)) },
    }]
    nextPlan.misassignmentReturns = nextPlan.misassignmentReturns.map(entry => entry.requestId === effectiveRequestId ? record : entry)
    intakeStore.applyMisassignmentReassignment({
      space, rootRef, sessionId, expectedPlan: expectedPlanJson, nextPlan, children: [],
      summary: { phase: 'report', issueKey: item.key, requestId: effectiveRequestId },
    })
    returns.push(structuredClone(record))
    return { reference: rootRef.key, action: mode, changed: true, returns, userDecisions, resumed, alreadyActive, summary: baseSummary(returns) }
  }

  assertSpaceManagerSession({ listSpaces, workspaceRegistry, intakeStore, agent, existing: rootRecord })
  const allRecords = rootRecord.plan.misassignmentReturns ?? []
  let selected = []
  if (requestId) {
    const found = allRecords.filter(entry => entry.requestId === requestId)
    if (found.length === 0) fail('MISASSIGNMENT_REQUEST_NOT_FOUND', '未找到错派退回记录 requestId=' + requestId + '。')
    selected = found
  } else if (issueKey) {
    const key = parseFlexibleReference(issueKey).key
    selected = allRecords.filter(entry => entry.issueKey === key)
    if (selected.length === 0 && reason && resolution) {
      await executeMisassignmentReassignment({
        listSpaces, workspaceRegistry, intakeStore, executionStore, consult, agent, reference: rootRef.key, issueKey: key, action: 'report', reason, targetRepoKey: resolution?.targetRepoKey ?? targetRepoKey,
        readIssue, issueCreator, issueCloser, policyProvider, canAct, env, ghPath, exec, now,
      })
      selected = (intakeStore.getTakeover(rootRef).plan.misassignmentReturns ?? []).filter(entry => entry.issueKey === key)
    }
  } else {
    selected = allRecords.filter(entry => entry.status === 'pending-verification' || (entry.status === 'partial-permission' && resolution))
  }
  if (selected.length === 0 || !resolution) {
    return { reference: rootRef.key, action: mode, changed: false, returns: structuredClone(selected), userDecisions, resumed, alreadyActive, summary: baseSummary(selected) }
  }

  const userText = await readCurrentTurnUserText(agent, { requireOpen: true })

  const assertFreshRolePlan = (expectedPlanJson, stage) => {
    assertSpaceOpen()
    const rootNow = intakeStore.getTakeover(rootRef)
    if (!rootNow?.plan) fail('MISASSIGNMENT_PLAN_NOT_FOUND', '写前复核（' + stage + '）找不到原迭代计划。')
    const planJson = JSON.stringify(rootNow.plan)
    if (expectedPlanJson !== undefined && expectedPlanJson !== null && planJson !== expectedPlanJson) {
      throw new IssueIntakeError('MISASSIGNMENT_PLAN_CONFLICT', '写前复核（' + stage + '）发现计划已变化，未执行写入或覆盖并发更新。')
    }
    assertSpaceManagerSession({ listSpaces, workspaceRegistry, intakeStore, agent, existing: rootNow })
    return { rootNow, planJson, policyNow: readFreshPolicy() }
  }
  const makeProof = (stage, guard, policyDetail) => ({
    stage, at: new Date().toISOString(),
    role: { verified: true, sessionId, mainSessionId: guard.rootNow.mainSessionId ?? null },
    plan: { matched: true },
    policy: policyDetail ?? {},
  })

  for (const selectedRecord of selected) {
    const freshRoot = intakeStore.getTakeover(rootRef)
    if (!freshRoot?.plan) fail('MISASSIGNMENT_PLAN_NOT_FOUND', '原迭代计划缺失：' + rootRef.key)
    let nextPlan = structuredClone(freshRoot.plan)
    currentPlanJson = JSON.stringify(nextPlan)
    let record = nextPlan.misassignmentReturns.find(entry => entry.requestId === selectedRecord.requestId)
    if (!record) fail('MISASSIGNMENT_REQUEST_NOT_FOUND', '未找到错派退回记录 requestId=' + selectedRecord.requestId + '。')
    const itemKey = record.issueKey
    const item = itemByKey(nextPlan, itemKey)
    if (!item) fail('MISASSIGNMENT_TICKET_NOT_IN_PLAN', '原单 ' + itemKey + ' 已不在计划中，停止重分配。')
    const itemRef = parseFlexibleReference(itemKey)
    const targetSelector = resolution.targetRepoKey ?? record.suggestedTargetRepoKey ?? item.repoKey
    const targetKeyCanonical = canonicalRepoKey(space, targetSelector)
    const targetRepo = findRepoByKey(space, targetKeyCanonical)
    const targetFullKey = targetRepo ? repositoryKey(targetRepo) : targetKeyCanonical
    const targetIssueKeyForPolicy = sameRepoPlaceholder(itemKey, targetFullKey) ? itemKey : null

    const applyPlanWrite = (guard, planNext, children = [], summary = {}) => {
      intakeStore.applyMisassignmentReassignment({
        space, rootRef, sessionId, expectedPlan: guard.planJson, nextPlan: planNext, children, summary,
      })
      currentPlanJson = JSON.stringify(planNext)
    }

    const awaitingUser = async (kind, message, extra = {}) => {
      const guard = assertFreshRolePlan(currentPlanJson, 'awaiting-user')
      const planNow = structuredClone(guard.rootNow.plan)
      const recNow = planNow.misassignmentReturns.find(entry => entry.requestId === record.requestId)
      const nextRecord = {
        ...recNow, ...extra,
        status: 'awaiting-user', targetRepoKey: targetRepo ? repositoryKey(targetRepo) : targetKeyCanonical,
        resolution: structuredClone(resolution), updatedAt: nowIso,
        userDecision: { kind, reason: message },
        preWriteProofs: [...(recNow.preWriteProofs ?? []), makeProof('awaiting-user', guard, { original: evaluatePolicySummary(guard.policyNow, policyTarget(item.repoKey, itemKey)) })],
      }
      const targetItem = itemByKey(planNow, recNow.issueKey)
      if (targetItem) applyHoldToItem(targetItem, nextRecord, nextRecord.reason, nowIso)
      planNow.misassignmentReturns = planNow.misassignmentReturns.map(entry => entry.requestId === record.requestId ? nextRecord : entry)
      applyPlanWrite(guard, planNow, [], { phase: 'awaiting-user', requestId: record.requestId, kind })
      record = nextRecord
      userDecisions.push({ requestId: record.requestId, issueKey: record.issueKey, kind, reason: message })
      returns.push(structuredClone(record))
    }

    // Never repeat an external create whose receipt is unclear or whose intent was recorded before a crash.
    const extBefore = record.externalWrites ?? {}
    if (record.status !== 'reassigned' && ['intent-recorded', 'attempting', 'receipt-unknown', 'created-unverified'].includes(extBefore.create?.status)) {
      returns.push(structuredClone(record))
      continue
    }
    // Never repeat an external close whose receipt is unclear; reconcile by read-only readback.
    if (record.status !== 'reassigned' && ['intent-recorded', 'attempting', 'receipt-unknown'].includes(extBefore.close?.status)) {
      let currentIssue = null
      try { currentIssue = await readIssue({ ref: itemRef, env, ghPath, exec }) } catch { currentIssue = null }
      if (currentIssue?.state === 'CLOSED') {
        const guard = assertFreshRolePlan(currentPlanJson, 'close-reconcile')
        const planNow = structuredClone(guard.rootNow.plan)
        const recNow = planNow.misassignmentReturns.find(entry => entry.requestId === record.requestId)
        const opNow = (recNow.operations ?? []).filter(op => op.operation !== 'close')
        const reconciled = {
          ...recNow, status: 'reassigned', updatedAt: nowIso,
          externalWrites: { ...(recNow.externalWrites ?? {}), close: { ...(recNow.externalWrites?.close ?? {}), status: 'confirmed-reconciled', reconciledAt: nowIso, originalIssueKey: itemKey } },
          operations: [...opNow, { operation: 'close', status: 'applied', code: null, reason: '关单回执不明后只读回读确认原单已关闭，未重复写。', reconciled: true }],
          preWriteProofs: [...(recNow.preWriteProofs ?? []), makeProof('close-reconcile', guard, { original: evaluatePolicySummary(guard.policyNow, policyTarget(itemKey.split('#')[0], itemKey)) })],
        }
        planNow.misassignmentReturns = planNow.misassignmentReturns.map(entry => entry.requestId === record.requestId ? reconciled : entry)
        const old = planNow.items.find(entry => entry.key === itemKey)
        if (old) old.state = 'CLOSED'
        applyPlanWrite(guard, planNow, [], { phase: 'close-reconciled', requestId: record.requestId })
        record = reconciled
        returns.push(structuredClone(record))
        continue
      }
      returns.push(structuredClone(record))
      continue
    }
    if (record.status === 'reassigned') {
      if (record.targetRepoKey !== targetFullKey) {
        await awaitingUser('already-reassigned-other-target', '该错派记录已按目标仓 ' + record.targetRepoKey + ' 完成重分配，不能直接改派到其他仓；请新开核实。')
        continue
      }
      returns.push(structuredClone(record))
      continue
    }

    if (resolution.verified === false) {
      const guard = assertFreshRolePlan(currentPlanJson, 'not-misassigned')
      let planNow = structuredClone(guard.rootNow.plan)
      let recNow = planNow.misassignmentReturns.find(entry => entry.requestId === record.requestId)
      clearHoldFromItem(itemByKey(planNow, itemKey), recNow.requestId, recNow.reason, nowIso)
      planNow = await recomputePlan({ space, plan: planNow, only: [itemKey], readIssue, env, ghPath, exec, now: new Date(nowIso) })
      clearHoldFromItem(planNow.items.find(entry => entry.key === itemKey), recNow.requestId, recNow.reason, nowIso)
      const guard2 = assertFreshRolePlan(currentPlanJson, 'not-misassigned-persist')
      recNow = planNow.misassignmentReturns.find(entry => entry.requestId === record.requestId)
      const updated = {
        ...recNow, status: 'not-misassigned', targetRepoKey: item.repoKey, targetIssueKey: item.key,
        resolution: structuredClone(resolution), updatedAt: nowIso, userDecision: null, permissions: emptyPermissions(),
        preWriteProofs: [...(recNow.preWriteProofs ?? []), makeProof('not-misassigned-persist', guard2, { original: evaluatePolicySummary(guard2.policyNow, policyTarget(item.repoKey, itemKey)) })],
      }
      planNow.misassignmentReturns = planNow.misassignmentReturns.map(entry => entry.requestId === record.requestId ? updated : entry)
      applyPlanWrite(guard2, planNow, [], { phase: 'not-misassigned', requestId: record.requestId })
      record = updated
      const execRecord = executionStore?.getByIssue ? executionStore.getByIssue(item.repoKey, item.number) : null
      if (isActiveExecution(execRecord)) {
        alreadyActive.push(item.key)
        record.duplicateExecutionAvoided = [item.key]
      } else resumed.push(item.key)
      returns.push(structuredClone(record))
      continue
    }

    if (resolution.verified !== true || !String(resolution.reason ?? '').trim()) {
      await awaitingUser('verification-incomplete', '主管尚未给出明确、带理由的错派核实结论，交用户确认；原单保持扣留且不修改范围。')
      continue
    }
    if (resolution.inScope === false) {
      await awaitingUser('out-of-scope', '核实结论涉及超出原单范围的变化（' + resolution.reason + '），交用户决定，不擅自修改范围。')
      continue
    }
    if (resolution.uncertain === true) {
      await awaitingUser('uncertain', '归属或边界仍无法判断（' + resolution.reason + '），交用户决定；原单保持扣留。')
      continue
    }
    if (resolution.businessTradeoff === true) {
      await awaitingUser('business-tradeoff', '涉及业务取舍（' + resolution.reason + '），必须由用户拍板，系统不擅自重分配。')
      continue
    }
    if (!targetRepo) {
      await awaitingUser('target-repo-outside-space', '目标仓 ' + targetKeyCanonical + ' 不属于当前空间已绑定仓库，不能借重分配把外部仓扩入范围。')
      continue
    }

    const trustedBasis = evaluateTrustedScopeBasis({ root: freshRoot, item })
    const targetPolicySummary = evaluatePolicySummary(readFreshPolicy(), policyTarget(targetFullKey, targetIssueKeyForPolicy))
    const originalPolicySummary = evaluatePolicySummary(readFreshPolicy(), policyTarget(item.repoKey, itemKey))
    const migrationEval = evaluateMigrationPermission({
      text: userText, targetRepo, targetRepoKey: targetFullKey,
      policyForbidden: targetPolicySummary.forbidden, policyMode: targetPolicySummary.mode, policyAutoAllowed: targetPolicySummary.autoAllowed,
    })
    const migrateAllowed = trustedBasis.trusted && migrationEval.allowed
    const migrateDeniedCode = !trustedBasis.trusted ? 'MISASSIGNMENT_MIGRATE_SCOPE_UNTRUSTED' : migrationEval.code
    const migrateReason = !trustedBasis.trusted
      ? '迁移缺少可信范围依据：' + trustedBasis.reasons.join('；')
      : migrationEval.reason
    const createEval = createIssue === true
      ? evaluateCreatePermission({ text: userText, targetRepo, targetRepoKey: targetFullKey, policyForbidden: targetPolicySummary.forbidden })
      : { allowed: false, code: null, reason: '未请求建新单。' }
    const closeEval = closeOriginal === true
      ? evaluateClosePermission({ text: userText, itemKey, number: item.number, itemRepoKey: item.repoKey, policyForbidden: originalPolicySummary.forbidden })
      : { allowed: false, code: null, reason: '未请求关闭原单。' }
    const permissions = {
      migrate: { requested: true, allowed: migrateAllowed, code: migrateAllowed ? null : migrateDeniedCode, reason: migrateReason, policy: targetPolicySummary },
      create: { requested: createIssue === true, ...createEval },
      close: { requested: closeOriginal === true, ...closeEval, policy: originalPolicySummary, repoScope: item.repoKey },
    }

    if (!trustedBasis.trusted) {
      await awaitingUser('migrate-scope-basis-untrusted', migrateReason + '；交用户核实原范围授权依据，不擅自迁移。', { permissions, scopeBasis: trustedBasis })
      continue
    }
    if (targetPolicySummary.forbidden) {
      const guard = assertFreshRolePlan(currentPlanJson, 'denied-permission')
      const planNow = structuredClone(guard.rootNow.plan)
      const recNow = planNow.misassignmentReturns.find(entry => entry.requestId === record.requestId)
      const denied = {
        ...recNow, status: 'denied-permission', targetRepoKey: targetFullKey, resolution: structuredClone(resolution),
        permissions, scopeBasis: trustedBasis,
        operations: [{ operation: 'migrate', status: 'denied', code: permissions.migrate.code, reason: permissions.migrate.reason }],
        updatedAt: nowIso,
        preWriteProofs: [...(recNow.preWriteProofs ?? []), makeProof('denied-permission', guard, { target: targetPolicySummary })],
      }
      applyHoldToItem(itemByKey(planNow, itemKey), denied, denied.reason, nowIso)
      planNow.misassignmentReturns = planNow.misassignmentReturns.map(entry => entry.requestId === record.requestId ? denied : entry)
      applyPlanWrite(guard, planNow, [], { phase: 'denied-permission', requestId: record.requestId })
      record = denied
      returns.push(structuredClone(record))
      continue
    }
    if (!migrationEval.allowed) {
      await awaitingUser('migrate-authorization-required', migrationEval.reason, { permissions, scopeBasis: trustedBasis })
      continue
    }

    const operations = [{ operation: 'migrate', status: 'applied', reason: permissions.migrate.reason }]
    let targetItemKey = null
    let newIssue = null
    let newRef = null
    let createdHere = false
    let isCrossRepo = false
    let pendingCloseConfirmed = null
    let pendingClosePreWrite = null
    let recordCloseDeniedProof = null

    if (targetFullKey === item.repoKey && !resolution.existingTargetKey) {
      targetItemKey = itemKey
      permissions.create = { requested: createIssue === true, allowed: false, code: null, reason: '同仓重分配直接使用原单，无需建新单。' }
      operations.push({ operation: 'create', status: 'not-requested', reason: '同仓重分配不建新单。' })
      isCrossRepo = false
    } else if (resolution.existingTargetKey) {
      newRef = parseFlexibleReference(resolution.existingTargetKey)
      if (newRef.repoKey !== targetFullKey) {
        await awaitingUser('existing-target-repo-mismatch', '指定的既有承接工单 ' + resolution.existingTargetKey + ' 不属于目标仓 ' + targetFullKey + '。')
        continue
      }
      const alreadyPlanned = nextPlan.items.find(entry => entry.key === newRef.key && entry.key !== itemKey && entry.included !== false)
      if (alreadyPlanned) {
        await awaitingUser('existing-target-already-in-plan', '既有承接工单 ' + newRef.key + ' 已在原计划中，需主管核实归属，避免重复归属。')
        continue
      }
      const existingRecord = intakeStore.getTakeover(newRef)
      if (existingRecord && (existingRecord.plan || existingRecord.role === 'root' || (existingRecord.parentKey && existingRecord.parentKey !== rootRef.key))) {
        await awaitingUser('existing-target-owned', '既有承接工单 ' + newRef.key + ' 已有独立归属，不能并入本次错派承接范围，需核实。')
        continue
      }
      newIssue = await readIssue({ ref: newRef, env, ghPath, exec })
      if (!newIssue || newIssue.state === 'CLOSED') {
        await awaitingUser('existing-target-closed', '既有承接工单 ' + newRef.key + ' 不可读或已关闭，交用户核实。')
        continue
      }
      targetItemKey = newRef.key
      operations.push({ operation: 'create', status: 'not-requested', reason: '复用目标仓既有工单 ' + targetItemKey + '，未建新单。' })
      permissions.create = { requested: false, allowed: false, code: null, reason: '使用既有工单无需建单授权。' }
      isCrossRepo = true
    } else if (permissions.create.allowed) {
      let beforeCreateIssue = null
      try { beforeCreateIssue = await readIssue({ ref: itemRef, env, ghPath, exec }) } catch { beforeCreateIssue = null }
      if (!beforeCreateIssue || beforeCreateIssue.state === 'CLOSED') {
        await awaitingUser('original-closed', '写前读取原单不可用或已关闭，未创建承接工单，交用户核实。')
        continue
      }
      const guardCreate = assertFreshRolePlan(currentPlanJson, 'before-create')
      const targetPolicyFresh = evaluatePolicySummary(guardCreate.policyNow, policyTarget(targetFullKey, targetIssueKeyForPolicy))
      const migrationFresh = evaluateMigrationPermission({
        text: userText, targetRepo, targetRepoKey: targetFullKey,
        policyForbidden: targetPolicyFresh.forbidden, policyMode: targetPolicyFresh.mode, policyAutoAllowed: targetPolicyFresh.autoAllowed,
      })
      if (!migrationFresh.allowed) throw new IssueIntakeError(migrationFresh.code ?? 'MISASSIGNMENT_MIGRATE_AUTHORIZATION_REQUIRED', '写前复核发现策略不再允许迁移：' + migrationFresh.reason)
      const createFresh = evaluateCreatePermission({ text: userText, targetRepo, targetRepoKey: targetFullKey, policyForbidden: targetPolicyFresh.forbidden })
      if (!createFresh.allowed) throw new IssueIntakeError(createFresh.code ?? 'MISASSIGNMENT_CREATE_AUTHORIZATION_REQUIRED', '写前复核发现策略不再允许建单：' + createFresh.reason)

      const intentPlan = structuredClone(guardCreate.rootNow.plan)
      const intentRec = intentPlan.misassignmentReturns.find(entry => entry.requestId === record.requestId)
      const intent = { intentId: 'miscreate-' + record.requestId, status: 'intent-recorded', at: nowIso, targetRepoKey: targetFullKey, originalIssueKey: itemKey }
      Object.assign(intentRec, {
        status: 'write-in-progress', targetRepoKey: targetFullKey, resolution: structuredClone(resolution),
        permissions, operations: [...operations, { operation: 'create', status: 'intent-recorded', code: null, reason: '已写前登记外部建单意图，准备在目标仓创建工单。' }],
        externalWrites: { ...(intentRec.externalWrites ?? {}), create: intent }, updatedAt: nowIso, userDecision: null,
      })
      intentRec.preWriteProofs = [...(intentRec.preWriteProofs ?? []), makeProof('before-create', guardCreate, {
        target: targetPolicyFresh, migration: { allowed: true, source: migrationFresh.source, reason: migrationFresh.reason }, create: { allowed: true, source: 'current-user-turn', reason: createFresh.reason },
      })]
      applyPlanWrite(guardCreate, intentPlan, [], { phase: 'create-intent', requestId: record.requestId })
      record = intentRec

      const title = (typeof createTitle === 'string' && createTitle.trim()) ? createTitle.trim() : (item.title ?? '错派承接') + '（承接自 ' + item.key + '）'
      const body = (typeof createBody === 'string' && createBody.trim()) ? createBody : (item.body ?? item.title ?? '') + '\n\n错派退回重分配来源：' + item.key + '\n退回原因：' + record.reason
      const targetParts = targetFullKey.split('/')
      let outcome = null
      let createError = null
      try {
        outcome = await issueCreator({
          ref: { host: targetParts[0], owner: targetRepo.remote?.owner ?? targetParts[1], repo: targetRepo.remote?.repo ?? targetParts[2], repoKey: targetFullKey },
          title, body, exec, env, ghPath,
        })
      } catch (error) { createError = error }

      const persistCreateFailure = async (status, kind, message, errorText) => {
        const guard = assertFreshRolePlan(currentPlanJson, 'create-receipt')
        const planNow = structuredClone(guard.rootNow.plan)
        const recNow = planNow.misassignmentReturns.find(entry => entry.requestId === record.requestId)
        const failed = {
          ...recNow, status: 'awaiting-user', updatedAt: nowIso,
          userDecision: { kind, reason: message },
          externalWrites: { ...(recNow.externalWrites ?? {}), create: { ...(recNow.externalWrites?.create ?? {}), status, attemptedAt: nowIso, error: errorText ?? null } },
          operations: [...operations, { operation: 'create', status: status === 'rejected-pre-write' ? 'denied' : 'receipt-unknown', code: status === 'rejected-pre-write' ? 'MISASSIGNMENT_CREATE_PRE_WRITE_REJECTED' : 'MISASSIGNMENT_CREATE_RECEIPT_UNKNOWN', reason: message }],
          preWriteProofs: [...(recNow.preWriteProofs ?? []), makeProof('create-receipt', guard, { target: evaluatePolicySummary(guard.policyNow, policyTarget(targetFullKey, targetIssueKeyForPolicy)) })],
        }
        planNow.misassignmentReturns = planNow.misassignmentReturns.map(entry => entry.requestId === record.requestId ? failed : entry)
        applyPlanWrite(guard, planNow, [], { phase: 'create-' + status, requestId: record.requestId })
        record = failed
        userDecisions.push({ requestId: record.requestId, issueKey: record.issueKey, kind, reason: message })
        returns.push(structuredClone(record))
      }

      if (createError) {
        const preWrite = createError?.preWrite === true || createError?.code === 'AUTH_ROUTE_UNSUPPORTED'
        const messageText = String(createError?.message ?? createError)
        if (preWrite) await persistCreateFailure('rejected-pre-write', 'create-pre-write-rejected', '外部建单在写入前被拒绝（' + messageText + '），未产生目标仓工单；请修正后重新请求。', messageText)
        else await persistCreateFailure('receipt-unknown', 'create-receipt-unknown', '外部建单回执不明（' + messageText + '）；不重复写，请核实目标仓是否已创建承接工单。', messageText)
        continue
      }
      let parsedNew = null
      try {
        const raw = outcome?.ref ?? outcome
        const rawKey = typeof raw === 'string' ? raw : (raw?.key ?? raw?.url ?? outcome?.key ?? outcome?.url)
        parsedNew = parseFlexibleReference(rawKey)
      } catch { parsedNew = null }
      if (!parsedNew || parsedNew.repoKey !== targetFullKey || parsedNew.key === itemKey) {
        await persistCreateFailure('receipt-unknown', 'create-receipt-unknown', '外部建单返回的工单引用无效或不属于目标仓 ' + targetFullKey + '；回执不明，不重复写，请核实目标仓。', 'invalid-create-result')
        continue
      }
      newRef = parsedNew
      let readNew = null
      try { readNew = await readIssue({ ref: newRef, env, ghPath, exec }) } catch { readNew = null }
      if (!readNew || readNew.state !== 'OPEN') {
        const guard = assertFreshRolePlan(currentPlanJson, 'create-unverified')
        const planNow = structuredClone(guard.rootNow.plan)
        const recNow = planNow.misassignmentReturns.find(entry => entry.requestId === record.requestId)
        const failed = {
          ...recNow, status: 'awaiting-user', targetIssueKey: newRef.key, updatedAt: nowIso,
          userDecision: { kind: 'create-receipt-unverified', reason: '已创建工单 ' + newRef.key + ' 但回读不可用或未处于 OPEN；不重复写，请核实目标仓。' },
          externalWrites: { ...(recNow.externalWrites ?? {}), create: { ...(recNow.externalWrites?.create ?? {}), status: 'created-unverified', issueKey: newRef.key, targetRepoKey: targetFullKey, attemptedAt: nowIso, error: 'create-readback-unverified' } },
          operations: [...operations, { operation: 'create', status: 'receipt-unknown', code: 'MISASSIGNMENT_CREATE_RECEIPT_UNKNOWN', reason: '建单回读不可用，不重复写，交用户核实。' }],
          preWriteProofs: [...(recNow.preWriteProofs ?? []), makeProof('create-unverified', guard, { target: evaluatePolicySummary(guard.policyNow, policyTarget(targetFullKey, targetIssueKeyForPolicy)) })],
        }
        planNow.misassignmentReturns = planNow.misassignmentReturns.map(entry => entry.requestId === record.requestId ? failed : entry)
        applyPlanWrite(guard, planNow, [], { phase: 'create-unverified', requestId: record.requestId })
        record = failed
        userDecisions.push({ requestId: record.requestId, issueKey: record.issueKey, kind: 'create-receipt-unverified', reason: record.userDecision.reason })
        returns.push(structuredClone(record))
        continue
      }
      newIssue = readNew
      createdHere = true
      targetItemKey = newRef.key
      isCrossRepo = true
      const guardReceipt = assertFreshRolePlan(currentPlanJson, 'after-create-receipt')
      const receiptPlan = structuredClone(guardReceipt.rootNow.plan)
      const receiptRec = receiptPlan.misassignmentReturns.find(entry => entry.requestId === record.requestId)
      receiptRec.status = 'write-in-progress'
      receiptRec.targetIssueKey = newRef.key
      receiptRec.externalWrites = { ...(receiptRec.externalWrites ?? {}), create: { ...(receiptRec.externalWrites?.create ?? {}), status: 'confirmed', issueKey: newRef.key, targetRepoKey: targetFullKey, url: newIssue.url ?? newRef.url, title: newIssue.title ?? null, confirmedAt: nowIso } }
      operations.push({ operation: 'create', status: 'applied', code: null, reason: '已在 ' + targetFullKey + ' 创建承接工单 ' + targetItemKey + '。' })
      receiptRec.operations = structuredClone(operations)
      receiptRec.preWriteProofs = [...(receiptRec.preWriteProofs ?? []), makeProof('after-create-receipt', guardReceipt, { target: evaluatePolicySummary(guardReceipt.policyNow, policyTarget(targetFullKey, targetIssueKeyForPolicy)) })]
      receiptRec.updatedAt = nowIso
      applyPlanWrite(guardReceipt, receiptPlan, [], { phase: 'create-confirmed', requestId: record.requestId })
      record = receiptRec
    } else {
      operations.push({ operation: 'create', status: 'denied', code: permissions.create.code, reason: permissions.create.reason })
      if (closeOriginal) operations.push({ operation: 'close', status: 'skipped', code: 'MISASSIGNMENT_CLOSE_WITHOUT_TARGET', reason: '跨仓承接工单尚未建立，关闭原单会丢单，已跳过。' })
      const guardPartial = assertFreshRolePlan(currentPlanJson, 'partial-permission')
      const partialPlan = structuredClone(guardPartial.rootNow.plan)
      const partialRec = partialPlan.misassignmentReturns.find(entry => entry.requestId === record.requestId)
      const partialRecord = {
        ...partialRec, status: 'partial-permission', targetRepoKey: targetFullKey, targetIssueKey: null,
        resolution: structuredClone(resolution), permissions, scopeBasis: trustedBasis, operations: structuredClone(operations), updatedAt: nowIso,
        userDecision: { kind: 'create-authorization-required', reason: permissions.create.reason + ' 原单继续保持扣留，原仓不会重复执行。' },
        preWriteProofs: [...(partialRec.preWriteProofs ?? []), makeProof('partial-permission', guardPartial, { target: evaluatePolicySummary(guardPartial.policyNow, policyTarget(targetFullKey, targetIssueKeyForPolicy)), create: permissions.create })],
      }
      applyHoldToItem(itemByKey(partialPlan, itemKey), partialRecord, partialRecord.reason, nowIso)
      partialPlan.misassignmentReturns = partialPlan.misassignmentReturns.map(entry => entry.requestId === record.requestId ? partialRecord : entry)
      applyPlanWrite(guardPartial, partialPlan, [], { phase: 'partial-permission', requestId: record.requestId })
      record = partialRecord
      userDecisions.push({ requestId: record.requestId, issueKey: record.issueKey, kind: 'create-authorization-required', reason: record.userDecision.reason })
      returns.push(structuredClone(record))
      continue
    }

    // Persist the target item / child intake before any close of the original (migration applied).
    const guardMigrate = assertFreshRolePlan(currentPlanJson, 'before-migrate-persist')
    const migratePolicyFresh = evaluatePolicySummary(guardMigrate.policyNow, policyTarget(targetFullKey, targetIssueKeyForPolicy))
    const migrateRecheck = evaluateMigrationPermission({ text: userText, targetRepo, targetRepoKey: targetFullKey, policyForbidden: migratePolicyFresh.forbidden, policyMode: migratePolicyFresh.mode, policyAutoAllowed: migratePolicyFresh.autoAllowed })
    if (!migrateRecheck.allowed) throw new IssueIntakeError(migrateRecheck.code ?? 'MISASSIGNMENT_MIGRATE_AUTHORIZATION_REQUIRED', '写前复核发现策略不再允许迁移：' + migrateRecheck.reason)
    const migratedPlan = structuredClone(guardMigrate.rootNow.plan)
    const recBefore = migratedPlan.misassignmentReturns.find(entry => entry.requestId === record.requestId)
    const oldItem = itemByKey(migratedPlan, itemKey)
    const targetOwner = targetRepo.owner ?? null
    let children = []
    let targetFinalItem = null
    if (isCrossRepo) {
      const authorization = structuredClone(oldItem.authorization ?? null)
      const existingTargetItem = migratedPlan.items.find(entry => entry.key === targetItemKey)
      if (existingTargetItem && existingTargetItem.included !== false && existingTargetItem.key !== itemKey) {
        await awaitingUser('target-item-already-in-plan', '承接目标 ' + targetItemKey + ' 已在计划中，不能重复归属，交用户核实。')
        continue
      }
      const newItemData = {
        key: targetItemKey, repoKey: targetFullKey, owner: newRef.owner, repo: newRef.repo, number: newRef.number,
        role: 'child', summary: false, parentKey: rootRef.key, iterationKey: rootRef.key, relation: 'misassignment-reassignment',
        title: newIssue?.title ?? item.title ?? ('承接 ' + item.key), state: newIssue?.state ?? 'OPEN', url: newIssue?.url ?? newRef.url,
        included: true, readiness: { blockers: [], readyToStart: true }, missing: [], baseBlockers: [],
        dependencies: [], dependenciesMissing: [], dependencyConditions: [], dependencyDetails: [], dependencyBlockers: [], dependencyUnresolved: [],
        artifactRequirements: [], executableScope: 'ready', queue: { manualPriority: 0, unlockCount: 0, resume: false, ready: true, readyAt: nowIso },
        requirementRevision: oldItem.requirementRevision ?? 1, requirementDigest: oldItem.requirementDigest ?? null,
        ownerId: targetOwner?.id ?? null, ownerSessionId: targetOwner?.sessionId ?? null,
        startRequested: guardMigrate.rootNow.startIntent?.requested === true,
        reassignedFrom: item.key, reassignmentRequestId: recBefore.requestId, authorization,
      }
      if (existingTargetItem) Object.assign(existingTargetItem, newItemData)
      else migratedPlan.items.push(newItemData)
      targetFinalItem = existingTargetItem ?? newItemData
      applyHoldToItem(oldItem, recBefore, recBefore.reason, nowIso)
      oldItem.misassignmentHold.reassignedTo = targetItemKey
      oldItem.reassignment = { status: 'reassigned', requestId: recBefore.requestId, targetRepoKey: targetFullKey, targetIssueKey: targetItemKey, at: nowIso }
      children = [{ ref: newRef, issue: newIssue, item: targetFinalItem, parentKey: rootRef.key, requestId: recBefore.requestId, sourceIssueKey: itemKey, inheritedStart: guardMigrate.rootNow.startIntent?.requested === true, startSource: guardMigrate.rootNow.startIntent?.source ?? null }]
    } else {
      clearHoldFromItem(oldItem, recBefore.requestId, recBefore.reason, nowIso)
      oldItem.ownerId = targetOwner?.id ?? oldItem.ownerId ?? null
      oldItem.assignedOwnerSessionId = targetOwner?.sessionId ?? null
      oldItem.reassignment = { status: 'reassigned', mode: 'reassign-current-owner', requestId: recBefore.requestId, targetRepoKey: targetFullKey, targetIssueKey: targetItemKey, reason: resolution.reason, at: nowIso }
    }
    const migratedRecord = {
      ...recBefore, status: 'write-in-progress', targetRepoKey: targetFullKey, targetIssueKey: targetItemKey,
      resolution: structuredClone(resolution), permissions, scopeBasis: trustedBasis, operations: structuredClone(operations),
      updatedAt: nowIso, userDecision: null, handoff: recBefore.handoff ?? null,
      preWriteProofs: [...(recBefore.preWriteProofs ?? []), makeProof('migrate-persist', guardMigrate, { target: migratePolicyFresh, migration: { allowed: true, source: migrateRecheck.source, reason: migrateRecheck.reason } })],
    }
    if (Array.isArray(migratedPlan.participants) && isCrossRepo) {
      const participant = migratedPlan.participants.find(entry => entry.repoKey === targetFullKey)
      if (participant && !participant.issueKeys.includes(targetItemKey)) participant.issueKeys = [...(participant.issueKeys ?? []), targetItemKey]
    }
    migratedPlan.misassignmentReturns = migratedPlan.misassignmentReturns.map(entry => entry.requestId === record.requestId ? migratedRecord : entry)
    applyPlanWrite(guardMigrate, migratedPlan, children, { phase: 'migrate-persist', requestId: record.requestId, targetIssueKey: targetItemKey })
    record = migratedRecord

    const persistCloseUnknown = async (message, errorText) => {
      const guard = assertFreshRolePlan(currentPlanJson, 'close-receipt-unknown')
      const planNow = structuredClone(guard.rootNow.plan)
      const recNow = planNow.misassignmentReturns.find(entry => entry.requestId === record.requestId)
      const failed = {
        ...recNow, status: 'awaiting-user', updatedAt: nowIso,
        userDecision: { kind: 'close-receipt-unknown', reason: message },
        externalWrites: { ...(recNow.externalWrites ?? {}), close: { ...(recNow.externalWrites?.close ?? {}), status: 'receipt-unknown', attemptedAt: nowIso, error: errorText ?? null } },
        operations: [...operations, { operation: 'close', status: 'receipt-unknown', code: 'MISASSIGNMENT_CLOSE_RECEIPT_UNKNOWN', reason: message }],
        preWriteProofs: [...(recNow.preWriteProofs ?? []), makeProof('close-receipt-unknown', guard, { original: evaluatePolicySummary(guard.policyNow, policyTarget(item.repoKey, itemKey)) })],
      }
      planNow.misassignmentReturns = planNow.misassignmentReturns.map(entry => entry.requestId === record.requestId ? failed : entry)
      applyPlanWrite(guard, planNow, [], { phase: 'close-receipt-unknown', requestId: record.requestId })
      record = failed
      userDecisions.push({ requestId: record.requestId, issueKey: record.issueKey, kind: 'close-receipt-unknown', reason: message })
      returns.push(structuredClone(record))
    }

    let closeOp = null
    if (closeOriginal) {
      if (targetItemKey === itemKey) {
        closeOp = { operation: 'close', status: 'skipped', code: 'MISASSIGNMENT_CLOSE_TARGET_SELF', reason: '同仓接手仍执行原单，关闭原单会阻断正确负责人执行，已跳过。' }
      } else if (!permissions.close.allowed) {
        closeOp = { operation: 'close', status: 'denied', code: permissions.close.code, reason: permissions.close.reason }
      } else {
        let closeBefore = null
        try { closeBefore = await readIssue({ ref: itemRef, env, ghPath, exec }) } catch { closeBefore = null }
        if (closeBefore?.state === 'CLOSED') {
          closeOp = { operation: 'close', status: 'external-closed', code: null, reason: '写前读取原单已为关闭状态，未重复调用关单；原仓扣留保持防重。' }
        } else {
          const guardClose = assertFreshRolePlan(currentPlanJson, 'before-close')
          const originalPolicyFresh = evaluatePolicySummary(guardClose.policyNow, policyTarget(item.repoKey, itemKey))
          const closeEvalFresh = originalPolicyFresh.forbidden
            ? { allowed: false, code: 'MISASSIGNMENT_CLOSE_FORBIDDEN', reason: '原仓动作策略明确禁止关闭操作（禁止优先），关闭被拒绝。' }
            : evaluateClosePermission({ text: userText, itemKey, number: item.number, itemRepoKey: item.repoKey, policyForbidden: false })
          if (originalPolicyFresh.forbidden || !closeEvalFresh.allowed) {
            closeOp = { operation: 'close', status: 'denied', code: closeEvalFresh.code, reason: '写前复核策略：' + closeEvalFresh.reason }
            recordCloseDeniedProof = makeProof('before-close', guardClose, { original: originalPolicyFresh, close: { allowed: false, code: closeEvalFresh.code, reason: closeEvalFresh.reason } })
          } else {
            const intentPlan = structuredClone(guardClose.rootNow.plan)
            const recC = intentPlan.misassignmentReturns.find(entry => entry.requestId === record.requestId)
            recC.status = 'write-in-progress'
            recC.updatedAt = nowIso
            recC.externalWrites = { ...(recC.externalWrites ?? {}), close: { intentId: 'misclose-' + record.requestId, status: 'intent-recorded', at: nowIso, originalIssueKey: itemKey, repoKey: item.repoKey } }
            recC.preWriteProofs = [...(recC.preWriteProofs ?? []), makeProof('before-close', guardClose, { original: originalPolicyFresh, close: { allowed: true, reason: closeEvalFresh.reason } })]
            applyPlanWrite(guardClose, intentPlan, [], { phase: 'close-intent', requestId: record.requestId })
            record = recC
            let closeError = null
            try {
              await issueCloser({ ref: itemRef, repo: findRepoByKey(space, item.repoKey), space, exec, env, ghPath })
            } catch (error) { closeError = error }
            if (closeError) {
              const preWrite = closeError?.preWrite === true || closeError?.code === 'AUTH_ROUTE_UNSUPPORTED'
              if (preWrite) {
                closeOp = { operation: 'close', status: 'denied', code: 'MISASSIGNMENT_CLOSE_PRE_WRITE_REJECTED', reason: '关单在写入前被拒绝（' + (closeError.message ?? closeError) + '），未执行外部关闭。' }
                pendingClosePreWrite = String(closeError?.message ?? closeError)
              } else {
                await persistCloseUnknown('外部关单回执不明（' + (closeError.message ?? closeError) + '）；不重复写，承接项已保留，请核实原单关闭状态。', String(closeError?.message ?? closeError))
                continue
              }
            } else {
              let readBack = null
              try { readBack = await readIssue({ ref: itemRef, env, ghPath, exec }) } catch { readBack = null }
              if (readBack?.state === 'CLOSED') {
                closeOp = { operation: 'close', status: 'applied', code: null, reason: '原单已按用户明确授权关闭并经 readIssue 复核。' }
                pendingCloseConfirmed = { closedAt: readBack.closedAt ?? nowIso }
              } else {
                await persistCloseUnknown('关单调用后回读原单仍未关闭（回执不明）；不重复写，承接项已保留，请核实原单状态。', 'close-readback-not-closed')
                continue
              }
            }
          }
        }
      }
    } else {
      closeOp = { operation: 'close', status: 'not-requested', reason: '未请求关闭原单。' }
    }
    const guardRecompute = assertFreshRolePlan(currentPlanJson, 'before-final-recompute')
    let finalPlan = structuredClone(guardRecompute.rootNow.plan)
    finalPlan = await recomputePlan({ space, plan: finalPlan, only: [...new Set([itemKey, targetItemKey])], readIssue, env, ghPath, exec, now: new Date(nowIso) })
    const guardFinal = assertFreshRolePlan(currentPlanJson, 'final-persist')
    const recFinalBefore = finalPlan.misassignmentReturns.find(entry => entry.requestId === record.requestId)
    const finalOperations = [...operations, closeOp]
    const finalExternalWrites = { ...(recFinalBefore.externalWrites ?? {}) }
    if (pendingCloseConfirmed) finalExternalWrites.close = { ...(finalExternalWrites.close ?? {}), status: 'confirmed', confirmedAt: nowIso, closedAt: pendingCloseConfirmed.closedAt }
    else if (pendingClosePreWrite) finalExternalWrites.close = { ...(finalExternalWrites.close ?? {}), status: 'rejected-pre-write', error: pendingClosePreWrite, rejectedAt: nowIso }
    const finalPolicyProof = {
      target: evaluatePolicySummary(guardFinal.policyNow, policyTarget(targetFullKey, targetIssueKeyForPolicy)),
      original: evaluatePolicySummary(guardFinal.policyNow, policyTarget(item.repoKey, itemKey)),
    }
    const finalRecord = {
      ...recFinalBefore, status: 'reassigned', targetRepoKey: targetFullKey, targetIssueKey: targetItemKey,
      resolution: structuredClone(resolution), permissions, scopeBasis: trustedBasis, operations: finalOperations,
      externalWrites: finalExternalWrites, updatedAt: nowIso, userDecision: null, handoff: recFinalBefore.handoff ?? null,
      preWriteProofs: [...(recFinalBefore.preWriteProofs ?? []), ...(recordCloseDeniedProof ? [recordCloseDeniedProof] : []), makeProof('final-persist', guardFinal, finalPolicyProof)],
    }
    const oldFinal = finalPlan.items.find(entry => entry.key === itemKey)
    if (oldFinal) {
      if (isCrossRepo) {
        applyHoldToItem(oldFinal, finalRecord, finalRecord.reason, nowIso)
        oldFinal.misassignmentHold.reassignedTo = targetItemKey
        oldFinal.reassignment = { status: 'reassigned', requestId: finalRecord.requestId, targetRepoKey: targetFullKey, targetIssueKey: targetItemKey, at: nowIso }
        if (closeOp.status === 'applied' || closeOp.status === 'external-closed') oldFinal.state = 'CLOSED'
      } else {
        clearHoldFromItem(oldFinal, finalRecord.requestId, finalRecord.reason, nowIso)
        oldFinal.ownerId = targetOwner?.id ?? oldFinal.ownerId ?? null
        oldFinal.assignedOwnerSessionId = targetOwner?.sessionId ?? null
        oldFinal.reassignment = { status: 'reassigned', mode: 'reassign-current-owner', requestId: finalRecord.requestId, targetRepoKey: targetFullKey, targetIssueKey: targetItemKey, reason: resolution.reason, at: nowIso }
      }
    }
    if (isCrossRepo) {
      const targetNow = finalPlan.items.find(entry => entry.key === targetItemKey)
      if (targetNow) {
        targetNow.ownerId = targetOwner?.id ?? targetNow.ownerId ?? null
        targetNow.assignedOwnerSessionId = targetOwner?.sessionId ?? null
        if (guardFinal.rootNow.startIntent?.requested === true && targetNow.startRequested === undefined) targetNow.startRequested = true
      }
    }
    finalPlan.misassignmentReturns = finalPlan.misassignmentReturns.map(entry => entry.requestId === record.requestId ? finalRecord : entry)
    applyPlanWrite(guardFinal, finalPlan, [], { phase: 'reassigned', requestId: record.requestId, targetIssueKey: targetItemKey })
    record = finalRecord

    const needHandoff = isCrossRepo || !record.handoff?.delivered
    if (consult && typeof consult.submitConsultation === 'function' && needHandoff) {
      const consultId = 'misassign-ho-' + createHash('sha256').update(record.requestId + '|' + targetFullKey + '|' + targetItemKey).digest('hex').slice(0, 24)
      const question = [
        '【Hive 错派退回重新分配接手通知 ' + record.requestId + '】',
        '原单：' + record.issueKey,
        '错派退回理由：' + record.reason,
        '主管核实结论：' + resolution.reason,
        '承接工单（请在本仓原范围内接手执行）：' + targetItemKey,
        isCrossRepo ? '注意：原仓工单 ' + record.issueKey + ' 已在原仓计划扣留不再执行，你接手的是 ' + targetItemKey + '，范围与验收沿用原单，未新增业务范围。' : '请按该仓现任负责人身份在原范围内继续处理 ' + item.key + '，不要重复派发已有执行。',
      ].join('\n')
      try {
        const handoffOutcome = await consult.submitConsultation({
          spaceId: space.id, repository: targetRepo.workspaceId ?? targetFullKey, consultId,
          fromSessionId: sessionId, fromLabel: '空间主管', ticket: targetItemKey, coordinator: true, question,
        })
        record = { ...record, handoff: { consultId, delivered: handoffOutcome?.delivered === true, ownerSessionId: handoffOutcome?.ownerSessionId ?? targetOwner?.sessionId ?? null, duplicate: handoffOutcome?.duplicate === true, at: nowIso } }
      } catch (error) {
        record = { ...record, handoff: { consultId, delivered: false, error: String(error?.message ?? error), at: nowIso } }
      }
      const guardHandoff = assertFreshRolePlan(currentPlanJson, 'handoff-receipt')
      const handoffPlan = structuredClone(guardHandoff.rootNow.plan)
      const recHandoff = handoffPlan.misassignmentReturns.find(entry => entry.requestId === record.requestId) ?? record
      const updatedRecord = {
        ...recHandoff, handoff: record.handoff,
        preWriteProofs: [...(record.preWriteProofs ?? []), makeProof('handoff-receipt', guardHandoff, { target: evaluatePolicySummary(guardHandoff.policyNow, policyTarget(targetFullKey, targetIssueKeyForPolicy)) })],
      }
      handoffPlan.misassignmentReturns = handoffPlan.misassignmentReturns.map(entry => entry.requestId === record.requestId ? updatedRecord : entry)
      applyPlanWrite(guardHandoff, handoffPlan, [], { phase: 'handoff-delivery', requestId: record.requestId, delivered: record.handoff.delivered })
      record = updatedRecord
    }
    returns.push(structuredClone(record))
  }

  return {
    reference: rootRef.key, action: mode, changed: true, returns, userDecisions, resumed, alreadyActive,
    summary: baseSummary(returns),
  }
}

export function renderMisassignmentReassignment(value) {
  if (!value) return '错派退回重分配无可显示结果。'
  const lines = ['错派退回重分配 ' + (value.reference ?? '') + '（' + (value.action ?? '') + '）']
  for (const record of value.returns ?? []) {
    lines.push('• ' + record.status + ' · 原单 ' + record.issueKey + ' · 错派理由：' + record.reason + ' · 承接目标：' + (record.targetIssueKey ?? '待定'))
    for (const [kind, perm] of Object.entries(record.permissions ?? {})) {
      if (perm?.requested) lines.push('  核权 ' + kind + '：' + (perm.allowed ? '允许' : '未允许') + ' — ' + (perm.reason ?? ''))
    }
    if (record.userDecision) lines.push('  交用户：' + record.userDecision.reason)
    if (record.handoff) lines.push('  接手通知：' + (record.handoff.delivered ? '已投递' : '未确认投递') + (record.handoff.ownerSessionId ? '（会话 ' + record.handoff.ownerSessionId + '）' : ''))
  }
  if (value.resumed?.length) lines.push('撤销退回后恢复：' + value.resumed.join('、'))
  if (value.alreadyActive?.length) lines.push('已有执行未重复派发：' + value.alreadyActive.join('、'))
  return lines.join('\n')
}
