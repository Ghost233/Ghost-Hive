// Current-candidate CI follow-up for Ghost Hive (#155).
//
// Observations are strictly model-free: they update the durable queue/wait ledger
// synchronously. Only a pending investigation of a REQUIRED check that failed on
// the current candidate becomes model work, and that work is handed to the unified
// capacity scheduler (never prompted from here). Old commits, unrelated checks,
// successes and duplicate observations can never wake an executor.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readHead } from '../async-git.js'
import { repoIdentityOf, requiredChecksFromProtection } from './github.js'

export class CiFollowUpError extends Error {
  constructor(code, message) { super(message); this.name = 'CiFollowUpError'; this.code = code }
}

const FAILURE_STATUSES = new Set(['failure', 'timed_out', 'startup_failure', 'action_required', 'error'])
const PENDING_STATUSES = new Set(['pending', 'queued', 'in_progress', 'requested', 'waiting', 'expected'])
const SUCCESS_STATUSES = new Set(['success', 'neutral', 'skipped'])

function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function cleanName(value) { return typeof value === 'string' && value.trim() !== '' ? value.trim() : null }
function shortSha(sha) { return typeof sha === 'string' && sha.length > 12 ? sha.slice(0, 12) : String(sha ?? '') }

export function normalizeCheckStatus(status) {
  const value = typeof status === 'string' ? status.toLowerCase() : ''
  if (SUCCESS_STATUSES.has(value)) return 'success'
  if (FAILURE_STATUSES.has(value)) return 'failure'
  if (PENDING_STATUSES.has(value)) return 'pending'
  return null
}

export function normalizeObservedChecks(checks) {
  if (!Array.isArray(checks)) throw new CiFollowUpError('CHECKS_INVALID', '检查结果必须是数组。')
  const result = []
  for (const item of checks) {
    if (!isObject(item)) throw new CiFollowUpError('CHECK_INVALID', '检查条目必须是对象。')
    const name = cleanName(item.name ?? item.context ?? item.checkName)
    if (!name) throw new CiFollowUpError('CHECK_NAME_REQUIRED', '检查条目缺少名称。')
    // GitHub check runs report status=COMPLETED plus a conclusion; status
    // contexts report state directly. Try each field independently so an
    // unrecognized lifecycle value falls through to the conclusion.
    const rawStatus = item.status ?? item.conclusion ?? item.state
    const status = normalizeCheckStatus(item.status) ?? normalizeCheckStatus(item.conclusion) ?? normalizeCheckStatus(item.state)
    if (!status) throw new CiFollowUpError('CHECK_STATUS_INVALID', '检查状态无法识别：' + name)
    result.push({
      name,
      status,
      rawStatus: String(rawStatus ?? ''),
      runId: item.runId ?? item.id ?? null,
      attempt: Number.isSafeInteger(item.attempt) ? item.attempt : null,
      candidateSha: cleanName(item.headSha ?? item.candidateSha ?? item.sha) ?? null,
      required: typeof item.required === 'boolean' ? item.required : null,
    })
  }
  return result
}

function activeWaitsOf(watch) {
  return Object.values(watch.waits).filter(wait => wait.state === 'active' && wait.candidateSha === watch.candidateSha)
}

function failedChecksOf(watch) {
  // A failure is wake-worthy only while that required check still has an active
  // wait on the current candidate. Once a rerun succeeds the wait is released;
  // a late/out-of-order failure observation or any check without a wait can
  // never re-open a wake or trigger dispatch.
  return watch.requiredChecks.filter(name => watch.checks[name]?.status === 'failure'
    && Object.values(watch.waits).some(wait => wait.state === 'active' && wait.candidateSha === watch.candidateSha && wait.checkName === name))
}

export function failureSignatureOf(watch) {
  const failed = failedChecksOf(watch)
  if (failed.length === 0) return null
  return failed.slice().sort().map(name => name + '#' + (watch.checks[name]?.generation ?? 0)).join(',')
}

function trimHistory(watch, limit = 80) {
  if (watch.history.length > limit) watch.history = watch.history.slice(-limit)
}
function archiveWake(watch, reason, now) {
  if (!watch.wake) return
  watch.history.push({ kind: 'wake-archive', reason, at: now, wake: structuredClone(watch.wake) })
  trimHistory(watch)
}

// Reconcile the single pending investigation with the current failed set. A
// newer failure while an investigation is still undelivered is folded into the
// same pending wake; after one was dispatched, a genuinely new failure gets a
// new stable key. A rerun success cancels an undelivered wake for the old set.
function reconcileWake(watch, now, archive = true) {
  const signature = failureSignatureOf(watch)
  let wake = watch.wake
  if (signature === null) {
    if (wake && wake.state === 'pending') {
      if (archive) archiveWake(watch, 'failure-cleared-before-dispatch', now)
      wake.state = 'cancelled'
      wake.cancelledAt = now
      wake.cancelReason = 'failure-cleared'
    }
    return wake
  }
  if (wake && wake.state === 'pending') {
    wake.signature = signature
    wake.failedChecks = failedChecksOf(watch)
    wake.updatedAt = now
    return wake
  }
  if (wake && (wake.state === 'dispatched') && wake.signature === signature) return wake
  if (watch.lastInvestigated?.signature === signature) return wake
  if (wake) { if (archive) archiveWake(watch, 'replaced-by-new-failure', now) }
  if (!Number.isSafeInteger(watch.nextWakeSeq)) watch.nextWakeSeq = 1
  const seq = watch.nextWakeSeq++
  watch.wake = {
    state: 'pending',
    wakeKey: 'ci-followup:' + watch.issueKey + ':' + shortSha(watch.candidateSha) + ':' + seq,
    candidateSha: watch.candidateSha,
    prNumber: watch.prNumber,
    signature,
    failedChecks: failedChecksOf(watch),
    createdAt: now,
    updatedAt: now,
    deliveryId: null,
    sessionId: null,
    receipt: null,
  }
  watch.history.push({ kind: 'wake-pending', at: now, wakeKey: watch.wake.wakeKey, signature, failedChecks: watch.wake.failedChecks })
  trimHistory(watch)
  return watch.wake
}

function stableDeliveryId(issueNumber, wakeKey) {
  const digest = createHash('sha256').update(wakeKey).digest('hex').slice(0, 16)
  return 'hive-ci-' + issueNumber + '-' + digest
}

export function buildCiInvestigationPrompt({ record, intake, classification, deliveryId }) {
  const ci = classification.ci ?? {}
  const failed = Array.isArray(ci.failedChecks) ? ci.failedChecks : []
  const waits = Array.isArray(ci.remainingChecks) ? ci.remainingChecks : []
  const lines = [
    '[HIVE-CI-FOLLOWUP issue=' + record.issueKey + ' delivery=' + deliveryId + ' worktree=' + (record.worktreePath ?? '') + ' branch=' + (record.branch ?? '') + ']',
    '关联 PR #' + (ci.prNumber ?? '?') + ' 的当前候选 ' + (ci.candidateSha ?? '') + ' 有必需检查失败：' + failed.join('、') + '。',
    `先用 hive_query_issue_progress 查询 ${record.issueKey}，比对 PR、候选提交、检查名与最近观察时间。未观测、过期或其他候选的结果不得当作通过。`,
    '若同一候选仍失败，请在当前有效执行现场实际排查，读取可用日志，定位原因并按权限修复、重跑或说明阻塞。',
    '仅在查明外部依赖仍阻塞本单且尚未登记等待时，立即用 hive_register_wait 的 condition 登记所缺结果、PR、提交、检查名和阻塞原因，保留登记时间。可自行修复、原因不明或已恢复时不要补登记。',
    '若已恢复，核实自己登记的具体等待条件是否满足。仅在满足时用 hive_register_wait 传原 condition、issueKey 和 resolveRegisteredAt 解除对应等待，保留其他阻塞。',
  ]
  if (waits.length > 0) lines.push('仍需等待的必需检查（成功只解除各自等待）：' + waits.join('、') + '。')
  lines.push('重跑成功只会解除对应检查的等待；其他必需检查或人工停止等阻塞继续生效。完成后按实际结果登记。')
  return lines.join('\n')
}

export function createCiFollowUpService(options = {}) {
  const { store, executionStore = null, executionPrStore = null, intakeStore = null, now = () => new Date().toISOString() } = options
  const readHeadCommit = typeof options.headCommitOf === 'function'
    ? options.headCommitOf
    : worktreePath => {
        if (typeof worktreePath !== 'string' || worktreePath === '') return null
        try {
          const head = execFileSync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().toLowerCase()
          return head === '' ? null : head
        } catch { return null }
      }
  const readHeadAsync = options.headCommitOf ?? readHead
  const readProtection = typeof options.readProtection === 'function' ? options.readProtection : null
  const canAct = typeof options.canAct === 'function' ? options.canAct : () => true
  const spaceLifecycle = typeof options.spaceLifecycle === 'function' ? options.spaceLifecycle : () => 'active'
  const latestCandidateOf = typeof options.latestCandidateOf === 'function' ? options.latestCandidateOf : null
  function latestPrCandidateSha(repoKey, number, watch = null) {
    if (!executionPrStore || typeof executionPrStore.list !== 'function') return null
    try {
      const rows = executionPrStore.list().filter(item => item && item.status === 'created'
        && typeof item.candidateCommit === 'string' && item.candidateCommit !== ''
        && ((item.repoKey === repoKey && item.number === number) || item.issueKey === repoKey + '#' + number)
        // A direct-final watch tracks its own release PR stream; an older,
        // unrelated execution PR record must not make that newer candidate stale.
        && (watch?.sourceKind !== 'direct-final-pr' || item.pr?.number === watch.prNumber))
      if (rows.length === 0) return null
      rows.sort((left, right) => String(left.updatedAt ?? left.createdAt ?? '').localeCompare(String(right.updatedAt ?? right.createdAt ?? '')))
      return rows.at(-1).candidateCommit
    } catch { return null }
  }
  function resolveCurrentHead(record, explicitHead) {
    if (explicitHead === null) return null
    if (typeof explicitHead === 'string' && explicitHead.trim() !== '') return explicitHead.trim().toLowerCase()
    return record?.worktreePath ? readHeadCommit(record.worktreePath) : null
  }
  function staleInfoOf(watch, record, explicitHead) {
    const currentHead = resolveCurrentHead(record, explicitHead)
    const current = typeof currentHead === 'string' ? currentHead.toLowerCase() : null
    const watched = String(watch.candidateSha).toLowerCase()
    if (current !== null && current !== watched) return { stale: true, reason: 'worktree-head-moved', currentHead: current, latestPrCandidateSha: latestPrCandidateSha(watch.repoKey, watch.number, watch) }
    const prCandidate = latestPrCandidateSha(watch.repoKey, watch.number, watch)
    if (typeof prCandidate === 'string' && prCandidate !== '' && prCandidate.toLowerCase() !== watched) return { stale: true, reason: 'pr-candidate-moved', currentHead: current, latestPrCandidateSha: prCandidate.toLowerCase() }
    if (latestCandidateOf) {
      try {
        const latest = latestCandidateOf(watch.repoKey, watch.number)
        if (typeof latest === 'string' && latest !== '' && latest.toLowerCase() !== watched) return { stale: true, reason: 'pr-candidate-moved', currentHead: current, latestPrCandidateSha: latest.toLowerCase() }
      } catch { /* optional fresh candidate source unavailable */ }
    }
    return { stale: false, currentHead: current, latestPrCandidateSha: prCandidate ?? null }
  }
  if (!store || typeof store.get !== 'function' || typeof store.update !== 'function' || typeof store.put !== 'function') {
    throw new CiFollowUpError('CI_STORE_REQUIRED', 'CI 跟进服务需要持久台账。')
  }
  const requestTick = typeof options.requestTick === 'function' ? options.requestTick : null
  const onObserved = typeof options.onObserved === 'function' ? options.onObserved : null
  const readChecks = typeof options.readChecks === 'function' ? options.readChecks : null
  let queuedTick = null
  let lastTickError = null

  // Coalesce triggers until the scheduler tick actually settles. Clearing the
  // handle before the awaited dispatch allowed a concurrent timer follow-up to
  // start a second tick during the same delivery window.
  function scheduleTick() {
    if (!requestTick) return null
    if (!queuedTick) {
      queuedTick = Promise.resolve().then(async () => {
        try { return await requestTick() } catch (error) { lastTickError = String(error?.message ?? error); return { error: lastTickError } }
        finally { queuedTick = null }
      })
    }
    return queuedTick
  }
  async function flush() {
    const current = queuedTick
    if (current) await current
    return { lastTickError }
  }

  function issueKeyOf(repoKey, number) {
    if (typeof repoKey !== 'string' || !repoKey.includes('/') || !Number.isSafeInteger(number) || number <= 0) {
      throw new CiFollowUpError('ISSUE_IDENTITY_INVALID', 'CI 跟进需要完整仓库键与工单号。')
    }
    return repoKey + '#' + number
  }

  function buildWatch({ repoKey, number, spaceId = null, prNumber, candidateSha, requiredChecks, host = null, repoPath = null, worktreePath = null, originUrl = null, sourceKind = null }, existing = null) {
    const issueKey = issueKeyOf(repoKey, number)
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) throw new CiFollowUpError('PR_INVALID', '关联 PR 号无效。')
    if (typeof candidateSha !== 'string' || candidateSha === '') throw new CiFollowUpError('CANDIDATE_REQUIRED', '缺少当前候选提交。')
    if (!Array.isArray(requiredChecks) || requiredChecks.length === 0) throw new CiFollowUpError('REQUIRED_CHECKS_REQUIRED', '必须声明当前候选的必需检查。')
    const names = []
    for (const raw of requiredChecks) {
      const name = cleanName(raw)
      if (!name) throw new CiFollowUpError('REQUIRED_CHECK_INVALID', '必需检查名称无效。')
      if (!names.includes(name)) names.push(name)
    }
    const at = now()
    const identity = repoIdentityOf(repoKey, host ?? 'github.com')
    const watch = {
      issueKey, repoKey, number, spaceId, prNumber, candidateSha,
      host: cleanName(host) ?? identity?.host ?? 'github.com',
      repoPath: cleanName(repoPath ?? worktreePath),
      originUrl: cleanName(originUrl),
      sourceKind: cleanName(sourceKind),
      requiredChecks: names,
      checks: {},
      waits: {},
      wake: null,
      lastInvestigated: null,
      nextWaitSeq: 1,
      nextWakeSeq: 1,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
      history: Array.isArray(existing?.history) ? existing.history : [],
    }
    for (const name of names) {
      watch.checks[name] = { name, status: 'pending', generation: 0, runId: null, attempt: null, observedAt: null }
      const id = 'ci-wait-' + number + '-' + watch.nextWaitSeq++
      watch.waits[id] = { id, issueKey, checkName: name, candidateSha, state: 'active', createdAt: at, releasedAt: null, releaseReason: null }
    }
    if (existing && (existing.prNumber !== prNumber || existing.candidateSha !== candidateSha || existing.requiredChecks.join('\u0000') !== names.join('\u0000'))) {
      watch.history.push({ kind: 'candidate-superseded', at, previousCandidateSha: existing.candidateSha, previousPrNumber: existing.prNumber, candidateSha, prNumber })
      trimHistory(watch)
    }
    return watch
  }

  // Register/advance the current candidate. Re-registering the same candidate is
  // idempotent and MUST NOT reset its observed checks, waits or receipts.
  function registerCandidate(input) {
    const issueKey = issueKeyOf(input?.repoKey, input?.number)
    const existing = store.get(issueKey)
    if (existing && existing.prNumber === input.prNumber && existing.candidateSha === input.candidateSha
      && Array.isArray(input.requiredChecks) && existing.requiredChecks.join('\u0000') === [...new Set(input.requiredChecks.map(cleanName).filter(Boolean))].join('\u0000')) {
      return { watch: structuredClone(existing), changed: false }
    }
    const watch = buildWatch(input, existing)
    store.put(issueKey, watch)
    return { watch: structuredClone(watch), changed: true }
  }

  // Purist observation: an observation for a superseded candidate or unrelated
  // check never touches current waits and never wakes an executor.
  function observe(input, checkedHead) {
    const issueKey = issueKeyOf(input?.repoKey, input?.number)
    const observed = normalizeObservedChecks(input?.checks ?? [])
    const watch = store.get(issueKey)
    if (!watch) return { ignored: true, reason: 'no-watch', updated: [], needsModel: false }
    const at = now()
    if ((input.prNumber !== undefined && input.prNumber !== watch.prNumber) || input.candidateSha !== watch.candidateSha) {
      store.update(issueKey, draft => {
        draft.history.push({ kind: 'ignored-stale', at, candidateSha: input.candidateSha ?? null, prNumber: input.prNumber ?? null, currentCandidateSha: watch.candidateSha, checks: observed.map(item => ({ name: item.name, status: item.status })) })
        trimHistory(draft)
        draft.updatedAt = at
      })
      return { ignored: true, reason: 'stale-candidate', updated: [], needsModel: false, watch: structuredClone(watch) }
    }
    const executionRecord = executionStore?.getByIssue(input.repoKey, input.number) ?? null
    const stale = staleInfoOf(watch, executionRecord, checkedHead)
    if (stale.stale) {
      const next = store.update(issueKey, draft => {
        draft.history.push({ kind: 'ignored-stale', at, reason: stale.reason, candidateSha: draft.candidateSha, currentHead: stale.currentHead, latestPrCandidateSha: stale.latestPrCandidateSha, checks: observed.map(item => ({ name: item.name, status: item.status })) })
        trimHistory(draft)
        draft.updatedAt = at
      })
      return { ignored: true, reason: stale.reason === 'worktree-head-moved' ? 'stale-current-head' : 'stale-pr-candidate', stale: true, updated: [], needsModel: false, watch: structuredClone(next) }
    }
    const updated = []
    const ignoredChecks = []
    const next = store.update(issueKey, draft => {
      for (const item of observed) {
        if (!draft.requiredChecks.includes(item.name)) { ignoredChecks.push(item.name); continue }
        if (item.candidateSha && item.candidateSha !== draft.candidateSha) { ignoredChecks.push(item.name); continue }
        const old = draft.checks[item.name] ?? { name: item.name, status: 'pending', generation: 0 }
        const wasFailure = old.status === 'failure'
        const isFailure = item.status === 'failure'
        // A new run identity that fails directly (no observed pending between
        // attempts) is a genuinely new failure. Replays of the same known
        // identity stay idempotent; gaining identity metadata on the first
        // observed failure is not by itself a second attempt.
        const hadKnownIdentity = old.runId !== null && old.runId !== undefined || old.attempt !== null && old.attempt !== undefined
        const sameRunId = old.runId !== null && old.runId !== undefined && old.runId === item.runId
        const olderAttempt = sameRunId && Number.isSafeInteger(old.attempt) && Number.isSafeInteger(item.attempt) && item.attempt < old.attempt
        const newKnownRun = wasFailure && hadKnownIdentity && (old.runId !== item.runId || old.attempt !== item.attempt) && !olderAttempt
        const generation = isFailure && (!wasFailure || newKnownRun) ? (old.generation ?? 0) + 1 : (old.generation ?? 0)
        const changed = old.status !== item.status || old.runId !== item.runId || old.attempt !== item.attempt
        draft.checks[item.name] = { name: item.name, status: item.status, rawStatus: item.rawStatus, generation, runId: item.runId, attempt: item.attempt, observedAt: at }
        if (item.status === 'success') {
          for (const wait of Object.values(draft.waits)) {
            if (wait.state === 'active' && wait.candidateSha === draft.candidateSha && wait.checkName === item.name) {
              wait.state = 'released'
              wait.releasedAt = at
              wait.releaseReason = 'check-success'
              wait.releaseRunId = item.runId
            }
          }
        }
        if (changed) updated.push({ name: item.name, status: item.status, generation })
      }
      if (updated.length > 0) {
        draft.history.push({ kind: 'checks-observed', at, checks: updated.map(({ name, status, generation }) => ({ name, status, generation })) })
        trimHistory(draft)
      }
      const wake = reconcileWake(draft, at)
      draft.updatedAt = at
      return draft
    })
    const wake = next.wake
    const needsModel = Boolean(wake && wake.state === 'pending' && failedChecksOf(next).length > 0)
    // #171: an executor-scheduled one-shot follow-up may become ready early when
    // this observation completes the current candidate's waits. It reuses the
    // same unified scheduler tick; its own stable delivery key deduplicates.
    let followUpTick = false
    if (onObserved) {
      try { followUpTick = onObserved({ repoKey: input.repoKey, number: input.number, currentHead: stale.currentHead, needsModel, activeWaits: activeWaitsOf(next).map(wait => wait.checkName) }) === true } catch { followUpTick = false }
    }
    // Queue/tick scheduling is model-free. The scheduler decides capacity; this
    // service never prompts a session itself.
    if (needsModel || followUpTick) scheduleTick()
    return {
      ignored: false, updated, ignoredChecks,
      needsModel,
      wake: structuredClone(wake),
      activeWaits: activeWaitsOf(next).map(wait => wait.checkName),
      watch: structuredClone(next),
    }
  }

  // Pull one round of simulated/real checks for a registered candidate. GitHub
  // failures are recorded as observation errors and leave existing waits untouched.
  async function refresh(input) {
    const issueKey = issueKeyOf(input?.repoKey, input?.number)
    const watch = store.get(issueKey)
    if (!watch) return { ignored: true, reason: 'no-watch', updated: [] }
    if (!readChecks) throw new CiFollowUpError('READ_CHECKS_REQUIRED', '没有配置检查读取入口。')
    let checks
    try { checks = await readChecks({ watch: structuredClone(watch), repoKey: input.repoKey, number: input.number, prNumber: watch.prNumber, candidateSha: watch.candidateSha, repoPath: watch.repoPath ?? null, originUrl: watch.originUrl ?? null, host: watch.host ?? null }) }
    catch (error) {
      store.update(issueKey, draft => { draft.history.push({ kind: 'read-failed', at: now(), error: String(error?.message ?? error).slice(0, 300) }); trimHistory(draft) })
      return { ignored: false, error: String(error?.message ?? error), updated: [], needsModel: false }
    }
    const record = executionStore?.getByIssue(input.repoKey, input.number)
    const head = record?.worktreePath ? await readHeadAsync(record.worktreePath) : null
    const current = executionStore?.getByIssue(input.repoKey, input.number)
    if (current?.worktreePath !== record?.worktreePath || current?.id !== record?.id) return { ignored: true, reason: 'execution-changed', updated: [] }
    return observe({ repoKey: input.repoKey, number: input.number, prNumber: watch.prNumber, candidateSha: watch.candidateSha, checks }, head)
  }

  // Deterministic evidence handed to the existing resume planner/dispatcher.
  // Active waits preserve other blockers; only a pending failure wake is model work.
  function investigationDeliveryFor(watch, wake, record) {
    const base = stableDeliveryId(watch.number, wake.wakeKey)
    const deliveries = Array.isArray(record?.deliveries) ? record.deliveries : []
    const attempts = deliveries.filter(item => item && typeof item.id === 'string'
      && (item.id === base || item.id.startsWith(base + '-r')))
    if (attempts.length === 0) return { deliveryId: base, attempt: 1 }
    const admitted = attempts.find(item => item.status === 'accepted' || item.status === 'observed')
    if (admitted) return { blocked: true, existing: admitted, reason: '调查已投给当前执行者（' + admitted.id + '），不重复派发' }
    const uncertain = attempts.find(item => item.status === 'unknown' || item.status === 'requested')
    if (uncertain) return { blocked: true, existing: uncertain, reason: '调查投递状态为 ' + uncertain.status + '，遵循防重发守则等待核实' }
    if (attempts.some(item => item.status !== 'rejected')) {
      const other = attempts.find(item => item.status !== 'rejected')
      return { blocked: true, existing: other, reason: '调查投递并非明确拒绝（' + String(other?.status) + '），不重复派发' }
    }
    // Only explicitly rejected (never admitted) attempts are retried; each
    // retry gets a fresh stable key so dispatchIssueExecution cannot mistake
    // the rejected key for an existing delivery. A second rejection advances
    // deterministically to the next suffix.
    const nextAttempt = attempts.length + 1
    return { deliveryId: base + '-r' + nextAttempt, attempt: nextAttempt }
  }

  function evidenceFor(repoKey, number, record = null, options = {}) {
    const issueKey = issueKeyOf(repoKey, number)
    const watch = store.get(issueKey)
    if (!watch) return { state: 'none' }
    if (record && (record.repoKey !== repoKey || record.number !== number)) return { state: 'none' }
    const explicitHead = Object.prototype.hasOwnProperty.call(options ?? {}, 'currentHead') ? options.currentHead : undefined
    const stale = staleInfoOf(watch, record, explicitHead)
    if (stale.stale) {
      return {
        state: 'stale', stale: true, candidateSha: watch.candidateSha, prNumber: watch.prNumber,
        currentHead: stale.currentHead ?? null, latestPrCandidateSha: stale.latestPrCandidateSha ?? null,
        failedChecks: [], remainingChecks: [], signature: null,
        reason: '当前候选 ' + shortSha(watch.candidateSha) + ' 已过期（' + (stale.reason === 'worktree-head-moved' ? '工作树实际 HEAD ' + shortSha(stale.currentHead) : '最新 PR 候选 ' + shortSha(stale.latestPrCandidateSha)) + '）；旧候选的等待与失败不再唤醒排查',
      }
    }
    const failedChecks = failedChecksOf(watch)
    const active = activeWaitsOf(watch)
    const pendingNames = active.map(wait => wait.checkName)
    const signature = failureSignatureOf(watch)
    const common = { candidateSha: watch.candidateSha, prNumber: watch.prNumber, failedChecks, remainingChecks: pendingNames, signature }
    if (failedChecks.length > 0) {
      const wake = watch.wake
      const matches = wake && wake.signature === signature && wake.candidateSha === watch.candidateSha
      if (matches && wake.state === 'pending') {
        const delivery = investigationDeliveryFor(watch, wake, record)
        if (delivery.blocked) return { ...common, state: 'waiting', wakeKey: wake.wakeKey, reason: delivery.reason }
        return { ...common, state: 'investigate', wakeKey: wake.wakeKey, deliveryId: delivery.deliveryId, attempt: delivery.attempt }
      }
      if (matches && wake.state === 'dispatched') {
        return { ...common, state: 'waiting', wakeKey: wake.wakeKey, reason: '当前候选的失败已交当前执行者排查（' + (wake.receipt?.deliveryId ?? wake.deliveryId ?? '') + '），等待实际重跑结果' }
      }
      return { ...common, state: 'waiting', reason: '当前候选存在未处理失败，调查尚未派发：' + failedChecks.join('、') }
    }
    if (active.length > 0) {
      return { ...common, state: 'waiting', reason: '当前候选必需检查尚未完成：' + pendingNames.join('、') }
    }
    return { ...common, state: 'none', reason: '当前候选必需检查均成功，等待已解除' }
  }

  // Called after native prompt delivery. Only an accepted/observed delivery to the
  // execution record's CURRENT effective session closes the pending wake.
  function noteResumeDelivered(payload = {}) {
    const { intake, record, delivery, decision } = payload
    const ci = decision?.ci
    if (!ci || ci.state !== 'investigate' || ci.stale === true || !intake || !record || !delivery) return false
    if (delivery.status !== 'accepted' && delivery.status !== 'observed') return false
    if (!decision.deliveryId || delivery.id !== decision.deliveryId) return false
    const issueKey = issueKeyOf(intake.repoKey, intake.number)
    const watch = store.get(issueKey)
    if (!watch || !watch.wake || watch.wake.state !== 'pending' || watch.wake.wakeKey !== ci.wakeKey) return false
    if (watch.wake.signature !== failureSignatureOf(watch)) return false
    if (typeof delivery.sessionId !== 'string' || delivery.sessionId === '') return false
    const current = executionStore?.getByIssue(intake.repoKey, intake.number) ?? null
    if (current) {
      if (current.id !== record.id || current.sessionId !== delivery.sessionId) return false
      const stored = (current.deliveries ?? []).find(item => item.id === delivery.id)
      if (!stored || stored.sessionId !== delivery.sessionId) return false
    }
    const at = payload.at ?? now()
    store.update(issueKey, draft => {
      draft.wake.state = 'dispatched'
      draft.wake.dispatchedAt = at
      draft.wake.deliveryId = delivery.id
      draft.wake.sessionId = delivery.sessionId
      draft.wake.receipt = { deliveryId: delivery.id, sessionId: delivery.sessionId, status: delivery.status, at }
      draft.lastInvestigated = { signature: draft.wake.signature, wakeKey: draft.wake.wakeKey, deliveryId: delivery.id, sessionId: delivery.sessionId, at }
      draft.history.push({ kind: 'investigation-dispatched', at, wakeKey: draft.wake.wakeKey, signature: draft.wake.signature, deliveryId: delivery.id, sessionId: delivery.sessionId })
      trimHistory(draft)
      draft.updatedAt = at
      return draft
    })
    return true
  }

  // Production trigger after an execution PR / direct final PR is created or
  // advances to a new candidate. It only establishes a CLI wait when readable
  // branch-protection metadata names required checks; a read failure or no
  // required checks is reported but never makes the already-completed PR tool
  // fail. Held/unconfirmed PRs never register a candidate.
  async function trackPullRequest(result, options = {}) {
    try {
      const kind = options?.kind
      const record = result?.record
      if (!record || typeof record !== 'object') return { registered: false, reason: 'no-record' }
      let repoKey, number, spaceId, prNumber, candidateSha, branch, worktreePath, host, owner, repo
      if (kind === 'execution-pr') {
        if (record.status !== 'created' || record.integrated !== false || !record.pr || !Number.isSafeInteger(record.pr.number)) return { registered: false, reason: 'not-a-confirmed-pr' }
        repoKey = record.repoKey; number = record.number; spaceId = record.spaceId; prNumber = record.pr.number
        candidateSha = record.candidateCommit; branch = record.baseBranch; worktreePath = record.worktreePath
        host = record.host; owner = record.owner; repo = record.repo
      } else if (kind === 'direct-final-pr') {
        if (result?.held === true || record.status !== 'created' || !record.pullRequest || !Number.isSafeInteger(record.pullRequest.number)) return { registered: false, reason: 'not-a-confirmed-pr' }
        repoKey = record.repoKey; number = record.number; spaceId = record.spaceId; prNumber = record.pullRequest.number
        candidateSha = record.candidate?.commit; branch = record.target?.branch; worktreePath = record.worktreePath
        const identity = repoIdentityOf(repoKey)
        host = identity?.host; owner = identity?.owner; repo = identity?.repo
      } else return { registered: false, reason: 'unsupported-kind' }
      if (typeof candidateSha !== 'string' || candidateSha === '' || typeof branch !== 'string' || branch === '' || !Number.isSafeInteger(number)) return { registered: false, reason: 'incomplete-pr-identity' }
      if (!readProtection) return { registered: false, reason: 'protection-reader-unavailable' }
      const raw = await readProtection({ worktreePath, host, owner, repo, branch, repoKey, number, prNumber, candidateSha, originUrl: options?.originUrl ?? null })
      const requiredChecks = requiredChecksFromProtection(raw)
      if (requiredChecks.length === 0) return { registered: false, reason: 'no-required-checks' }
      const changed = registerCandidate({
        repoKey, number, spaceId, prNumber, candidateSha, requiredChecks,
        host, owner, repo, repoPath: worktreePath, originUrl: options?.originUrl ?? null, sourceKind: kind,
      })
      return { registered: true, requiredChecks, ...changed }
    } catch (error) {
      return { registered: false, reason: 'protection-or-registration-unreadable', error: String(error?.message ?? error).slice(0, 300) }
    }
  }

  let backgroundRun = null
  function backgroundTick() {
    if (backgroundRun) return backgroundRun
    backgroundRun = (async () => {
      try { if (!canAct()) return { skipped: true, reason: 'hive-inactive', refreshed: [], skippedWatches: [] } } catch { return { skipped: true, reason: 'hive-inactive', refreshed: [], skippedWatches: [] } }
      const refreshed = []
      const skippedWatches = []
      for (const watch of store.list()) {
        let can = true
        try { can = canAct() === true } catch { can = false }
        if (!can) break
        let lifecycle = 'inactive'
        try { lifecycle = spaceLifecycle(watch.spaceId, watch) ?? 'inactive' } catch { lifecycle = 'unknown' }
        if (lifecycle !== 'active') {
          skippedWatches.push({ issueKey: watch.issueKey, reason: lifecycle })
          continue
        }
        const output = await refresh({ repoKey: watch.repoKey, number: watch.number })
        refreshed.push({
          issueKey: watch.issueKey,
          refreshed: typeof output?.error !== 'string',
          needsModel: output?.needsModel === true,
          wake: output?.wake ? structuredClone(output.wake) : null,
          ...(output?.error ? { error: output.error } : {}),
          ...(output?.reason ? { reason: output.reason } : {}),
        })
      }
      return { skipped: false, refreshed, skippedWatches }
    })().finally(() => { backgroundRun = null })
    return backgroundRun
  }

  // Progress queries read persisted observations only, never trigger CI or expose the account route.
  async function progressFor(intake) {
    if (!intake?.spaceId) return null
    const { repoKey, number, spaceId } = intake
    const watch = store.get(issueKeyOf(repoKey, number))
    if (!watch || watch.spaceId !== spaceId || watch.repoKey !== repoKey || watch.number !== number) return null
    const { candidateSha, prNumber } = watch
    const record = executionStore?.getByIssue(repoKey, number)
    if (record && record.spaceId !== spaceId) return null
    const head = await readHeadAsync(record?.worktreePath ?? watch.repoPath)
    if (!head) return { candidateSha, prNumber, state: 'unverified' }
    if (staleInfoOf(watch, record, head).stale) return { candidateSha, prNumber, state: 'stale' }
    const checks = watch.requiredChecks.map(name => {
      const { status, observedAt, attempt } = watch.checks[name]
      return { name, status, observedAt, attempt }
    })
    return { candidateSha, prNumber, state: 'observed', checks }
  }

  return { store, registerCandidate, observe, refresh, progressFor, evidenceFor, noteResumeDelivered, trackPullRequest, backgroundTick, flush, scheduleTick }
}
