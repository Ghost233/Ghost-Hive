import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export class OfflineWorkError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'OfflineWorkError'
    this.code = code
  }
}

/**
 * Actions Ghost Hive can take while GitHub is offline. Local actions touch only
 * the registered worktree and persisted local evidence; everything that reads or
 * writes GitHub (or needs a remote proof) waits. Unknown actions are treated as
 * remote, so a missing classification can never unlock a remote write.
 */
export const LOCAL_OFFLINE_ACTIONS = Object.freeze([
  'local-modify',
  'local-test',
  'local-review',
  'local-commit',
  'local-read-receipts',
])

export function classifyOfflineAction(action) {
  const name = typeof action === 'string' ? action.trim() : ''
  if (LOCAL_OFFLINE_ACTIONS.includes(name)) {
    return { action: name, kind: 'local', waitsForGithub: false, reason: '本地修改、测试、审查与提交只使用工作树和本地证据，不读取 GitHub。' }
  }
  return {
    action: name || 'unknown',
    kind: 'remote',
    waitsForGithub: true,
    reason: name ? `操作 ${name} 依赖 GitHub 远端或远端证明，离线时等待。` : '未知操作按依赖远端处理，离线时等待。',
  }
}

/**
 * Decide whether one action may run during an offline episode. Only local work
 * is allowed; remote writes, new takeovers and remote-proof reads wait until a
 * reconnect reconciliation has run.
 */
const REMOTE_BLOCKING_STATES = new Set(['offline', 'waiting-remote', 'user-decision', 'reconciled-wait'])

export function gateOfflineAction(episode, action) {
  const classified = classifyOfflineAction(action)
  const offline = REMOTE_BLOCKING_STATES.has(episode?.state)
  if (offline && classified.waitsForGithub) {
    return { ...classified, allowed: false, state: 'waiting-remote', detail: 'GitHub 离线：远端变更、接管及依赖远端证明的操作等待重连；本地工作不受影响。' }
  }
  return { ...classified, allowed: true, state: offline ? 'offline-local' : 'online' }
}

const TRANSPORT_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'])
const TRANSPORT_PATTERNS = [
  /could not resolve host/i,
  /no such host/i,
  /temporary failure in name resolution/i,
  /network is unreachable/i,
  /connection (?:refused|reset|timed out)/i,
  /dial tcp/i,
  /tls handshake timeout/i,
  /proxyconnect/i,
  /error connecting to github\.com/i,
  /failed to connect to github\.com/i,
]
const AUTH_PATTERNS = [
  /authentication failed/i,
  /bad credentials/i,
  /not logged in/i,
  /http 401/i,
  /http 403/i,
  /gh auth/i,
  /permission denied/i,
]

/**
 * Classify a GitHub read/write failure as a transport outage, an auth problem
 * or unknown. Only 'unavailable' means offline work may continue; auth problems
 * and unknown failures are never silently treated as an outage.
 */
export function classifyGithubFailure(error) {
  const declared = error?.githubState
  if (declared === 'unavailable' || declared === 'auth' || declared === 'unknown') return declared
  const code = typeof error?.code === 'string' ? error.code : ''
  const text = [error?.message, error?.stderr].filter(value => typeof value === 'string').join('\n')
  if (TRANSPORT_CODES.has(code) || TRANSPORT_PATTERNS.some(pattern => pattern.test(text))) return 'unavailable'
  if (AUTH_PATTERNS.some(pattern => pattern.test(text))) return 'auth'
  return 'unknown'
}

export function isGithubUnavailable(error) {
  return classifyGithubFailure(error) === 'unavailable'
}

function digestJson(value) {
  return 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** Stable digest of the requirement text saved at offline start. */
export function requirementDigest(issue) {
  const title = typeof issue?.title === 'string' ? issue.title.trim() : ''
  const body = typeof issue?.body === 'string' ? issue.body : typeof issue?.bodyExcerpt === 'string' ? issue.bodyExcerpt : ''
  return digestJson({ title, body })
}

/**
 * The authorization facts a reconnect must re-check: start intent, scope,
 * hold, queue hold and issue state. A changed fingerprint is handed to the
 * user instead of being auto-advanced.
 */
export function authorizationSnapshot(record) {
  return {
    startRequested: record?.startIntent?.requested === true,
    startRequestedAt: record?.startIntent?.requestedAt ?? null,
    scopeState: record?.scope?.state ?? null,
    hold: record?.hold?.active === true ? String(record.hold.reason ?? 'held') : null,
    queueHold: record?.queue?.hold ?? null,
    issueState: record?.issueState ?? null,
  }
}

export function authorizationFingerprint(record) {
  return digestJson(authorizationSnapshot(record))
}

async function git(exec, cwd, args) {
  try {
    const result = await exec('git', ['-C', cwd, ...args], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 })
    return { ok: true, code: 0, stdout: String(result?.stdout ?? '') }
  } catch (error) {
    return { ok: false, code: typeof error?.code === 'number' ? error.code : null, stdout: String(error?.stdout ?? '') }
  }
}

/** Read-only facts of a registered worktree: branch, HEAD and uncommitted files. */
export async function readWorktreeFacts({ exec = execFileAsync, worktreePath }) {
  const base = { path: typeof worktreePath === 'string' ? worktreePath : null, available: false, branch: null, head: null, uncommitted: [], conflicts: [] }
  if (typeof worktreePath !== 'string' || worktreePath.trim() === '') return { ...base, conflicts: ['未登记工作树路径。'] }
  let real
  try { real = fs.realpathSync(worktreePath) } catch { return { ...base, conflicts: ['工作树不存在。'] } }
  const head = await git(exec, real, ['rev-parse', 'HEAD'])
  if (!head.ok) return { ...base, path: real, conflicts: ['无法读取工作树 HEAD。'] }
  const branch = await git(exec, real, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const status = await git(exec, real, ['status', '--porcelain=v1', '--untracked-files=all'])
  const uncommitted = status.ok
    ? status.stdout.split('\n').filter(Boolean).map(line => ({ code: line.slice(0, 2), path: line.slice(3) }))
    : []
  return {
    path: real,
    available: true,
    branch: branch.ok ? branch.stdout.trim() : null,
    head: head.stdout.trim(),
    uncommitted,
    conflicts: status.ok ? [] : ['无法读取工作树状态。'],
  }
}

/**
 * Context completeness for offline continuation: trusted takeover, explicit
 * start intent, open issue, a bound execution session and its registered
 * worktree on the recorded branch. Anything missing waits for GitHub or user.
 */
export function assessOfflineContext({ intake, execution, review = null, worktree = null }) {
  const missing = []
  if (!intake) missing.push('intake-record')
  else {
    if (intake.takeover?.state !== 'taken-over') missing.push('trusted-takeover')
    if (intake.startIntent?.requested !== true) missing.push('start-intent')
    if (intake.issueState === 'CLOSED') missing.push('issue-open')
  }
  if (!execution) missing.push('execution-record')
  else {
    if (!execution.sessionId) missing.push('execution-session')
    if (!execution.worktreePath) missing.push('worktree-path')
    if (!execution.branch) missing.push('worktree-branch')
  }
  if (review && !review.currentCandidate?.commit) missing.push('review-candidate')
  if (worktree) {
    if (worktree.available !== true) missing.push('worktree-readable')
    else if (execution?.branch && worktree.branch !== execution.branch) missing.push('worktree-branch-mismatch')
  } else if (execution?.worktreePath) {
    missing.push('worktree-readable')
  }
  return { complete: missing.length === 0, missing }
}

const RECEIPT_STATE = new Map([
  ['accepted', 'succeeded'], ['observed', 'succeeded'], ['succeeded', 'succeeded'],
  ['merged', 'succeeded'], ['closed', 'succeeded'], ['created', 'succeeded'],
  ['requested', 'pending'], ['pending', 'pending'],
  ['rejected', 'failed'], ['failed', 'failed'],
  ['unknown', 'unknown'], ['error', 'unknown'],
])

/** Normalize saved remote receipts without ever turning an unknown into success. */
export function normalizeReceipts(receipts) {
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(receipts) ? receipts : []) {
    if (!item || typeof item.id !== 'string' || item.id.trim() === '' || seen.has(item.id)) continue
    seen.add(item.id)
    out.push({ id: item.id, kind: typeof item.kind === 'string' ? item.kind : 'remote', state: RECEIPT_STATE.get(item.state) ?? 'unknown', detail: item.detail ?? null })
  }
  return out
}

/** Saved native delivery receipts of one execution record. */
export function receiptsFromExecution(record) {
  return (Array.isArray(record?.deliveries) ? record.deliveries : []).map(delivery => ({
    id: 'delivery:' + delivery.id,
    kind: 'native-delivery',
    state: delivery.status,
    detail: { sessionId: delivery.sessionId ?? null, userSeq: delivery.userSeq ?? null, endSeq: delivery.endSeq ?? null },
  }))
}

/**
 * Open one durable offline episode for an already-authorized, context-complete
 * task. Incomplete or unauthorized work is never registered as continued: it
 * returns waiting-remote with the missing facts instead.
 */
export function beginOfflineWork({ store, intake, execution, review = null, worktree, receipts = [], reason = 'github-unavailable', now = new Date().toISOString() }) {
  if (!store || typeof store.getByIssue !== 'function' || typeof store.begin !== 'function') {
    throw new OfflineWorkError('OFFLINE_STORE_REQUIRED', '离线工作入口需要离线登记存储。')
  }
  const repoKey = intake?.repoKey ?? execution?.repoKey ?? null
  const number = intake?.number ?? execution?.number ?? null
  const issueKey = repoKey && Number.isSafeInteger(number) ? `${repoKey}#${number}` : null
  if (!issueKey) return { started: false, state: 'waiting-remote', issueKey: null, missing: ['issue-identity'], reason: '没有完整工单身份，不能登记离线工作。' }
  const existing = store.getByIssue(repoKey, number)
  if (existing) return { started: false, reused: true, episode: existing, state: existing.state }
  const context = assessOfflineContext({ intake, execution, review, worktree })
  if (!context.complete) {
    return { started: false, state: 'waiting-remote', issueKey, missing: context.missing, reason: '只有已授权且上下文完整的存量任务可以离线继续；未就绪：' + context.missing.join('、') + '。' }
  }
  const episode = store.begin({
    spaceId: intake?.spaceId ?? execution?.spaceId,
    repoKey,
    number,
    issueKey,
    url: intake?.url ?? null,
    authorization: { fingerprint: authorizationFingerprint(intake), snapshot: authorizationSnapshot(intake) },
    requirement: { digest: requirementDigest(intake), title: intake?.title ?? null, updatedAt: intake?.updatedAt ?? null },
    worktree: { path: worktree.path, branch: worktree.branch, baseCommit: execution?.baseCommit ?? null, head: worktree.head, sessionId: execution?.sessionId ?? null },
    review: review ? { id: review.id ?? null, candidate: review.currentCandidate?.commit ?? null, status: review.status ?? null } : null,
    receipts: normalizeReceipts(receipts),
    reason,
    now,
  })
  return { started: true, episode, state: episode.state }
}

/**
 * Reconnect reconciliation, strictly read-only: compare the saved requirement,
 * authorization, local commits and receipts with what is readable now.
 * Already-succeeded actions are reported as succeeded and never resent;
 * unknown outcomes stay pending verification; changed requirements or
 * authorization are handed to the current user. Nothing is auto-advanced.
 */
export function reconcileReconnect({ episode, remote, local, intake, receipts = [], now = new Date().toISOString() }) {
  const report = {
    at: now,
    state: 'reconciled',
    requirement: null,
    authorization: null,
    commits: null,
    alreadySucceeded: [],
    pendingVerification: [],
    resendCandidates: [],
    userDecisions: [],
    notes: [],
  }
  if (!episode) return { ...report, state: 'none', notes: ['没有该工单的离线登记。'] }
  if (remote?.available !== true || !remote?.issue) {
    return { ...report, state: 'offline', notes: ['GitHub 仍不可达：保持本地工作，不做任何远端写入与接管。', ...(remote?.error ? [String(remote.error).slice(0, 300)] : [])] }
  }
  const issue = remote.issue
  const currentDigest = requirementDigest(issue)
  const savedDigest = episode.requirement?.digest ?? null
  report.requirement = { saved: savedDigest, current: currentDigest, changed: currentDigest !== savedDigest, title: issue.title ?? null, state: issue.state ?? null }
  if (report.requirement.changed) {
    report.userDecisions.push({ kind: 'requirement-changed', detail: '工单标题或正文与离线前保存的上下文不同；是否按新需求继续由当前用户决定，不自动推进。' })
  }
  const snapshot = authorizationSnapshot(intake)
  const fingerprint = authorizationFingerprint(intake)
  report.authorization = { saved: episode.authorization?.fingerprint ?? null, current: fingerprint, changed: fingerprint !== (episode.authorization?.fingerprint ?? null), snapshot }
  if (report.authorization.changed) {
    report.userDecisions.push({ kind: 'authorization-changed', detail: '开工意图、范围、暂缓或工单状态已变化；授权变化交当前用户，不自动推进。' })
  }
  if (String(issue.state ?? '').toUpperCase() === 'CLOSED' || intake?.issueState === 'CLOSED') {
    report.userDecisions.push({ kind: 'issue-closed', detail: '工单已关闭；本地工作保留，后续动作由当前用户决定。' })
  }
  if (local?.available !== true) {
    report.commits = { readable: false }
    report.notes.push('本地工作树不可读：不能核对提交，保持等待。')
  } else {
    const recorded = episode.worktree?.head ?? null
    report.commits = {
      readable: true,
      recordedHead: recorded,
      currentHead: local.head,
      branch: local.branch,
      uncommitted: local.uncommitted ?? [],
      advanced: recorded !== null && local.head !== recorded,
    }
    const savedPath = episode.worktree?.path
    let samePath = Boolean(savedPath && local.path === savedPath)
    if (!samePath && savedPath && local.path) {
      try { samePath = fs.realpathSync(local.path) === fs.realpathSync(savedPath) } catch { /* unreadable path remains a mismatch */ }
    }
    if (!samePath || local.branch !== episode.worktree?.branch) {
      const detail = `工作树路径或分支 ${local.branch ?? '（detached）'} 与离线登记不一致；保持本地现场，待用户核对。`
      report.userDecisions.push({ kind: 'worktree-mismatch', detail })
      report.notes.push(detail)
    }
  }
  const current = new Map(normalizeReceipts(receipts).map(item => [item.id, item]))
  for (const saved of episode.receipts ?? []) {
    const observed = current.get(saved.id) ?? null
    const state = observed?.state ?? saved.state
    if (state === 'succeeded') report.alreadySucceeded.push({ id: saved.id, kind: saved.kind, state, source: observed ? 'current' : 'saved' })
    else if (state === 'unknown' || state === 'pending') report.pendingVerification.push({ id: saved.id, kind: saved.kind, state, detail: '结果未知不等于完成；等待只读核对或原生回执，不重发。' })
    else report.resendCandidates.push({ id: saved.id, kind: saved.kind, state, detail: '上次未成功；是否重试仍需调用方或当前用户决定。' })
    current.delete(saved.id)
  }
  for (const item of current.values()) {
    if (item.state === 'succeeded') report.alreadySucceeded.push({ ...item, source: 'current', discovered: true })
    else if (item.state === 'unknown' || item.state === 'pending') report.pendingVerification.push({ ...item, discovered: true })
    else report.resendCandidates.push({ ...item, discovered: true })
  }
  if (report.userDecisions.length > 0) report.state = 'user-decision'
  else if (report.pendingVerification.length > 0 || report.commits?.readable === false) report.state = 'wait'
  else report.state = 'ready'
  return report
}

/** Episode states that block remote-dependent actions. */
export function remoteActionBlocked(episodeState) {
  return REMOTE_BLOCKING_STATES.has(episodeState)
}

/**
 * Interpret one reconciliation report into what remote-dependent consumers may
 * do next. ready clears the offline gate; any change, unknown or unreadable
 * fact keeps waiting; nothing here ever resends or auto-advances.
 */
export function reconcileOutcome(report) {
  const state = report?.state ?? 'unknown'
  const requirementChanged = report?.requirement?.changed === true
  const authorizationChanged = report?.authorization?.changed === true
  const issueClosed = (report?.userDecisions ?? []).some(item => item.kind === 'issue-closed')
  const pending = Array.isArray(report?.pendingVerification) ? report.pendingVerification.length : 0
  const commitsUnreadable = report?.commits?.readable === false
  const blocked = requirementChanged || authorizationChanged || issueClosed || state === 'offline' || state === 'wait' || state === 'unknown' || state === 'user-decision' || commitsUnreadable
  const alreadySucceeded = Array.isArray(report?.alreadySucceeded) ? report.alreadySucceeded : []
  const noteParts = []
  if (alreadySucceeded.length > 0) noteParts.push('已知成功（不重发）：' + alreadySucceeded.map(item => item.id).join('、'))
  if (pending > 0) noteParts.push('待核实回执 ' + pending + ' 项（未知不等于完成）')
  if (requirementChanged) noteParts.push('需求已变化，交当前用户决定')
  if (authorizationChanged) noteParts.push('授权已变化，交当前用户决定')
  if (issueClosed) noteParts.push('工单已关闭，交当前用户决定')
  if ((report?.userDecisions ?? []).some(item => item.kind === 'worktree-mismatch')) noteParts.push('工作树路径或分支与登记不一致')
  const outcome = {
    state,
    blocked,
    requirementChanged,
    authorizationChanged,
    issueClosed,
    alreadySucceeded: alreadySucceeded.map(item => item.id),
    pendingVerification: pending,
    note: blocked ? ('离线未通过只读核对：' + noteParts.join('；')) : '只读核对一致：已进入连通恢复路径。',
  }
  return outcome
}
