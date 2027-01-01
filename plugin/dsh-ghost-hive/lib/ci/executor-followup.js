// M4 #171: executor-scheduled one-shot follow-up on top of the #155 CI ledger.
// A scheduled follow-up is not a second wake channel: at due time it re-reads
// the persisted execution, issue/space lifecycle and current-candidate CI facts,
// and the unified capacity/resume path remains the only dispatcher. Delivery uses
// one stable, persisted idempotency key so early CI completion, due time and
// background polling can only advance the issue once. Restart reconciliation
// verifies existing delivery receipts before anything could be sent again.
import fs from 'node:fs'
import { readHead } from '../async-git.js'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { parseIssueReference } from '../github-issue.js'
import { spaceLifecycleOf } from '../store.js'
import { isSummaryIntake } from '../owner/convert.js'

export const MAX_FOLLOWUP_DELAY_SECONDS = 86400
const BLOCKED_RETRY_MS = 5000
const ACTIVE_STATUSES = new Set(['scheduled', 'ready', 'delegated'])
const PERIODIC_KEYS = ['repeat', 'repeats', 'recurring', 'periodic', 'interval', 'intervalSeconds', 'intervalMs', 'every', 'everySeconds', 'cron', 'rrule', 'times', 'maxRuns', 'loop', 'recurrence']

export class ExecutorFollowUpError extends Error {
  constructor(code, message) { super(message); this.name = 'ExecutorFollowUpError'; this.code = code }
}

function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function isNonEmptyString(value) { return typeof value === 'string' && value.trim() !== '' }
function shortSha(value) { return typeof value === 'string' ? value.slice(0, 12) : '' }
function iso(ms) { return new Date(ms).toISOString() }

function parseFollowUpReference(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '') throw new ExecutorFollowUpError('FOLLOWUP_REFERENCE_INVALID', '需要完整 GitHub 工单引用（owner/repo#编号 或 https://github.com/owner/repo/issues/编号）。')
  try { return parseIssueReference(text) } catch (error) {
    const hosted = /^github\.com\/([^/\s]+\/[^/\s]+#\d+)$/i.exec(text)
    if (hosted) { try { return parseIssueReference(hosted[1]) } catch { /* fall through */ } }
    throw new ExecutorFollowUpError('FOLLOWUP_REFERENCE_INVALID', error?.message ?? '工单引用无效。')
  }
}

function validateDocument(document) {
  if (!isObject(document) || document.version !== 1 || !isObject(document.records) || !Number.isSafeInteger(document.nextSeq) || document.nextSeq < 1) {
    throw new ExecutorFollowUpError('INVALID_FOLLOWUP_STORE', '一次性跟进台账损坏：根结构无效。')
  }
  for (const [issueKey, rows] of Object.entries(document.records)) {
    if (!Array.isArray(rows)) throw new ExecutorFollowUpError('INVALID_FOLLOWUP_STORE', '一次性跟进台账损坏：工单记录无效。')
    for (const row of rows) {
      if (!isObject(row) || row.issueKey !== issueKey || !isNonEmptyString(row.id) || !isNonEmptyString(row.status)) {
        throw new ExecutorFollowUpError('INVALID_FOLLOWUP_STORE', '一次性跟进台账损坏：记录字段无效。')
      }
    }
  }
  return document
}

/** Durable one-shot follow-up requests, keyed per issue, bounded to one active request. */
export function openExecutorFollowUpStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  function persist(next) {
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }
  if (fs.existsSync(filePath)) {
    try { document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8'))) }
    catch (error) {
      if (error instanceof ExecutorFollowUpError) throw error
      throw new ExecutorFollowUpError('INVALID_FOLLOWUP_STORE', '一次性跟进台账无法解析。')
    }
  } else {
    document = { version: 1, nextSeq: 1, records: {} }
    persist(document)
  }
  function commit(next) { validateDocument(next); persist(next); document = next }
  return {
    filePath,
    list() { return Object.values(document.records).flat().map(row => structuredClone(row)) },
    listByIssue(issueKey) { return (document.records[issueKey] ?? []).map(row => structuredClone(row)) },
    get(issueKey, id) { const row = (document.records[issueKey] ?? []).find(item => item.id === id); return row ? structuredClone(row) : null },
    active(issueKey) {
      const rows = (document.records[issueKey] ?? []).filter(row => ACTIVE_STATUSES.has(row.status))
      return rows.length > 0 ? structuredClone(rows.at(-1)) : null
    },
    allocateId(number) {
      const next = structuredClone(document)
      const seq = next.nextSeq
      next.nextSeq = seq + 1
      commit(next)
      return 'followup-' + number + '-' + seq
    },
    put(record) {
      const next = structuredClone(document)
      const rows = next.records[record.issueKey] ?? []
      if (rows.some(row => row.id === record.id)) throw new ExecutorFollowUpError('FOLLOWUP_DUPLICATE', '一次性跟进记录已存在。')
      next.records[record.issueKey] = [...rows, structuredClone(record)]
      commit(next)
      return structuredClone(record)
    },
    update(issueKey, id, mutate) {
      const next = structuredClone(document)
      const rows = next.records[issueKey] ?? []
      const index = rows.findIndex(row => row.id === id)
      if (index < 0) throw new ExecutorFollowUpError('FOLLOWUP_MISSING', '没有该一次性跟进记录。')
      const draft = structuredClone(rows[index])
      const result = mutate(draft)
      rows[index] = result ?? draft
      commit(next)
      return structuredClone(rows[index])
    },
    snapshot() { return structuredClone(document) },
    clearAll() { commit({ version: 1, nextSeq: 1, records: {} }) },
  }
}

export function buildExecutorFollowUpPrompt({ record, intake, classification, deliveryId }) {
  const followup = classification.followup ?? {}
  const remaining = Array.isArray(classification.acceptance?.remaining) ? classification.acceptance.remaining : []
  const lines = [
    '[HIVE-FOLLOWUP issue=' + record.issueKey + ' followup=' + (followup.followupId ?? '') + ' delivery=' + deliveryId + ' worktree=' + (record.worktreePath ?? '') + ' branch=' + (record.branch ?? '') + ']',
    '你（当前执行者）为本工单安排的一次性跟进已触发：' + (followup.reason ?? '到期重核等待条件') + '。',
    '已重新核对当前候选 ' + (followup.candidateSha ? shortSha(followup.candidateSha) : shortSha(record.worktreePath ?? '')) + ' 的必需检查与执行现场；未满足的等待不会触发本提醒。',
    '请基于当前原单验收与真实现场继续推进本工单，不要只回报正在等待，也不要越过尚未满足的条件或重开已取消/已暂停的工作。',
  ]
  if (remaining.length > 0) {
    lines.push('仍需按原单完成/核实的验收项：')
    for (const item of remaining.slice(0, 12)) lines.push('- ☐ ' + item)
  }
  return lines.join('\n')
}

export function createExecutorFollowUpService(options = {}) {
  const { store, intakeStore, executionStore, hiveStore = null } = options
  if (!store || typeof store.active !== 'function' || typeof store.put !== 'function' || typeof store.update !== 'function') {
    throw new ExecutorFollowUpError('FOLLOWUP_STORE_REQUIRED', '一次性跟进服务需要持久台账。')
  }
  if (!intakeStore || typeof intakeStore.listTakeovers !== 'function') throw new ExecutorFollowUpError('FOLLOWUP_INTAKE_REQUIRED', '一次性跟进服务需要接管存储。')
  if (!executionStore || typeof executionStore.getByIssue !== 'function') throw new ExecutorFollowUpError('FOLLOWUP_EXECUTION_REQUIRED', '一次性跟进服务需要执行登记存储。')
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const requestTick = typeof options.requestTick === 'function' ? options.requestTick : null
  const ciEvidence = typeof options.ciEvidence === 'function' ? options.ciEvidence : null
  const refreshCi = typeof options.refreshCi === 'function' ? options.refreshCi : null
  const gateOpen = typeof options.gateOpen === 'function' ? options.gateOpen : () => true
  const logger = options.logger ?? null
  const autoStart = options.autoStart === true
  const spaceLifecycle = typeof options.spaceLifecycle === 'function'
    ? options.spaceLifecycle
    : spaceId => {
        const space = hiveStore?.getSpace?.(spaceId) ?? store?.getSpace?.(spaceId) ?? null
        return space ? spaceLifecycleOf(space) : 'missing'
      }

  function intakeOf(followup) {
    try {
      return intakeStore.listTakeovers().find(item => item && item.spaceId === followup.spaceId && item.repoKey === followup.repoKey && item.number === followup.number) ?? null
    } catch { return null }
  }
  function lifecycleOf(followup) {
    try { return spaceLifecycle(followup.spaceId) ?? 'unknown' } catch { return 'unknown' }
  }
  function hiveGateOpen() {
    try { return gateOpen() === true } catch { return false }
  }
  function checkContext(followup, record) {
    if (!hiveGateOpen()) return { ok: false, state: 'blocked', reason: 'Hive 已停用或正在切换，不推进一次性跟进' }
    const lifecycle = lifecycleOf(followup)
    if (lifecycle !== 'active') return { ok: false, state: 'cancelled', reason: '所属空间非活跃（' + lifecycle + '）' }
    const intake = intakeOf(followup)
    if (!intake) return { ok: false, state: 'cancelled', reason: '工单接管登记已不存在' }
    if (intake.startIntent?.requested !== true || intake.startIntent.revoked === true) return { ok: false, state: 'cancelled', reason: '工单未处于已授权开工状态' }
    if (intake.issueState === 'CLOSED' || intake.scope?.state === 'cancelled' || isSummaryIntake(intake) || intake.hold?.active === true || intake.queue?.hold) {
      return { ok: false, state: 'cancelled', reason: '工单已暂停、暂缓、取消或关闭' }
    }
    if (!record) return { ok: false, state: 'cancelled', reason: '执行登记已不存在' }
    if (record.spaceId !== followup.spaceId || record.repoKey !== followup.repoKey || record.number !== followup.number || record.id !== followup.executionId) {
      return { ok: false, state: 'cancelled', reason: '执行登记已更换' }
    }
    if (record.sessionId !== followup.sessionId) return { ok: false, state: 'cancelled', reason: '当前执行者已更换' }
    if (record.manualGate?.active === true || record.authorizationStop?.active === true) return { ok: false, state: 'cancelled', reason: '人工停止/只读提问门闩保持中，不唤醒' }
    if (record.autoResendBlocked === true) return { ok: false, state: 'blocked', reason: '该工单自动续做已被阻止，等待人工处理' }
    if (record.status === 'failed' || record.status === 'cancelled') return { ok: false, state: 'cancelled', reason: '执行已终止' }
    return { ok: true, intake }
  }
  function readCi(followup, record, currentHead) {
    if (!ciEvidence) return null
    try { return ciEvidence(followup.repoKey, followup.number, record, currentHead) ?? null } catch { return null }
  }
  function deliveryStateOf(record, base) {
    const deliveries = Array.isArray(record?.deliveries) ? record.deliveries : []
    const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp('^' + escaped + '(?:-r\\d+)?$')
    const attempts = deliveries.filter(item => item && typeof item.id === 'string' && pattern.test(item.id))
    const admitted = attempts.find(item => item.status === 'accepted' || item.status === 'observed')
    if (admitted) return { state: 'consumed', deliveryId: admitted.id, attempt: attempts.length, receipt: admitted }
    const uncertain = attempts.find(item => item.status === 'unknown' || item.status === 'requested')
    if (uncertain) return { state: 'awaiting-verification', deliveryId: uncertain.id, attempt: attempts.length, receipt: uncertain }
    const attempt = attempts.length + 1
    return { state: 'pending', deliveryId: attempt === 1 ? base : base + '-r' + attempt, attempt }
  }

  // A second wait replaces registeredWait, including when the condition text repeats.
  function waitEnded(followup, record, nowMs) {
    const wait = record.registeredWait
    if (!wait || wait.issueKey !== followup.issueKey || wait.sessionId !== followup.sessionId) return false
    if (followup.waitRegisteredAt !== undefined) {
      if (followup.waitRegisteredAt === null) return false
      if (wait.registeredAt !== followup.waitRegisteredAt) return Date.parse(wait.registeredAt) > Date.parse(followup.waitRegisteredAt)
      return wait.active === false && Date.parse(wait.resolvedAt) <= nowMs
    }
    // Older entries only recorded the schedule time.
    const requested = Date.parse(followup.requestedAt)
    return wait.active === false && Date.parse(wait.registeredAt) <= requested
      && requested < Date.parse(wait.resolvedAt) && Date.parse(wait.resolvedAt) <= nowMs
  }

  function evidenceFor(intakeOrRepoKey, number, record = null, evidenceOptions = {}) {
    const repoKey = typeof intakeOrRepoKey === 'string' ? intakeOrRepoKey : intakeOrRepoKey?.repoKey
    const num = typeof intakeOrRepoKey === 'string' ? number : intakeOrRepoKey?.number
    if (!isNonEmptyString(repoKey) || !Number.isSafeInteger(num) || num <= 0) return { state: 'none' }
    const issueKey = repoKey + '#' + num
    const followup = store.active(issueKey)
    if (!followup) return { state: 'none' }
    let current = record
    if (!current && typeof executionStore.getByIssue === 'function') current = executionStore.getByIssue(repoKey, num) ?? null
    const context = checkContext(followup, current)
    if (!context.ok) return { state: context.state === 'blocked' ? 'blocked' : 'cancelled', followupId: followup.id, reason: context.reason, deliveryIdBase: followup.deliveryIdBase }
    const ci = Object.prototype.hasOwnProperty.call(evidenceOptions ?? {}, 'ci') ? evidenceOptions.ci : readCi(followup, current, evidenceOptions.currentHead)
    if (ci && ci.stale === true) return { state: 'cancelled', followupId: followup.id, reason: '当前候选已过期，不推进旧候选的一次性跟进', deliveryIdBase: followup.deliveryIdBase }
    if (followup.candidateSha && ci && typeof ci.candidateSha === 'string' && ci.candidateSha !== '' && ci.candidateSha !== followup.candidateSha) {
      return { state: 'cancelled', followupId: followup.id, reason: '当前候选已更换，不推进旧候选的一次性跟进', deliveryIdBase: followup.deliveryIdBase }
    }
    const dueMs = Date.parse(followup.dueAt ?? '')
    const nowMs = now()
    if (ci?.state === 'investigate') {
      return { state: 'ci-pending', followupId: followup.id, reason: '当前候选检查失败，由既有 CI 排查唤醒推进，不重复唤醒', deliveryIdBase: followup.deliveryIdBase }
    }
    if (ci?.state === 'waiting') {
      if (Number.isFinite(dueMs) && nowMs >= dueMs) {
        return { state: 'unmet', followupId: followup.id, reason: '到期重核：当前候选必需检查仍未完成，仍按 Issue 等待', deliveryIdBase: followup.deliveryIdBase }
      }
      return { state: 'waiting', followupId: followup.id, dueAt: followup.dueAt, reason: '当前候选必需检查尚未完成，继续等待', deliveryIdBase: followup.deliveryIdBase }
    }
    const delivery = deliveryStateOf(current, followup.deliveryIdBase)
    if (delivery.state === 'consumed') {
      return { state: 'consumed', followupId: followup.id, deliveryId: delivery.deliveryId, reason: '一次性跟进已实际推进（回执 ' + delivery.receipt?.status + '），不重复派发', deliveryIdBase: followup.deliveryIdBase }
    }
    if (delivery.state === 'awaiting-verification') {
      return { state: 'awaiting-verification', followupId: followup.id, deliveryId: delivery.deliveryId, reason: '一次性跟进的投递状态为 ' + delivery.receipt?.status + '，结果不明先核实，不盲目重投', deliveryIdBase: followup.deliveryIdBase }
    }
    if (waitEnded(followup, current, nowMs)) {
      return { state: 'cancelled', followupId: followup.id, reason: '执行者已解除本次等待，不重复唤醒', deliveryIdBase: followup.deliveryIdBase }
    }
    const early = followup.plannedCiWait === true
      && ci !== null && ci?.state === 'none'
      && isNonEmptyString(followup.candidateSha) && ci.candidateSha === followup.candidateSha
      && Number.isSafeInteger(followup.prNumber) && ci.prNumber === followup.prNumber
      && (ci.remainingChecks === undefined || (Array.isArray(ci.remainingChecks) && ci.remainingChecks.length === 0))
      && (ci.failedChecks === undefined || (Array.isArray(ci.failedChecks) && ci.failedChecks.length === 0))
    const dueReached = Number.isFinite(dueMs) && nowMs >= dueMs
    if (!early && !dueReached) {
      return { state: 'waiting', followupId: followup.id, dueAt: followup.dueAt, reason: '一次性跟进尚未到期，继续等待', deliveryIdBase: followup.deliveryIdBase }
    }
    const reason = early ? '当前候选必需检查已提前完成，推进一次性跟进' : '一次性跟进到期，等待条件已满足，推进本工单'
    return {
      state: 'ready', followupId: followup.id, deliveryId: delivery.deliveryId, attempt: delivery.attempt, deliveryIdBase: followup.deliveryIdBase,
      candidateSha: followup.candidateSha ?? ci?.candidateSha ?? null, prNumber: followup.prNumber ?? ci?.prNumber ?? null,
      dueAt: followup.dueAt, reason,
    }
  }

  function activeFollowups() { return store.list().filter(row => ACTIVE_STATUSES.has(row.status)) }
  function mark(followup, status, patch = {}, historyEntry = null) {
    return store.update(followup.issueKey, followup.id, draft => {
      if (!ACTIVE_STATUSES.has(draft.status)) return draft
      draft.status = status
      Object.assign(draft, patch)
      if (historyEntry) draft.history = [...(draft.history ?? []), historyEntry].slice(-30)
      return draft
    })
  }
  function evaluate(followup, { triggerable = true, currentHead } = {}) {
    const current = executionStore.getByIssue(followup.repoKey, followup.number) ?? null
    const evidence = evidenceFor(followup.repoKey, followup.number, current, { currentHead })
    const at = iso(now())
    if (evidence.state === 'ready') {
      if (followup.status !== 'ready') mark(followup, 'ready', { readyAt: at }, { kind: 'ready', at, reason: evidence.reason, deliveryId: evidence.deliveryId })
      return { ready: triggerable, evidence }
    }
    if (evidence.state === 'blocked') return { ready: false, blocked: true, evidence }
    if (evidence.state === 'unmet' || evidence.state === 'cancelled' || evidence.state === 'consumed' || evidence.state === 'awaiting-verification') {
      const status = evidence.state === 'cancelled' ? 'cancelled' : evidence.state === 'unmet' ? 'unmet' : evidence.state === 'consumed' ? 'consumed' : 'unverified'
      if (followup.status !== status) mark(followup, status, { finishedAt: at, finishReason: evidence.reason, ...(evidence.deliveryId ? { deliveryId: evidence.deliveryId } : {}) }, { kind: status, at, reason: evidence.reason })
      return { ready: false, evidence }
    }
    if (evidence.state === 'ci-pending') {
      if (followup.status !== 'delegated') mark(followup, 'delegated', { finishedAt: at, finishReason: evidence.reason }, { kind: 'delegated-ci-investigate', at, reason: evidence.reason })
      return { ready: false, evidence }
    }
    return { ready: false, evidence }
  }

  async function evaluateDue(followup, triggerable = true) {
    const { repoKey, number } = followup
    const record = executionStore.getByIssue(repoKey, number)
    const currentHead = followup.candidateSha ? await readHead(record?.worktreePath) : null
    const latest = store.active(followup.issueKey)
    if (disposed || !hiveGateOpen() || latest?.id !== followup.id) return { ready: false }
    return evaluate(latest, { triggerable, currentHead })
  }

  async function refreshOne(followup) {
    if (!refreshCi) return
    try { await refreshCi({ repoKey: followup.repoKey, number: followup.number, followupId: followup.id }) } catch { /* refresh failure leaves waits unknown and unmet stays waiting */ }
  }

  let pendingTick = null
  function triggerTick() {
    if (!requestTick) return Promise.resolve({ skipped: true, reason: 'no-request-tick' })
    if (!pendingTick) {
      pendingTick = Promise.resolve().then(() => requestTick()).catch(error => {
        try { logger?.warn?.('dsh-ghost-hive follow-up tick: ' + String(error?.stack ?? error)) } catch { /* optional */ }
        return { error: String(error?.message ?? error) }
      }).finally(() => { pendingTick = null })
    }
    return pendingTick
  }
  function reconcileDeliveries() {
    for (const followup of activeFollowups()) {
      const current = executionStore.getByIssue(followup.repoKey, followup.number) ?? null
      if (!current) continue
      const delivery = deliveryStateOf(current, followup.deliveryIdBase)
      const at = iso(now())
      if (delivery.state === 'consumed') mark(followup, 'consumed', { finishedAt: at, advancedAt: at, deliveryId: delivery.deliveryId, advancedBy: 'delivery-receipt' }, { kind: 'consumed', at, deliveryId: delivery.deliveryId, status: delivery.receipt?.status })
      else if (delivery.state === 'awaiting-verification') mark(followup, 'unverified', { finishedAt: at, deliveryId: delivery.deliveryId, finishReason: '投递状态 ' + delivery.receipt?.status + '，结果不明不重投' }, { kind: 'unverified', at, deliveryId: delivery.deliveryId })
    }
  }
  async function tickDue() {
    if (!hiveGateOpen()) {
      armTimer()
      return { shouldTick: false, tick: null, paused: true, reason: 'Hive 已停用或正在切换，保留一次性跟进等待恢复' }
    }
    let shouldTick = false
    const nowMs = now()
    for (const initial of activeFollowups()) {
      let followup = store.get(initial.issueKey, initial.id)
      if (!followup || !ACTIVE_STATUSES.has(followup.status)) continue
      const dueMs = Date.parse(followup.dueAt ?? '')
      if (followup.status === 'scheduled' && Number.isFinite(dueMs) && nowMs < dueMs) continue
      // At due time re-read the actual CI facts instead of trusting a possibly
      // stale ledger while a background poll is still in flight. The observation
      // hook and this timer share the scheduler's reservations + stable key.
      if (followup.status === 'scheduled') {
        await refreshOne(followup)
        followup = store.get(initial.issueKey, initial.id)
        if (!followup || !ACTIVE_STATUSES.has(followup.status)) continue
      }
      const outcome = await evaluateDue(followup)
      if (outcome.ready) shouldTick = true
    }
    let tick = null
    if (shouldTick) {
      tick = await triggerTick()
      reconcileDeliveries()
    }
    armTimer()
    return { shouldTick, tick }
  }

  let timer = null
  let disposed = false
  function clearTimer() { if (timer !== null) { clearTimeout(timer); timer = null } }
  function armTimer() {
    clearTimer()
    if (disposed) return
    const due = activeFollowups().filter(row => row.status === 'scheduled').map(row => Date.parse(row.dueAt ?? '')).filter(Number.isFinite)
    if (due.length === 0) return
    const delay = Math.max(0, Math.min(...due) - now())
    timer = setTimeout(() => {
      timer = null
      if (disposed) return
      tickDue().catch(error => { try { logger?.warn?.('dsh-ghost-hive follow-up timer: ' + String(error?.stack ?? error)) } catch { /* optional */ } })
    }, Math.min(delay === 0 ? BLOCKED_RETRY_MS : delay, 2_147_483_647))
    timer.unref?.()
  }

  async function scheduleCurrent(input) {
    const { repoKey, number } = parseFollowUpReference(input.reference)
    const record = executionStore.getByIssue(repoKey, number)
    const currentHead = record?.sessionId && record.sessionId === input.agent?.session?.id ? await readHead(record.worktreePath) : null
    return schedule(input, { currentHead, worktreePath: record?.worktreePath })
  }

  function schedule(input = {}, observed) {
    for (const key of PERIODIC_KEYS) {
      if (Object.prototype.hasOwnProperty.call(input ?? {}, key) && input[key] !== undefined && input[key] !== false && input[key] !== null) {
        throw new ExecutorFollowUpError('FOLLOWUP_PERIODIC_NOT_ALLOWED', '一次性跟进只允许单次定时，不接受周期/重复请求。')
      }
    }
    const agent = input.agent ?? null
    const session = agent?.session ?? null
    const header = session?.header ?? {}
    const sessionId = typeof session?.id === 'string' && session.id.trim() !== '' ? session.id : null
    if (!sessionId) throw new ExecutorFollowUpError('FOLLOWUP_SESSION_REQUIRED', '一次性跟进只能由当前执行者的主会话安排。')
    if (header.origin === 'subagent' || header.parentSession || agent?.parentSessionId || agent?.isSubagent === true) {
      throw new ExecutorFollowUpError('FOLLOWUP_SUBAGENT_FORBIDDEN', '子代理不能安排一次性跟进。')
    }
    const delaySeconds = input.delaySeconds
    if (!Number.isSafeInteger(delaySeconds) || delaySeconds < 1 || delaySeconds > MAX_FOLLOWUP_DELAY_SECONDS) {
      throw new ExecutorFollowUpError('FOLLOWUP_DELAY_INVALID', '跟进延迟必须是 1 到 ' + MAX_FOLLOWUP_DELAY_SECONDS + ' 秒之间的整数。')
    }
    const note = input.note === undefined || input.note === null ? '' : input.note
    if (typeof note !== 'string' || note.length > 500) throw new ExecutorFollowUpError('FOLLOWUP_NOTE_INVALID', '跟进说明必须是不超过 500 字的文本。')
    const ref = parseFollowUpReference(input.reference)
    if (!hiveGateOpen()) throw new ExecutorFollowUpError('FOLLOWUP_HIVE_DISABLED', 'Hive 已停用或正在切换，不能安排一次性跟进。')
    const intake = intakeStore.listTakeovers().find(item => item && item.spaceId && item.repoKey === ref.repoKey && item.number === ref.number) ?? null
    if (!intake) throw new ExecutorFollowUpError('FOLLOWUP_ISSUE_NOT_MANAGED', '工单 ' + ref.key + ' 尚未由 Hive 空间接管，不能安排一次性跟进。')
    const space = hiveStore?.getSpace?.(intake.spaceId) ?? store?.getSpace?.(intake.spaceId) ?? null
    const lifecycle = lifecycleOf({ spaceId: intake.spaceId })
    if (!space || lifecycle !== 'active') throw new ExecutorFollowUpError('FOLLOWUP_SPACE_INACTIVE', '所属空间不存在或非活跃（' + lifecycle + '），不能安排一次性跟进。')
    if (intake.startIntent?.requested !== true || intake.startIntent.revoked === true || intake.issueState === 'CLOSED' || intake.scope?.state === 'cancelled' || isSummaryIntake(intake) || intake.hold?.active === true || intake.queue?.hold) {
      throw new ExecutorFollowUpError('FOLLOWUP_ISSUE_NOT_ACTIVE', '工单已暂停、暂缓、取消、关闭或未获开工授权，不能安排一次性跟进。')
    }
    const record = executionStore.getByIssue(ref.repoKey, ref.number) ?? null
    if (!record || record.sessionId !== sessionId || record.spaceId !== intake.spaceId || record.repoKey !== ref.repoKey || record.number !== ref.number || record.issueKey !== ref.key) {
      throw new ExecutorFollowUpError('FOLLOWUP_NOT_CURRENT_EXECUTOR', '只有本工单当前有效执行者的主会话可以安排一次性跟进。')
    }
    if (record.manualGate?.active === true || record.authorizationStop?.active === true || record.autoResendBlocked === true || record.status === 'failed' || record.status === 'cancelled') {
      throw new ExecutorFollowUpError('FOLLOWUP_EXECUTION_HELD', '执行已人工停止、终止或被阻止自动续做，不能安排一次性跟进。')
    }
    const issueKey = ref.key
    const pending = store.active(issueKey)
    if (pending && (pending.executionId !== record.id || pending.sessionId !== sessionId
      || !waitEnded(pending, record, now()) || deliveryStateOf(record, pending.deliveryIdBase).state !== 'pending')) {
      throw new ExecutorFollowUpError('FOLLOWUP_ALREADY_SCHEDULED', '本工单已有待触发的一次性跟进，不能重复安排。')
    }
    if (observed && observed.worktreePath !== record.worktreePath) throw new ExecutorFollowUpError('FOLLOWUP_CI_STALE', '工作树已改变，请重新核实候选。')
    const ci = readCi({ repoKey: ref.repoKey, number: ref.number, issueKey, executionId: record.id, sessionId }, record, observed?.currentHead)
    if (ci?.stale === true) throw new ExecutorFollowUpError('FOLLOWUP_CI_STALE', '当前候选已过期，不能安排一次性跟进。')
    if (pending) cancel(issueKey, '先前等待已解除，不重复唤醒')
    const wait = record.registeredWait
    const waitRegisteredAt = wait?.active && wait.issueKey === issueKey && wait.sessionId === sessionId ? wait.registeredAt : null
    const id = store.allocateId(ref.number)
    const nowMs = now()
    const deliveryIdBase = 'hive-followup-' + ref.number + '-' + createHash('sha256').update(issueKey + ':' + id).digest('hex').slice(0, 16)
    const followup = {
      id, issueKey, repoKey: ref.repoKey, number: ref.number, spaceId: intake.spaceId, waitRegisteredAt,
      executionId: record.id, sessionId, candidateSha: ci?.candidateSha ?? null, prNumber: Number.isSafeInteger(ci?.prNumber) ? ci.prNumber : null,
      plannedCiWait: ci?.state === 'waiting' && isNonEmptyString(ci?.candidateSha) && Number.isSafeInteger(ci?.prNumber)
        && Array.isArray(ci?.remainingChecks) && ci.remainingChecks.length > 0
        && (ci.failedChecks === undefined || (Array.isArray(ci.failedChecks) && ci.failedChecks.length === 0)),
      note: note.trim(), requestedAt: iso(nowMs), dueAt: iso(nowMs + delaySeconds * 1000), delaySeconds,
      status: 'scheduled', deliveryIdBase, deliveryId: null, attempt: 0,
      history: [{ kind: 'scheduled', at: iso(nowMs), bySession: sessionId, delaySeconds, dueAt: iso(nowMs + delaySeconds * 1000), candidateSha: ci?.candidateSha ?? null }],
    }
    store.put(followup)
    armTimer()
    return { followUp: structuredClone(followup) }
  }

  function onCiObserved(repoKey, number, currentHead) {
    const issueKey = repoKey + '#' + number
    const followup = store.active(issueKey)
    if (!followup) return false
    const outcome = evaluate(followup, { currentHead })
    return outcome.ready === true
  }

  function noteResumeDelivered(payload = {}) {
    const { intake, record, delivery, decision } = payload
    if (!intake || !record || !delivery) return false
    if (delivery.status !== 'accepted' && delivery.status !== 'observed') return false
    const issueKey = intake.repoKey + '#' + intake.number
    const followup = store.active(issueKey)
    if (!followup) return false
    if (followup.executionId !== record.id || record.sessionId !== delivery.sessionId) return false
    if (followup.sessionId !== record.sessionId) return false
    const current = executionStore.getByIssue(intake.repoKey, intake.number) ?? null
    if (current && current.id !== record.id) return false
    const stored = (current?.deliveries ?? []).find(item => item.id === delivery.id)
    if (!stored || stored.sessionId !== delivery.sessionId) return false
    const at = iso(now())
    const advancedBy = decision?.followup?.followupId === followup.id ? 'followup-wake' : decision?.ci?.state === 'investigate' ? 'ci-investigate' : 'resume-wake'
    store.update(issueKey, followup.id, draft => {
      if (!ACTIVE_STATUSES.has(draft.status)) return draft
      draft.status = 'consumed'
      draft.deliveryId = delivery.id
      draft.advancedAt = at
      draft.finishedAt = at
      draft.advancedBy = advancedBy
      draft.history = [...(draft.history ?? []), { kind: 'consumed', at, deliveryId: delivery.id, sessionId: delivery.sessionId, advancedBy }].slice(-30)
      return draft
    })
    clearTimer()
    armTimer()
    return true
  }

  async function reconcileRestart({ trigger = true } = {}) {
    if (!hiveGateOpen()) {
      armTimer()
      return null
    }
    const nowMs = now()
    let shouldTick = false
    for (const initial of activeFollowups()) {
      let followup = store.get(initial.issueKey, initial.id)
      if (!followup || !ACTIVE_STATUSES.has(followup.status)) continue
      const current = executionStore.getByIssue(followup.repoKey, followup.number) ?? null
      if (current) {
        const delivery = deliveryStateOf(current, followup.deliveryIdBase)
        const at = iso(nowMs)
        if (delivery.state === 'consumed') { mark(followup, 'consumed', { finishedAt: at, advancedAt: at, deliveryId: delivery.deliveryId, advancedBy: 'restart-receipt' }, { kind: 'consumed', at, deliveryId: delivery.deliveryId, reason: '重启后核对到已送达回执' }); continue }
        if (delivery.state === 'awaiting-verification') { mark(followup, 'unverified', { finishedAt: at, deliveryId: delivery.deliveryId, finishReason: '重启后投递结果不明，不盲目重投' }, { kind: 'unverified', at, deliveryId: delivery.deliveryId }); continue }
      }
      const dueMs = Date.parse(followup.dueAt ?? '')
      const due = followup.status === 'ready' || (Number.isFinite(dueMs) && nowMs >= dueMs)
      if (!due) continue
      // Re-read the actual CI facts before deciding an offline-due follow-up.
      await refreshOne(followup)
      followup = store.get(initial.issueKey, initial.id)
      if (!followup || !ACTIVE_STATUSES.has(followup.status)) continue
      const outcome = await evaluateDue(followup, trigger)
      if (outcome.ready) shouldTick = true
    }
    let pending = null
    if (shouldTick) {
      pending = triggerTick().then(result => { reconcileDeliveries(); return result })
    }
    armTimer()
    return pending
  }

  function start(options = {}) {
    if (disposed) return Promise.resolve(null)
    return reconcileRestart(options)
  }
  function flush() { return pendingTick ?? Promise.resolve(null) }
  function dispose() { disposed = true; clearTimer() }
  function clearAll() { clearTimer(); store.clearAll(); pendingTick = null }
  function cancel(issueKey, reason = 'cancelled') {
    const followup = store.active(issueKey)
    if (!followup) return null
    return mark(followup, 'cancelled', { finishedAt: iso(now()), finishReason: String(reason) }, { kind: 'cancelled', at: iso(now()), reason: String(reason) })
  }
  if (autoStart) start()
  return { schedule, scheduleCurrent, evidenceFor, onCiObserved, noteResumeDelivered, start, tickDue, reconcileRestart, reconcileDeliveries, armTimer, flush, dispose, clearAll, cancel, store, maxDelaySeconds: MAX_FOLLOWUP_DELAY_SECONDS }
}

export default createExecutorFollowUpService
