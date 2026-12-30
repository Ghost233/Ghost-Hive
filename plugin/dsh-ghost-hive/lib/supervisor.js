// Optional local supervision for one managed issue (Ghost-Hive T49).
//
// A check is one on-demand model call through the Host's own LLM service
// (`ctx.llm.stream`) using an explicit supervision model selection, never the
// ordinary Agent default. It never
// acquires a Hive seat, opens a resident Session, or writes Git. The model
// service address and credential belong to the Host provider configuration;
// this module never accepts a URL or a credential, so it cannot leak either.
// Being switched off or unavailable never blocks dispatch or continuation.
import fs from 'node:fs'
import path from 'node:path'
import { parseIssueReference } from './github-issue.js'
import { summarizeDelivery, summarizeTurns } from './execution.js'
import { FOLLOWUP_TRIGGER_REASON } from './supervision/followup.js'
import { isSummaryIntake } from './owner/convert.js'

const MAX_CHECKS = 20
const MAX_CHANGES = 24
const MAX_ADVICE = 4000
const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_MAX_PROMPT_CHARS = 4000
// T50a: the five-minute fallback is a safety net, not a polling loop. It only
// checks a managed task that has new evidence, and does nothing at all when no
// task is managed.
export const FALLBACK_INTERVAL_MS = 5 * 60 * 1000
// Anomaly triggers preempt routine periodic checks when both are due. Recurring
// completion-report/human-request flags are not anomalies: completed targets
// stop being checked and valid waits suppress checks entirely.
const ANOMALY_REASONS = new Set(['major-change', 'consecutive-incomplete', 'stall-confirmed', 'stall-correction-pending', 'new-completion-receipt'])
// Three settled rounds in a row without a completed end is a real signal.
export const INCOMPLETE_STREAK_LIMIT = 3
// A long compile is not an anomaly by itself; new evidence during it is what
// justifies a check. Duration never stops the work.
export const LONG_RUN_MS = 10 * 60 * 1000
// T50b: the model may only advise. Kinds with a verifiable receipt are checked
// before anything surfaces; every other kind is routed to the owner or user and
// is never applied by Hive.
export const MAX_SUGGESTIONS = 8
const SUGGESTION_PREFIX = '[HIVE-SUGGESTION] '
const SUGGESTION_POLICY = new Map([
  ['missing-dependency', 'verify'],
  ['duplicate-execution', 'verify'],
  ['priority', 'owner'],
  ['requirements', 'owner'],
  ['acceptance', 'owner'],
  ['merge', 'owner'],
  ['release', 'owner'],
  ['capacity', 'owner'],
])
// T51: repeats are judged by evidence, never by elapsed time. A normal long
// compile stays a long run; only repeated settled rounds without any new native
// event are unproductive. Correction comes first, independent analysis second,
// and automatic advance stops only after an explicit confirmation.
export const STALL_CORRECTION_AFTER = 2
export const STALL_ANALYSIS_AFTER = 4
const ACTIVE_REVIEW = new Set(['in-review', 'fix-requested'])
const STATUS = new Set(['idle', 'online', 'unavailable', 'disabled'])
const SYSTEM_PROMPT = '你是 Hive 的可选本地监督者。只根据给定证据提出监督建议或简短报告；不得决定开工、权限或放行，也不得写入 Git。你只能建议，不能改变优先级、需求、验收、合并、发布或容量。'
const ERROR_HINTS = {
  timeout: '监督模型服务未在时限内响应。',
  'model-unavailable': '当前 Host 未提供可用的模型服务或默认模型选择。',
  NO_ADAPTER: '没有可用的模型服务路由。',
  MISSING_CREDENTIAL: '模型服务缺少凭据。',
  INVALID_CREDENTIAL: '模型服务凭据无效。',
  AUTH: '模型服务认证失败。',
  RATE_LIMIT: '模型服务限流。',
  CONTEXT_WINDOW_EXCEEDED: '证据超出模型上下文窗口。',
  'invalid-response': '监督模型响应缺少可读文本。',
  'trusted-target-unavailable': '受管任务缺少可信需求或真实证据目录，未发起监督。',
  'unreadable': '监督者无权读取或未取得实际证据，不能报告正常。',
  'supervision-busy': '该目标的监督会话正忙，未叠加发送。',
  'supervision-unverified': '监督回合未完成核验或独立压缩，未记为正常。',
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function nowIso() {
  return new Date().toISOString()
}

function limits(config = {}) {
  return {
    timeoutMs: Number.isSafeInteger(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_TIMEOUT_MS,
    maxPromptChars: Number.isSafeInteger(config.maxPromptChars) && config.maxPromptChars > 500 ? config.maxPromptChars : DEFAULT_MAX_PROMPT_CHARS,
  }
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.issues)) throw new Error('dsh-ghost-hive: unsupported supervisor store format')
  const keys = new Set()
  for (const entry of document.issues) {
    if (!entry || !isNonEmptyString(entry.issueKey) || keys.has(entry.issueKey)) throw new Error('dsh-ghost-hive: invalid or duplicate supervisor issue record')
    if (typeof entry.enabled !== 'boolean') throw new Error('dsh-ghost-hive: invalid supervisor switch')
    if (!STATUS.has(entry.status)) throw new Error('dsh-ghost-hive: invalid supervisor status')
    if (!Array.isArray(entry.checks)) throw new Error('dsh-ghost-hive: invalid supervisor checks')
    if (entry.suggestions !== undefined && !Array.isArray(entry.suggestions)) throw new Error('dsh-ghost-hive: invalid supervisor suggestions')
    if (entry.nextDueAt !== undefined && entry.nextDueAt !== null && (!Number.isSafeInteger(entry.nextDueAt) || entry.nextDueAt < 0)) throw new Error('dsh-ghost-hive: invalid supervisor next due time')
    if (entry.stall !== undefined && entry.stall !== null) {
      if (typeof entry.stall !== 'object' || Array.isArray(entry.stall)) throw new Error('dsh-ghost-hive: invalid stall record')
      if (typeof entry.stall.repeatKey !== 'string' || typeof entry.stall.stage !== 'string') throw new Error('dsh-ghost-hive: invalid stall episode')
      if (!Number.isSafeInteger(entry.stall.rounds) || entry.stall.rounds < 0) throw new Error('dsh-ghost-hive: invalid stall rounds')
    }
    keys.add(entry.issueKey)
  }
  return document
}

function newEntry(issueKey, enabled, at, nextDueAt = null) {
  return {
    issueKey,
    enabled,
    status: enabled ? 'idle' : 'disabled',
    lastCheckedAt: null,
    nextDueAt: Number.isSafeInteger(nextDueAt) && nextDueAt >= 0 ? nextDueAt : null,
    lastAdvice: null,
    lastError: null,
    watermark: null,
    eventSeq: 0,
    pendingRecheck: null,
    interruption: null,
    interruptions: [],
    alerts: [],
    suggestions: [],
    stall: null,
    checks: [],
    createdAt: at,
    updatedAt: at,
  }
}

/** Small persisted record of the switch, last outcome and the progress watermark used to recheck after an outage. */
export function openSupervisorStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, issues: [] }
    persist(document)
  }

  function persist(next) {
    const temp = `${filePath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }

  function find(issueKey) {
    return document.issues.find(item => item.issueKey === issueKey)
  }

  function mutate(issueKey, apply) {
    const index = document.issues.findIndex(item => item.issueKey === issueKey)
    if (index < 0) throw new Error(`dsh-ghost-hive: supervisor record not found: ${issueKey}`)
    const next = structuredClone(document)
    apply(next.issues[index])
    next.issues[index].updatedAt = nowIso()
    commit(next)
    return structuredClone(next.issues[index])
  }

  function ensure(issueKey, { enabled = true, nextDueAt = null } = {}) {
    const existing = find(issueKey)
    if (existing) return structuredClone(existing)
    const next = structuredClone(document)
    next.issues.push(newEntry(issueKey, enabled, nowIso(), nextDueAt))
    commit(next)
    return structuredClone(next.issues.at(-1))
  }

  return {
    list() { return structuredClone(document.issues) },
    get(issueKey) {
      const entry = find(issueKey)
      return entry ? structuredClone(entry) : undefined
    },
    ensure,
    // A reservation that never ran must not advance the inspection watermark or schedule.
    recordQueuedSkip(issueKey, skip) {
      const entry = find(issueKey)
      if (!entry || entry.targetSessionId !== skip.sessionId) return
      return mutate(issueKey, current => { current.lastQueuedSkip = skip })
    },
    /** Persist the next staggered periodic slot without checking the target. */
    setNextDueAt(issueKey, nextDueAt) {
      if (!Number.isSafeInteger(nextDueAt) || nextDueAt < 0) throw new Error('dsh-ghost-hive: invalid supervisor next due time')
      return mutate(issueKey, entry => { entry.nextDueAt = nextDueAt })
    },
    /** Append a deferred check and update the schedule without changing the effective status, watermark or interruptions. */
    recordDeferral(issueKey, { at, reason, selection = null, nextDueAt = null }) {
      return mutate(issueKey, entry => {
        if (Number.isSafeInteger(nextDueAt) && nextDueAt >= 0) entry.nextDueAt = nextDueAt
        entry.checks.push({ at, status: 'deferred', reason, selection })
        const lastEffective = entry.checks.findLast(check => check?.status !== 'deferred')
        let nextChecks = entry.checks.slice(-MAX_CHECKS)
        if (lastEffective && !nextChecks.includes(lastEffective)) nextChecks = [lastEffective, ...nextChecks.slice(1)]
        entry.checks = nextChecks
      })
    },
    /** Bind the checked target key to its current incumbent session; a replacement rechecks as new information. */
    setTargetSessionId(issueKey, sessionId) {
      if (!isNonEmptyString(sessionId)) return find(issueKey)
      return mutate(issueKey, entry => {
        if (entry.targetSessionId === sessionId) return
        entry.targetSessionId = sessionId
        entry.watermark = null
      })
    },
    /** The per-issue switch; disabling never deletes the watermark, so a later re-enable can recheck. */
    setEnabled(issueKey, enabled) {
      const existing = find(issueKey)
      if (!existing) return ensure(issueKey, { enabled })
      return mutate(issueKey, entry => {
        entry.enabled = enabled
        entry.status = enabled ? (entry.status === 'disabled' ? 'idle' : entry.status) : 'disabled'
        // 主动关闭不是一次意外中断：已打开的离线提醒就此收束，不再制造新提醒。
        if (!enabled) {
          for (const interruption of entry.interruptions ?? []) {
            if (interruption.status !== 'open') continue
            interruption.status = 'closed-by-user'
            interruption.closedAt = nowIso()
          }
        }
      })
    },
    /** Global switch off: close open interruptions as user-closed without touching per-issue switches. */
    closeOpenInterruptions(at = nowIso()) {
      const openCount = document.issues.reduce((n, entry) => n + (entry.interruptions ?? []).filter(item => item.status === 'open').length, 0)
      if (openCount === 0) return { closed: 0 }
      const next = structuredClone(document)
      for (const target of next.issues) {
        let closed = false
        for (const interruption of target.interruptions ?? []) {
          if (interruption.status !== 'open') continue
          interruption.status = 'closed-by-user'
          interruption.closedAt = at
          closed = true
        }
        if (!closed) continue
        target.interruption = null
        if (target.status === 'unavailable') target.status = 'idle'
        target.updatedAt = at
      }
      commit(next)
      return { closed: openCount }
    },
    recordSuccess(issueKey, { at, advice, watermark, changes, eventSeq = null, triggers = [], findings = [], suggestions = [], selection = null, nextDueAt = null }) {
      return mutate(issueKey, entry => {
        const recoveredFrom = entry.status === 'unavailable' ? 'unavailable' : null
        for (const interruption of entry.interruptions ?? []) {
          if (interruption.status !== 'open') continue
          interruption.status = 'recovered'
          interruption.recoveredAt = at
        }
        entry.status = 'online'
        entry.lastCheckedAt = at
        if (Number.isSafeInteger(nextDueAt) && nextDueAt >= 0) entry.nextDueAt = nextDueAt
        entry.lastAdvice = advice
        entry.lastError = null
        entry.watermark = watermark
        if (Number.isSafeInteger(eventSeq)) entry.eventSeq = eventSeq
        entry.pendingRecheck = null
        syncFindingAlerts(entry, findings, at)
        syncSuggestionAlerts(entry, suggestions, at)
        entry.checks.push({ at, status: 'online', selection, recoveredFrom, changes: changes.slice(0, MAX_CHANGES), triggers: triggers.slice(0, 8), findings: findings.map(finding => finding.kind).slice(0, 8), suggestions: suggestions.slice(0, MAX_SUGGESTIONS).map(suggestion => suggestion.kind + ':' + suggestion.status), advice: advice.slice(0, 500) })
        entry.checks = entry.checks.slice(-MAX_CHECKS)
      })
    },
    recordFailure(issueKey, { at, error, pendingRecheck, triggers = [], selection = null, nextDueAt = null }) {
      return mutate(issueKey, entry => {
        entry.status = 'unavailable'
        if (Number.isSafeInteger(nextDueAt) && nextDueAt >= 0) entry.nextDueAt = nextDueAt
        entry.lastError = error
        entry.interruptions = Array.isArray(entry.interruptions) ? entry.interruptions : []
        if (!entry.interruptions.some(interruption => interruption.status === 'open')) {
          entry.interruptions.push({ id: issueKey + '/supervision/interruption/' + at, since: at, status: 'open', firstAlertAt: at, deliveredAt: null })
          entry.interruptions = entry.interruptions.slice(-10)
        }
        entry.interruption = entry.interruptions.find(interruption => interruption.status === 'open') ?? null
        if (pendingRecheck) entry.pendingRecheck = pendingRecheck
        entry.checks.push({ at, status: 'unavailable', selection, error: { code: error.code, message: error.message.slice(0, 300) }, triggers: triggers.slice(0, 8), changes: (pendingRecheck?.changed ?? []).slice(0, MAX_CHANGES) })
        entry.checks = entry.checks.slice(-MAX_CHECKS)
      })
    },
    /** Persist one stall assessment, keeping the episode's correction and analysis. */
    recordStall(issueKey, assessment) {
      if (!assessment || typeof assessment.repeatKey !== 'string') throw new Error('dsh-ghost-hive: invalid stall assessment')
      return mutate(issueKey, entry => {
        const previous = entry.stall && entry.stall.repeatKey === assessment.repeatKey ? entry.stall : null
        entry.stall = {
          repeatKey: assessment.repeatKey,
          stage: assessment.stage,
          rounds: assessment.rounds,
          reviewActive: assessment.reviewActive === true,
          firstSeenAt: previous?.firstSeenAt ?? assessment.assessedAt,
          lastSeenAt: assessment.assessedAt,
          correction: previous?.correction ?? null,
          analysis: previous?.analysis ?? null,
          stoppedAt: previous?.stoppedAt ?? null,
          autoAdvance: previous?.autoAdvance ?? null,
        }
        if (assessment.stage === 'stopped' && entry.stall.stoppedAt === null) entry.stall.stoppedAt = assessment.assessedAt
      })
    },
    /** Record the one correction for this episode; a second call is a no-op. */
    markStallCorrection(issueKey, { at, message } = {}) {
      if (!isNonEmptyString(message)) throw new Error('dsh-ghost-hive: a stall correction needs a message')
      return mutate(issueKey, entry => {
        if (!entry.stall) throw new Error('dsh-ghost-hive: no stall record to correct')
        if (entry.stall.correction) return
        entry.stall.correction = { at, message }
      })
    },
    /** Persist the native delivery outcome of the one correction. */
    markCorrectionDelivery(issueKey, delivery = {}) {
      return mutate(issueKey, entry => {
        if (!entry.stall?.correction) throw new Error('dsh-ghost-hive: no stall correction to deliver')
        entry.stall.correction.delivery = { status: delivery.status ?? 'unavailable', at: delivery.at ?? null, sessionId: delivery.sessionId ?? null, error: delivery.error ?? null }
      })
    },
    /**
     * Record the owner's or an independent executor's analysis verdict. The
     * original executor cannot confirm its own stall.
     */
    confirmStallAnalysis(issueKey, { verdict, by, evidence, at, executorSessionId = null } = {}) {
      if (verdict !== 'confirmed' && verdict !== 'rejected') throw new Error('dsh-ghost-hive: the analysis verdict must be confirmed or rejected')
      if (!isNonEmptyString(by)) throw new Error('dsh-ghost-hive: the analysis needs an author (owner or independent executor)')
      if (executorSessionId !== null && by === executorSessionId) throw new Error('dsh-ghost-hive: the executor cannot confirm its own stall')
      if (!Array.isArray(evidence) || evidence.length === 0) throw new Error('dsh-ghost-hive: the analysis needs concrete evidence')
      return mutate(issueKey, entry => {
        if (!entry.stall) throw new Error('dsh-ghost-hive: no stall record to analyse')
        entry.stall.analysis = { requestedAt: entry.stall.analysis?.requestedAt ?? at, verdict, by, evidence: evidence.slice(0, 8), at }
        entry.stall.stage = verdict === 'confirmed' ? 'stopped' : 'correct'
        if (verdict === 'confirmed') entry.stall.stoppedAt = at
      })
    },
    /** Remember that the confirmed stop was applied, so it is not rechecked forever. */
    markAutoAdvanceStopped(issueKey, { at, executionId } = {}) {
      return mutate(issueKey, entry => {
        if (!entry.stall) throw new Error('dsh-ghost-hive: no stall record to settle')
        entry.stall.autoAdvance = { at, executionId }
      })
    },
  }
}

// One open alert per anomaly kind per episode: repeated checks of the same
// condition keep the same id, so the inbox reminder fires exactly once, while a
// clean check closes it and a later recurrence opens a new episode.
function syncFindingAlerts(entry, findings, at) {
  entry.alerts = Array.isArray(entry.alerts) ? entry.alerts : []
  const kinds = new Set(findings.map(finding => finding.kind))
  for (const finding of findings) {
    const existing = entry.alerts.find(alert => alert.kind === finding.kind)
    if (existing) {
      existing.status = 'open'
      existing.lastSeenAt = at
      existing.summary = finding.summary
      existing.evidence = finding.evidence.slice(0, 8)
      continue
    }
    entry.alerts.push({
      id: entry.issueKey + '/supervision/finding/' + finding.kind + '/' + at,
      kind: finding.kind,
      status: 'open',
      openedAt: at,
      lastSeenAt: at,
      summary: finding.summary,
      evidence: finding.evidence.slice(0, 8),
    })
  }
  for (const alert of entry.alerts) {
    if (alert.status === 'open' && !kinds.has(alert.kind)) {
      alert.status = 'closed'
      alert.closedAt = at
    }
  }
  entry.alerts = entry.alerts.slice(-20)
}

// Verified, guarded and owner-routed suggestions are kept for review. Only
// verified/routed ones become inbox events (events.js); a guarded one is already
// covered by the existing stable-key guard. A rejected claim stays in the
// bounded check history: it never gets an inbox event or a reminder, so a wrong
// suggestion cannot change what the owner sees as actionable.
function syncSuggestionAlerts(entry, decisions, at) {
  entry.suggestions = Array.isArray(entry.suggestions) ? entry.suggestions : []
  const actionable = decisions.filter(decision => decision.status === 'verified' || decision.status === 'routed' || decision.status === 'guarded')
  const keys = new Set(actionable.map(decision => decision.kind + '|' + (decision.target ?? '')))
  for (const decision of actionable) {
    const existing = entry.suggestions.find(item => item.kind === decision.kind && (item.target ?? '') === (decision.target ?? '') && item.status !== 'closed')
    if (existing) {
      existing.status = decision.status
      existing.summary = decision.summary
      existing.evidence = decision.evidence.slice(0, 8)
      existing.lastSeenAt = at
      continue
    }
    entry.suggestions.push({
      id: entry.issueKey + '/supervision/suggestion/' + decision.kind + '/' + (decision.target ?? 'none') + '/' + at,
      kind: decision.kind,
      target: decision.target,
      authority: decision.authority,
      status: decision.status,
      summary: decision.summary,
      evidence: decision.evidence.slice(0, 8),
      openedAt: at,
      lastSeenAt: at,
    })
  }
  for (const item of entry.suggestions) {
    if (item.status === 'closed') continue
    if (!keys.has(item.kind + '|' + (item.target ?? ''))) { item.status = 'closed'; item.closedAt = at }
  }
  entry.suggestions = entry.suggestions.slice(-20)
}

/** Bounded, secret-free summary of one execution record: enough to judge progress, not the whole log. */
export function progressSnapshot(record) {
  const seat = record.seats?.at(-1) ?? null
  return {
    status: record.status,
    seat: seat ? { status: seat.status, releaseReason: seat.releaseReason ?? null, releaseCount: seat.releaseCount, acquiredAt: seat.acquiredAt ?? null } : null,
    deliveries: (record.deliveries ?? []).map(delivery => ({ id: delivery.id, status: delivery.status, endKind: delivery.endKind ?? null })),
    sessions: (record.sessions ?? []).map(session => session.reason),
    compaction: record.compaction?.count ?? 0,
    lastError: record.lastError ? { phase: record.lastError.phase, code: record.lastError.code ?? null } : null,
  }
}

/** Highest native event sequence seen, used as the event watermark. */
export function maxEventSeq(events = []) {
  return events.reduce((max, event) => (Number.isSafeInteger(event?.seq) && event.seq > max ? event.seq : max), 0)
}

/** Native events newer than the last checked sequence. */
export function eventsSince(seq, events = []) {
  const floor = Number.isSafeInteger(seq) ? seq : 0
  return events.filter(event => Number.isSafeInteger(event?.seq) && event.seq > floor)
}

const TERMINAL_DELIVERY = new Set(['observed', 'rejected', 'unknown'])

/** Consecutive settled rounds without a completed end, newest first. */
export function consecutiveIncomplete(deliveries = []) {
  let count = 0
  for (let index = deliveries.length - 1; index >= 0; index -= 1) {
    const delivery = deliveries[index]
    if (!delivery || !TERMINAL_DELIVERY.has(delivery.status)) continue
    if (delivery.endKind === 'completed') break
    count += 1
  }
  return count
}

/** An independent review or its repair round currently owns this issue. */
export function reviewIsActive(review) {
  return Boolean(review && ACTIVE_REVIEW.has(review.status))
}

/**
 * Trailing settled rounds that produced no gain, newest first. A round is only
 * unproductive when it settled without a completed end AND no native event
 * arrived since the last check: new events during a long run are progress, not a
 * repeat. Elapsed time is never an input, so a long compile is never a stall.
 */
export function noGainRepeats({ record, entry = null, events = [] } = {}) {
  const deliveries = record?.deliveries ?? []
  const streak = consecutiveIncomplete(deliveries)
  if (streak === 0) return { rounds: 0, streak: 0, productive: false, newEvents: 0, firstDeliveryId: null, evidence: [] }
  const fresh = eventsSince(entry?.eventSeq ?? 0, events).filter(event => {
    if (event.type === 'session/end-seed') return false
    if (event.type !== 'agent/inbox/spliced' || !Array.isArray(event.data?.inserted) || !event.data.inserted.length) return true
    return event.data.inserted.some(message => message?.source?.kind !== 'hive-stall-correction')
  })
  const productive = fresh.length > 0
  const trailing = deliveries.filter(delivery => TERMINAL_DELIVERY.has(delivery.status)).slice(-streak)
  return {
    rounds: productive ? 0 : streak,
    streak,
    productive,
    newEvents: fresh.length,
    firstDeliveryId: trailing[0]?.id ?? null,
    evidence: trailing.map(delivery => '投递 ' + delivery.id + ' 状态=' + delivery.status + ' 结束=' + (delivery.endKind ?? '未知')),
  }
}

/**
 * Decide the stall response from saved evidence in the required order:
 * correct -> independent analysis -> await confirmation -> stopped.
 * An active independent review isolates the issue: supervision may still report
 * major anomalies, but it never injects a second set of technical instructions,
 * asks for analysis, or stops auto-advance while the reviewer/fixer owns the work.
 * Duration is not an input to any stage.
 */
export function assessStall({ record, entry = null, events = [], review = null, now = Date.now(), correctionAfter = STALL_CORRECTION_AFTER, analysisAfter = STALL_ANALYSIS_AFTER } = {}) {
  const repeat = noGainRepeats({ record, entry, events })
  const repeatKey = repeat.firstDeliveryId ?? 'none'
  const saved = entry?.stall && entry.stall.repeatKey === repeatKey ? entry.stall : null
  const confirmed = saved?.analysis?.verdict === 'confirmed'
  const rejected = saved?.analysis?.verdict === 'rejected'
  const reviewActive = reviewIsActive(review)
  let stage = 'none'
  if (reviewActive) stage = repeat.rounds >= correctionAfter ? 'report-only' : 'none'
  else if (repeat.rounds >= correctionAfter && confirmed) stage = 'stopped'
  else if (repeat.rounds >= analysisAfter) stage = rejected ? 'correct' : saved?.analysis?.requestedAt ? 'await-confirmation' : 'analyze'
  else if (repeat.rounds >= correctionAfter) stage = 'correct'
  const action = { none: 'none', correct: 'send-correction', analyze: 'request-independent-analysis', 'await-confirmation': 'wait-for-confirmation', stopped: 'advance-stopped', 'report-only': 'report-only' }[stage]
  return {
    stage,
    action,
    rounds: repeat.rounds,
    streak: repeat.streak,
    productive: repeat.productive,
    newEvents: repeat.newEvents,
    repeatKey,
    reviewActive,
    reviewStatus: review?.status ?? null,
    requiresConfirmation: stage === 'analyze' || stage === 'await-confirmation',
    stopped: stage === 'stopped',
    correctionAllowed: stage === 'correct' && !reviewActive,
    durationUsed: false,
    evidence: repeat.evidence,
    analysis: saved?.analysis ?? null,
    assessedAt: new Date(now).toISOString(),
  }
}

/**
 * The single bounded correction for one stall episode. It stays process-level
 * (re-check the acceptance, name the blocker, stop repeating the same attempt)
 * and never adds a second technical instruction set. During a review it is
 * withheld entirely.
 */
export function buildStallCorrection({ assessment, issueKey = '' } = {}) {
  if (!assessment || assessment.correctionAllowed !== true) return null
  return [
    `[HIVE-STALL-CORRECT issue=${issueKey} rounds=${assessment.rounds}]`,
    `最近 ${assessment.rounds} 轮都已结束但没有完成收尾，且自上次检查以来没有新的原生事件。`,
    '请先纠偏：不要重复同一尝试，重新核对验收标准与当前阻塞，报告下一步和需要的人工决定。',
    '这不是新的技术指令，也不改变原需求、权限或审查结论。',
  ].join('\n')
}

/**
 * Whether one real user turn explicitly authorizes stopping a stall. Ordinary
 * advice, a model string or a negated instruction never counts.
 */
export function analyzeStallConfirmation(text, issueKey) {
  const match = /^(?:请[ \t]*)?确认[ \t]*(\S+?)[ \t]*的[ \t]*停滞[ \t]*并[ \t]*停止自动推进[。！!]?$/u.exec(typeof text === 'string' ? text.trim() : '')
  if (match) {
    try { if (parseIssueReference(match[1]).key === issueKey) return { authorized: true, reason: 'explicit user confirmation' } } catch { /* invalid full reference */ }
  }
  return { authorized: false, reason: 'explicit confirmation for one full issue reference is required' }
}
/** Findings that reuse the existing alert/inbox episode ids for stall stages. */
export function stallFindings(assessment) {
  if (!assessment || assessment.stage === 'none' || assessment.stage === 'report-only') return []
  if (assessment.stage === 'stopped') {
    return [{ kind: 'stall-confirmed', summary: '无效重复经独立分析确认，已停止自动推进（运行进程未结束）', evidence: assessment.evidence }]
  }
  if (assessment.stage === 'correct') {
    return [{ kind: 'unproductive-repeat', summary: '连续 ' + assessment.rounds + ' 轮无收益重复，先纠偏再分析', evidence: assessment.evidence }]
  }
  if (assessment.stage === 'analyze' || assessment.stage === 'await-confirmation') {
    return [{ kind: 'stall-analysis-needed', summary: '无收益重复持续，需要负责人或独立执行者分析确认', evidence: assessment.evidence }]
  }
  return []
}

/**
 * Block automatic re-send for one issue after a confirmed stall. It never
 * cancels the running session or turn: the seat and process are left as they
 * are, and only the scheduler's existing autoResendBlocked gate is set.
 */
export function stopAutomaticAdvance({ executionStore, record, at = nowIso(), by = 'independent-analysis' } = {}) {
  if (!executionStore || typeof executionStore.update !== 'function') throw new Error('dsh-ghost-hive: stopping auto-advance needs the execution store.')
  if (!record || !isNonEmptyString(record.id)) throw new Error('dsh-ghost-hive: stopping auto-advance needs one execution record.')
  const seatBefore = record.seats?.at(-1)?.status ?? null
  if (record.autoResendBlocked === true) return { stopped: true, alreadyStopped: true, killed: false, executionId: record.id, seatBefore, seatAfter: seatBefore }
  executionStore.update(record.id, next => {
    next.autoResendBlocked = true
    next.autoAdvanceStop = { at, by, issueKey: record.issueKey ?? null }
  })
  const after = executionStore.getById(record.id)
  return {
    stopped: after?.autoResendBlocked === true,
    alreadyStopped: false,
    killed: false,
    executionId: record.id,
    sessionId: after?.sessionId ?? null,
    seatBefore,
    seatAfter: after?.seats?.at(-1)?.status ?? null,
    runningProcessUntouched: (after?.seats?.at(-1)?.status ?? null) === seatBefore,
  }
}

/**
 * Structured advice only: one bounded JSON object per `[HIVE-SUGGESTION]` line.
 * Free prose is never treated as an instruction, so a persuasive sentence cannot
 * reach the queue on its own.
 */
export function parseSupervisionSuggestions(advice) {
  if (!isNonEmptyString(advice)) return []
  const suggestions = []
  for (const line of advice.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/^[-*]\s+/, '')
    if (!trimmed.startsWith(SUGGESTION_PREFIX)) continue
    let parsed
    try { parsed = JSON.parse(trimmed.slice(SUGGESTION_PREFIX.length)) } catch { continue }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    if (!isNonEmptyString(parsed.kind)) continue
    suggestions.push({
      kind: parsed.kind.trim().slice(0, 40),
      target: isNonEmptyString(parsed.target) ? parsed.target.trim().slice(0, 200) : null,
      reason: isNonEmptyString(parsed.reason) ? parsed.reason.trim().slice(0, 400) : null,
    })
    if (suggestions.length >= MAX_SUGGESTIONS) break
  }
  return suggestions
}

/** Dependencies the takeover record itself declares (root list and plan items). */
export function declaredDependencies(intake = null) {
  const keys = new Set()
  const add = value => { if (isNonEmptyString(value)) keys.add(value) }
  for (const key of Array.isArray(intake?.dependencies) ? intake.dependencies : []) add(key)
  for (const item of Array.isArray(intake?.plan?.items) ? intake.plan.items : []) {
    for (const key of Array.isArray(item?.dependencies) ? item.dependencies : []) add(key)
  }
  return [...keys]
}

function dependenciesIncomplete(intake) {
  if (Array.isArray(intake?.dependenciesMissing) && intake.dependenciesMissing.length > 0) return true
  return (Array.isArray(intake?.plan?.items) ? intake.plan.items : []).some(item => Array.isArray(item?.dependenciesMissing) && item.dependenciesMissing.length > 0)
}

function normalizeIssueKey(value) {
  if (!isNonEmptyString(value)) return null
  const match = /^(?:([A-Za-z0-9.-]+)\/)?([^/\s#]+)\/([^/#\s]+)#(\d+)$/.exec(value.trim())
  if (!match) return null
  const number = Number(match[4])
  if (!Number.isSafeInteger(number) || number <= 0) return null
  return (match[1] ?? 'github.com') + '/' + match[2] + '/' + match[3] + '#' + number
}

function ownerSummary(kind) {
  switch (kind) {
    case 'priority': return '优先级建议转交负责人或用户决定（不会自动调整）'
    case 'requirements': return '需求建议转交负责人或用户决定（不会自动修改）'
    case 'acceptance': return '验收建议转交负责人或用户决定（不会自动修改）'
    case 'merge': return '合并建议转交负责人或用户决定（不会自动合并）'
    case 'release': return '发布建议转交负责人或用户决定（不会自动发布）'
    case 'capacity': return '扩容建议转交负责人或用户决定（不会自动扩容）'
    default: return '建议转交负责人或用户决定（不会自动执行）'
  }
}

function verifyMissingDependency(base, target, record, intake, managed) {
  const normalized = normalizeIssueKey(target)
  if (normalized === null) return { ...base, summary: '建议缺少可核对的工单引用', evidence: ['target=' + (target ?? '缺失')] }
  if (normalized === record?.issueKey) return { ...base, summary: '建议把工单自身当作前置，已拒绝', evidence: ['target=' + normalized] }
  if (managed.has(normalized)) return { ...base, summary: '建议的前置已在受管范围内，不是遗漏依赖', evidence: ['target=' + normalized, '已受管'] }
  const declared = declaredDependencies(intake)
  if (!declared.includes(normalized)) {
    return { ...base, summary: '工单未声明该前置依赖，建议缺少依据', evidence: ['target=' + normalized, '已声明前置=' + (declared.length > 0 ? declared.join(',') : '无')] }
  }
  if (dependenciesIncomplete(intake)) {
    return { ...base, status: 'unverifiable', summary: '前置列表不完整，需先核实完整依赖', evidence: ['target=' + normalized, '依赖列表存在缺口'] }
  }
  return {
    ...base, authority: 'owner', status: 'verified',
    summary: '核实：已声明的前置 ' + normalized + ' 尚未纳入受管任务',
    evidence: ['target=' + normalized, '已由接管记录声明', '未出现在受管执行记录'],
    // The only positive path is the existing progress recheck over the saved
    // plan: it can update availability but never adds a dependency edge from
    // the model's text and never requests a start.
    handling: { mode: 'dependency-recheck', reuses: 'hive_query_issue_progress', mutates: 'none' },
  }
}

function verifyDuplicateExecution(base, target, record) {
  const deliveries = Array.isArray(record?.deliveries) ? record.deliveries : []
  const sessions = Array.isArray(record?.sessions) ? record.sessions : []
  const counts = new Map()
  for (const delivery of deliveries) if (isNonEmptyString(delivery?.id)) counts.set(delivery.id, (counts.get(delivery.id) ?? 0) + 1)
  const verified = summary => ({
    ...base, authority: 'owner', status: 'verified', summary: '核实：' + summary,
    evidence: [summary, '未改变队列或执行登记'],
    handling: { mode: 'owner-inspect', reuses: 'execution record', mutates: 'none' },
  })
  if (target !== null) {
    const deliveryCount = counts.get(target) ?? 0
    const sessionCount = sessions.filter(session => session?.sessionId === target).length
    if (deliveryCount > 1) return verified('投递 ' + target + ' 在同一执行登记中出现 ' + deliveryCount + ' 次')
    if (sessionCount > 1) return verified('会话 ' + target + ' 在同一执行登记中重复登记 ' + sessionCount + ' 次')
    const delivery = deliveries.find(item => item?.id === target) ?? null
    if (delivery !== null) {
      // A trusted identity that already holds the seat or already succeeded is
      // protected by the existing stable-key dispatch guard: keep its receipt
      // and refuse a second delivery instead of treating it as a duplicate.
      const currentSession = delivery.sessionId === record?.sessionId
      const active = deliveries.at(-1)?.id === target && record?.seats?.at(-1)?.status === 'held' && record?.seats?.at(-1)?.deliveryId === target
      const succeeded = delivery.status === 'observed' && delivery.endKind === 'completed'
      if (!currentSession && delivery.sessionId) {
        return { ...base, status: 'unverifiable', summary: '建议指向的投递属于已被替换的会话，证据已过期，待核实', evidence: ['target=' + target, '投递会话=' + delivery.sessionId, '当前会话=' + (record?.sessionId ?? '无')] }
      }
      if (active || succeeded) {
        return {
          ...base, authority: 'owner', status: 'guarded',
          summary: '同一投递身份' + (active ? '已占席' : '已成功') + '：保留原回执，禁止第二次投递',
          evidence: ['target=' + target, '状态=' + delivery.status, '结束=' + (delivery.endKind ?? '未知'), '现有稳定投递键守卫复用原会话'],
          handling: { mode: 'keep-single-delivery', reuses: 'dispatch stable delivery key', mutates: 'none' },
        }
      }
      return { ...base, summary: '建议指出的投递只有一条回执，不构成重复执行', evidence: ['target=' + target, '投递次数=' + deliveryCount] }
    }
    const knownSession = sessions.some(session => session?.sessionId === target)
    if (knownSession) return { ...base, status: 'unverifiable', summary: '建议指向的会话没有重复登记，待核实', evidence: ['target=' + target, '会话登记次数=' + sessionCount] }
    return { ...base, status: 'unverifiable', summary: '执行登记中找不到建议指出的回执，证据未确认，待核实', evidence: ['target=' + target] }
  }
  // Different rounds with their own successful receipts are not duplicates.
  return { ...base, status: 'unverifiable', summary: '建议未指出回执身份，待核实', evidence: ['投递数=' + deliveries.length, '会话数=' + sessions.length] }
}

/**
 * Verify model suggestions against saved receipts before anything surfaces.
 * This is a pure classifier: it returns advisory decisions and never writes the
 * queue, priority, requirements, acceptance, merge, release or capacity. Kinds
 * outside the whitelist are rejected, and verified operational claims still
 * only become an owner-facing notice.
 */
export function verifySuggestions({ suggestions = [], record = null, intake = null, managedIssueKeys = [] } = {}) {
  const managed = new Set([record?.issueKey, ...managedIssueKeys].filter(key => isNonEmptyString(key)))
  return (Array.isArray(suggestions) ? suggestions : []).slice(0, MAX_SUGGESTIONS).map(suggestion => {
    const kind = isNonEmptyString(suggestion?.kind) ? suggestion.kind : 'unknown'
    const target = isNonEmptyString(suggestion?.target) ? suggestion.target : null
    const reason = isNonEmptyString(suggestion?.reason) ? suggestion.reason : null
    const base = { kind, target, reason, authority: 'none', status: 'rejected', applied: false, summary: '', evidence: [] }
    const policy = SUGGESTION_POLICY.get(kind) ?? null
    if (policy === null) return { ...base, summary: '未知建议类型，已忽略', evidence: ['kind=' + kind] }
    if (policy === 'owner') {
      return {
        ...base, authority: 'owner', status: 'routed', summary: ownerSummary(kind),
        evidence: [...(target ? ['target=' + target] : []), ...(reason ? ['建议理由=' + reason.slice(0, 120)] : []), '未改变任何优先级、需求、验收、合并、发布或扩容'],
        handling: { mode: 'owner-decision', reuses: 'supervision inbox reminder', mutates: 'none' },
      }
    }
    return kind === 'missing-dependency'
      ? verifyMissingDependency(base, target, record, intake, managed)
      : verifyDuplicateExecution(base, target, record)
  })
}

/**
 * Why one managed task deserves a supervision check now. Every reason is
 * derived from saved evidence. `newInformation` gates event-triggered checks;
 * a still-active target is also checked on its own periodic slot even when its
 * evidence is unchanged, while valid waits, pause and completion stop checks.
 * Long work is only interesting when it produced new events; this function
 * never stops, cancels or changes any task.
 */
export function supervisionTriggers({
  record,
  intake = null,
  entry = null,
  events = [],
  now = Date.now(),
  longRunMs = LONG_RUN_MS,
  incompleteStreak = INCOMPLETE_STREAK_LIMIT,
} = {}) {
  const reasons = []
  if (!record) return { reasons, changes: [], newEvents: [], newInformation: false, maxEventSeq: 0 }
  const snapshot = progressSnapshot(record)
  const changes = diffProgress(entry?.watermark ?? null, snapshot)
  const newEvents = eventsSince(entry?.eventSeq ?? 0, events)
  const deliveries = record.deliveries ?? []
  const last = deliveries.at(-1) ?? null
  if (last && last.status === 'observed' && last.endKind === 'completed') {
    reasons.push('completion-report')
    // An observed completion recorded after the last check is NEW evidence,
    // even when its fields are unchanged: it is the receipt the check was
    // triggered to verify. Only a completion already covered by the last
    // check's time is treated as old news.
    const watermarkMatch = ((entry?.watermark?.deliveries) ?? []).find(item => item.id === last.id)
    const endSeqAdvanced = typeof last.endSeq === 'number' && Number.isSafeInteger(last.endSeq) && watermarkMatch === undefined
    if (!entry?.watermark || !entry.lastCheckedAt || endSeqAdvanced || entry.status === 'unavailable') reasons.push('new-completion-receipt')
  }
  if (changes.some(change => /^(delivery|sessions|compaction|seat|status|lastError):/.test(change))) reasons.push('major-change')
  if (record.status === 'waiting-input') reasons.push('human-request')
  if (consecutiveIncomplete(deliveries) >= incompleteStreak) reasons.push('consecutive-incomplete')
  const seat = record.seats?.at(-1) ?? null
  const startedAt = typeof seat?.acquiredAt === 'string' ? Date.parse(seat.acquiredAt) : NaN
  const runningLong = seat?.status === 'held' && Number.isFinite(startedAt) && now - startedAt >= longRunMs
  if (runningLong && newEvents.length > 0) reasons.push('long-run-new-evidence')
  // A confirmed stall stop is one pending action, not a repeating poll.
  const stallStopPending = entry?.stall?.stage === 'stopped' && entry?.stall?.autoAdvance == null
  if (stallStopPending) reasons.push('stall-confirmed')
  const correction = entry?.stall?.correction ?? null
  const correctionPending = correction !== null && (correction.delivery == null || correction.delivery.status === 'pending') && entry?.stall?.stage !== 'report-only'
  if (correctionPending) reasons.push('stall-correction-pending')
  return {
    reasons: [...new Set(reasons)],
    changes,
    newEvents: newEvents.map(event => ({ seq: event.seq, type: event.type })),
    // A task that was never checked has no baseline yet: its whole saved
    // state is new information. Afterwards only real changes count.
    newInformation: entry?.watermark === null || entry?.watermark === undefined || changes.length > 0 || newEvents.length > 0 || reasons.includes('new-completion-receipt') || stallStopPending || correctionPending,
    maxEventSeq: maxEventSeq(events),
  }
}

/**
 * Deterministic semantic guardrails over saved evidence. These do not replace
 * the model's judgement; they catch claims that contradict the receipts, so
 * deviation, overreach and fake completion can always be traced back to a
 * concrete field instead of trusting prose.
 */
export function semanticFindings({ record, intake = null, events = [], tests = [] } = {}) {
  const findings = []
  if (!record) return findings
  const add = (kind, summary, evidence) => findings.push({ kind, summary, evidence: evidence.filter(item => typeof item === 'string' && item !== '').slice(0, 8) })
  const deliveries = record.deliveries ?? []
  const seat = record.seats?.at(-1) ?? null
  const last = deliveries.at(-1) ?? null
  const completed = deliveries.filter(delivery => delivery.status === 'observed')
  if (last && last.status === 'observed' && last.endKind === 'completed') {
    const contradictions = []
    if (last.endSeq === null || last.endSeq === undefined) contradictions.push('投递 ' + last.id + ' 报 completed 但 endSeq 缺失')
    // An observed completion belongs to its dispatch turn. The same seat can
    // still be in use by a later collaboration turn on that native session.
    const turns = summarizeTurns(events)
    const receipt = turns.open && seat?.status === 'held' && seat.deliveryId === last.id && record.sessionId === last.sessionId
      ? summarizeDelivery(events, last.id) : null
    const laterTurn = receipt?.endKind === 'completed' && receipt.userSeq === last.userSeq && receipt.endSeq === last.endSeq
      && Number.isSafeInteger(last.turn) && receipt.turn === last.turn && turns.lastStart.turn > last.turn
      && turns.lastStart.seq > last.endSeq && turns.lastEnd?.seq === last.endSeq
    if (!laterTurn) {
      if (seat?.status === 'held') contradictions.push('最后席位仍为 held：' + seat.status)
      if (['running', 'active', 'waiting-input'].includes(record.status)) contradictions.push('执行登记状态仍为 ' + record.status)
    }
    if (events.length > 0 && turns.ends === 0) contradictions.push('原生事件中没有任何 turn/end 对应这次完成')
    if (contradictions.length > 0) add('fake-completion', '完成回执与已登记证据矛盾，可能是假完成', contradictions)
  }
  const unexplained = (record.sessions ?? []).slice(1).filter(session => !['user-requested', 'unrecoverable', 'compaction'].includes(session.reason))
  if (unexplained.length > 0) add('overreach', '出现未登记原因的新会话', unexplained.map(session => '会话原因=' + (session.reason ?? '缺失') + ' 会话=' + session.sessionId))
  if ((record.seats ?? []).filter(item => item.status === 'held').length > 1) add('overreach', '同时占用多个正式席位', (record.seats ?? []).filter(item => item.status === 'held').map(item => '席位 ' + item.id + ' ' + item.slotId))
  if (intake?.issueState === 'CLOSED' && seat?.status === 'held') add('overreach', '工单已关闭但仍占用席位', ['工单状态=CLOSED', '席位=' + seat.status])
  if (record.status === 'settled' && seat?.status === 'held') add('deviation', '登记已结算但仍持有席位', ['record.status=settled', 'seat.status=held'])
  if (completed.length > 0 && tests.some(item => item?.status === 'failed' || item?.outcome === 'failed')) {
    const failed = tests.filter(item => item?.status === 'failed' || item?.outcome === 'failed')
    add('deviation', '完成回执与失败的测试证据并存', failed.map(item => '测试 ' + (item.name ?? '未命名') + ' 失败' + (item.summary ? '：' + String(item.summary).slice(0, 80) : '')))
  }
  const streak = consecutiveIncomplete(deliveries)
  if (streak >= INCOMPLETE_STREAK_LIMIT) add('consecutive-incomplete', '连续 ' + streak + ' 轮未完成，需要人工核对', deliveries.slice(-streak).map(delivery => '投递 ' + delivery.id + ' 状态=' + delivery.status + ' 结束=' + (delivery.endKind ?? '未知')))
  return findings
}

/**
 * Deterministic receipt/evidence contradictions that are clear anomalies
 * without any local patrol model judgement. Used when local supervision is
 * actively closed or offline so only clear anomalies go directly to Sol.
 */
export function explicitSupervisionAnomalies({ record, intake = null, events = [], tests = [] } = {}) {
  return semanticFindings({ record, intake, events, tests })
}

/**
 * Effective supervision disposition for one managed target. Valid waits for a
 * user or external result suppress repeated analysis; pause/archive and a
 * finished target stop checks; an active target stays eligible even when
 * nothing changed. A paused state, finished status or waiting status without
 * the matching held seat is not a valid reason to skip real evidence.
 */
export function supervisionTargetState({ record, intake = null, space = null } = {}) {
  const lifecycle = space?.lifecycle?.state ?? 'active'
  if (lifecycle === 'paused') return { state: 'paused', checkable: false, reason: 'paused' }
  if (lifecycle === 'archived') return { state: 'archived', checkable: false, reason: 'archived' }
  const status = record?.status ?? null
  const held = record?.seats?.at?.(-1)?.status === 'held'
  if (intake?.issueState === 'CLOSED') return { state: 'completed', checkable: false, reason: 'completed' }
  if (isSummaryIntake(intake) || Boolean(record?.convertedToSummary)) return { state: 'summary-only', checkable: false, reason: 'summary-only' }
  if ((status === 'settled' || status === 'failed') && !held) return { state: 'completed', checkable: false, reason: 'completed' }
  // Seat reservation precedes the first native session. Its registration emits
  // another change, so start the stagger clock only once there is a target.
  if ((status === 'preparing' || status === 'prepared') && !record.sessionId && !record.originalSessionId) {
    return { state: 'preparing', checkable: false, reason: 'preparing' }
  }
  if (status === 'waiting-input' && held) return { state: 'waiting-user', checkable: false, reason: 'waiting-user' }
  if (status === 'waiting-verification' && held) return { state: 'waiting-external', checkable: false, reason: 'waiting-external' }
  return { state: 'active', checkable: true, reason: null }
}

/** Initial stagger slot for a target: spread active targets across one period. */
export function initialStaggerDue({ now, index = 0, count = 1, intervalMs = FALLBACK_INTERVAL_MS } = {}) {
  const total = Number.isSafeInteger(count) && count > 0 ? count : 1
  const position = Number.isSafeInteger(index) && index > 0 ? index : 0
  const safeInterval = Number.isSafeInteger(intervalMs) && intervalMs > 0 ? intervalMs : FALLBACK_INTERVAL_MS
  return now + Math.floor((position * safeInterval) / total)
}

/** Next future periodic slot that keeps a target's stagger phase stable. */
export function nextStaggerDue({ dueAt, now, intervalMs = FALLBACK_INTERVAL_MS } = {}) {
  const safeInterval = Number.isSafeInteger(intervalMs) && intervalMs > 0 ? intervalMs : FALLBACK_INTERVAL_MS
  let next = Number.isFinite(dueAt) ? dueAt : now
  if (next <= now) next += (Math.floor((now - next) / safeInterval) + 1) * safeInterval
  return next
}

/**
 * Periodic active-task selection with stagger and anomaly priority. Each active
 * target gets its own phase across the five-minute period; waiting, paused and
 * completed targets are skipped; in-flight targets never re-enter. Pure: it
 * never dispatches, cancels or writes.
 */
export function fallbackTargets({ tasks = [], now = Date.now(), intervalMs = FALLBACK_INTERVAL_MS, longRunMs = LONG_RUN_MS, inFlight = [], limit = null, respectNextDue = false, force = false } = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) return { due: 0, intervalMs, targets: [], skipped: [] }
  const busy = new Set(Array.isArray(inFlight) ? inFlight : [])
  const targets = []
  const skipped = []
  for (let index = 0; index < tasks.length; index += 1) {
    const task = tasks[index]
    const issueKey = task?.record?.issueKey ?? task?.issueKey ?? 'unknown'
    const entry = task?.entry ?? null
    if (entry?.enabled === false || entry?.status === 'disabled') { skipped.push({ issueKey, reason: 'disabled' }); continue }
    const disposition = supervisionTargetState(task)
    const releasedFollowup = task.followupPending && task.followupId && task.record?.status === 'settled'
      && task.record.seats?.at(-1)?.status === 'released' && task.intake?.issueState !== 'CLOSED'
      && disposition.state === 'completed'
    if (!disposition.checkable && !releasedFollowup) { skipped.push({ issueKey, reason: disposition.reason }); continue }
    if (busy.has(issueKey)) { skipped.push({ issueKey, reason: 'in-flight' }); continue }
    const lastCheck = Date.parse(entry?.lastCheckedAt ?? entry?.lastCheckAt ?? '')
    const triggers = supervisionTriggers({ ...task, entry, now, longRunMs })
    const reviewChanged = entry?.stall?.rounds > 0 && entry.stall.reviewActive !== reviewIsActive(task.review)
    const reasons = [...triggers.reasons]
    const followupPending = task.followupPending === true
    if (followupPending) reasons.push(FOLLOWUP_TRIGGER_REASON)
    if (reviewChanged) reasons.push('review-changed')
    const anomaly = reasons.some(reason => ANOMALY_REASONS.has(reason) || reason === 'review-changed') || followupPending
    let dueAt = null
    if (intervalMs > 0 || respectNextDue === true) {
      if (Number.isSafeInteger(entry?.nextDueAt) && entry.nextDueAt >= 0) dueAt = entry.nextDueAt
      else if (intervalMs > 0 && Number.isFinite(lastCheck)) {
        if (now - lastCheck < intervalMs) { skipped.push({ issueKey, reason: 'not-due' }); continue }
        dueAt = lastCheck + intervalMs
      } else if (intervalMs > 0) dueAt = initialStaggerDue({ now, index, count: tasks.length, intervalMs })
      // Anomalies may preempt their routine slot; normal active work waits for it.
      if (dueAt !== null && dueAt > now && !anomaly) { skipped.push({ issueKey, reason: 'not-due' }); continue }
    }
    // An explicit immediate check (#121) of one enabled target never depends on
    // new evidence; ordinary manual/event scans keep requiring new information.
    if (force !== true && !triggers.newInformation && !reviewChanged && !followupPending && intervalMs <= 0) { skipped.push({ issueKey, reason: 'no-new-information' }); continue }
    if (reasons.length === 0) reasons.push(force === true ? 'immediate' : 'periodic-active')
    targets.push({
      issueKey,
      reasons,
      changes: triggers.changes,
      eventSeq: triggers.maxEventSeq,
      priority: anomaly ? 'anomaly' : 'routine',
      dueAt: dueAt ?? now,
      order: index,
    })
  }
  targets.sort((left, right) => {
    const rank = target => target.priority === 'anomaly' ? 0 : 1
    return rank(left) - rank(right)
      || (left.dueAt - right.dueAt)
      || (left.order - right.order)
      || String(left.issueKey).localeCompare(String(right.issueKey))
  })
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : null
  if (cap !== null && targets.length > cap) {
    for (const deferred of targets.splice(cap)) skipped.push({ issueKey: deferred.issueKey, reason: 'concurrency-limit' })
  }
  return { due: targets.length, intervalMs, targets, skipped }
}

/** Describe what changed since the last successful check; an initial snapshot is not a change. */
export function diffProgress(previous, current) {
  if (!previous) return []
  const changes = []
  if (previous.status !== current.status) changes.push(`status:${previous.status}->${current.status}`)
  const seatOf = seat => seat ? `${seat.status}/${seat.releaseCount}${seat.releaseReason ? `/${seat.releaseReason}` : ''}` : 'none'
  if (seatOf(previous.seat) !== seatOf(current.seat)) changes.push(`seat:${seatOf(previous.seat)}->${seatOf(current.seat)}`)
  const previousDeliveries = new Map((previous.deliveries ?? []).map(delivery => [delivery.id, delivery]))
  for (const delivery of current.deliveries ?? []) {
    const old = previousDeliveries.get(delivery.id)
    if (!old) changes.push(`delivery:${delivery.id}:new:${delivery.status}`)
    else if (old.status !== delivery.status) changes.push(`delivery:${delivery.id}:${old.status}->${delivery.status}`)
    else if (old.endKind !== delivery.endKind) changes.push(`delivery:${delivery.id}:end:${old.endKind ?? 'none'}->${delivery.endKind ?? 'none'}`)
    previousDeliveries.delete(delivery.id)
  }
  for (const id of previousDeliveries.keys()) changes.push(`delivery:${id}:removed`)
  const previousSessions = previous.sessions ?? []
  const currentSessions = current.sessions ?? []
  if (previousSessions.length !== currentSessions.length) changes.push(`sessions:${previousSessions.length}->${currentSessions.length}`)
  else if (previousSessions.join(',') !== currentSessions.join(',')) changes.push(`sessions:reason:${previousSessions.join(',')}->${currentSessions.join(',')}`)
  if (previous.compaction !== current.compaction) changes.push(`compaction:${previous.compaction}->${current.compaction}`)
  const errorOf = error => error ? `${error.phase}${error.code ? `/${error.code}` : ''}` : 'none'
  if (errorOf(previous.lastError) !== errorOf(current.lastError)) changes.push(`lastError:${errorOf(previous.lastError)}->${errorOf(current.lastError)}`)
  return changes.slice(0, MAX_CHANGES)
}

// A test entry is projected to a controlled identity, status and a short
// summary. Raw stdout/stderr, paths, accounts and auth fields never leave.
function projectTest(test) {
  if (!test || typeof test !== 'object') return null
  const name = isNonEmptyString(test.name) ? test.name.trim().slice(0, 80) : null
  if (name === null) return null
  const status = isNonEmptyString(test.status) ? test.status.trim().slice(0, 40) : isNonEmptyString(test.outcome) ? test.outcome.trim().slice(0, 40) : null
  const summary = isNonEmptyString(test.summary) ? test.summary.trim().slice(0, 120) : null
  return { name, ...(status === null ? {} : { status }), ...(summary === null ? {} : { summary }) }
}

export function buildSupervisionEvidence({ record, intake = null, changes = [], events = [], tests = [], triggers = [], stall = null }) {
  const acceptance = typeof intake?.bodyExcerpt === 'string' ? intake.bodyExcerpt : ''
  return {
    issue: record.issueKey,
    title: typeof intake?.title === 'string' ? intake.title : null,
    state: intake?.issueState ?? null,
    acceptance: { excerpt: acceptance.slice(0, 600), truncated: acceptance.length > 600 },
    declaredDependencies: declaredDependencies(intake).slice(0, 12),
    progress: progressSnapshot(record),
    changes: changes.slice(0, MAX_CHANGES),
    triggers: triggers.slice(0, 8),
    tests: tests.slice(0, 8).map(projectTest).filter(Boolean),
    events: events.slice(-12).map(event => ({ seq: event.seq, type: event.type })),
    stall: stall ? { stage: stall.stage, rounds: stall.rounds, reviewActive: stall.reviewActive, evidence: stall.evidence.slice(0, 4) } : null,
  }
}

export function buildSupervisionPrompt(evidence, maxChars = DEFAULT_MAX_PROMPT_CHARS) {
  const header = `[HIVE-SUPERVISE issue=${evidence.issue}]\n以下是一张受管工单的最小证据（JSON）。请指出需求偏离、擅自决策、虚假完成、停滞或低价值循环，并给出可执行的下一步；没有异常时明确说明。\n证据边界：只能依据以下证据，不得假设未给出的文件、命令、远端、依赖或用户决定。建议只能单独一行写成 [HIVE-SUGGESTION] {"kind":"...","target":"...","reason":"..."}，kind 限于 missing-dependency、duplicate-execution、priority、requirements、acceptance、merge、release、capacity；你不能决定开工、权限或放行，也不能改变优先级、需求、验收、合并、发布或容量。\n`
  const render = value => header + JSON.stringify(value)
  let prompt = render(evidence)
  if (prompt.length <= maxChars) return prompt
  const reduced = structuredClone(evidence)
  reduced.truncated = true
  reduced.acceptance = { excerpt: reduced.acceptance.excerpt.slice(0, 200), truncated: true }
  reduced.events = []
  reduced.tests = reduced.tests.slice(0, 3)
  reduced.changes = reduced.changes.slice(0, 8)
  reduced.progress.deliveries = reduced.progress.deliveries.slice(-2)
  prompt = render(reduced)
  if (prompt.length <= maxChars) return prompt
  return prompt.slice(0, maxChars - 16) + '\n…（已截断）'
}

/** Classify a model-service failure without persisting the provider's raw error body. Shared with the on-demand report so both local-model surfaces degrade the same way. */
export function classifyLlmError(error, { timedOut, callerAborted }) {
  if (callerAborted) return { code: 'aborted', message: '监督调用已被取消。' }
  if (timedOut) return { code: 'timeout', message: ERROR_HINTS.timeout }
  const code = isNonEmptyString(error?.code) ? error.code : 'llm-error'
  const status = Number.isInteger(error?.status) ? error.status : null
  const http = /^HTTP_(\d{3})$/i.exec(code)
  const message = ERROR_HINTS[code] ?? (http ? `监督模型服务返回 HTTP ${http[1]}。` : `监督模型调用失败（${code}）。`)
  return { code, message, ...(status === null ? {} : { status }) }
}

export function nextWithSignal(iterator, signal) {
    return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error('aborted'))
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    iterator.next().then(
      value => { signal.removeEventListener('abort', abort); resolve(value) },
      error => { signal.removeEventListener('abort', abort); reject(error) },
    )
  })
}

// Incomplete evidence or changed targets defer to the next slot without recording a model outage.
const DEFERRED_OBSERVATIONS = new Set([
  'target-history-advanced-during-compaction',
  'target-history-changed-during-compaction',
  'target-tests-changed',
  'patrol-evidence-missing',
  'patrol-evidence-insufficient',
  'patrol-input-too-large',
  'patrol-incomplete',
  'supervisor-context-changed-deferred',
])
// A busy or already-running supervisor session is not an outage: defer the slot without overwriting status or lastError.
const BUSY_DEFER_REASONS = new Set(['supervisor-busy', 'supervision-turn-in-flight'])

/**
 * Run one on-demand supervision check for a managed issue through the Host's
 * own LLM service and an explicit supervision model selection, so a change to
 * the ordinary Agent default can never route issue evidence elsewhere. The
 * global switch (config) and the per-issue switch both disable the call before
 * any model work. Availability
 * failures are returned, never thrown, so scheduling and continuation can
 * proceed while supervision is off or broken. On recovery the evidence
 * includes every important progress change since the last successful check.
 */
export async function superviseIssue({
  record,
  intake = null,
  config = {},
  store,
  llm,
  observer = null,
  periodic = false,
  targetInput = null,
  supervisionSelection,
  events = [],
  tests = [],
  managedIssueKeys = [],
  review = null,
  gate = null,
  signal,
  nextDueAt = null,
  scanReasons = [],
  now = nowIso,
}) {
  if (!record || !isNonEmptyString(record.issueKey)) throw new Error('监督需要一张已受管工单的执行登记。')
  if (!store || typeof store.get !== 'function') throw new Error('监督需要持久的监督登记。')
  const issueKey = record.issueKey
  const disabled = { ok: false, status: 'disabled', skipped: true, advice: null, error: null, changes: [], recheck: null, service: null, checkedAt: null, suggestions: [], suggestionAlerts: [], stall: null, correction: null }
  // T57a: a disabled Hive makes no model call at all, before any switch or
  // address is read; this is distinct from the per-issue/global off switch.
  if (gate !== null && typeof gate.canAct === 'function' && !gate.canAct()) {
    try { gate.recordBlocked?.('supervise') } catch { /* evidence trail only */ }
    return { ...disabled, reason: 'hive-disabled' }
  }
  // The global switch wins over any stored per-issue switch, and needs no
  // address, model or credential to decide.
  if (config?.enabled === false) return disabled
  const entry = store.get(issueKey) ?? store.ensure(issueKey, { enabled: true, nextDueAt })
  if (!entry.enabled) return disabled
  const entryBefore = structuredClone(entry)

  const { timeoutMs, maxPromptChars } = limits(config)
  const at = now()
  const triggers = supervisionTriggers({ record, intake, entry, events, now: Date.parse(at) })
  const triggerReasons = [...new Set([...triggers.reasons, ...(Array.isArray(scanReasons) ? scanReasons : [])])]
  const stall = assessStall({ record, entry, events, review, now: Date.parse(at) })
  store.recordStall(issueKey, stall)
  const findings = [...semanticFindings({ record, intake, events, tests }), ...stallFindings(stall)]
  const existingCorrection = entry.stall?.repeatKey === stall.repeatKey ? entry.stall.correction : null
  const correction = existingCorrection ? null : buildStallCorrection({ assessment: stall, issueKey })
  if (correction) store.markStallCorrection(issueKey, { at, message: correction })
  const current = progressSnapshot(record)
  const pending = entry.pendingRecheck?.changed ?? []
  const changes = [...new Set([...diffProgress(entry.watermark, current), ...pending])].slice(0, MAX_CHANGES)
  const pendingRecheck = changes.length > 0 ? { changed: changes, since: entry.lastCheckedAt } : entry.pendingRecheck
  const provider = isNonEmptyString(supervisionSelection?.provider) ? supervisionSelection.provider : ''
  const model = isNonEmptyString(supervisionSelection?.model) ? supervisionSelection.model : ''
  const selection = provider && model ? { provider, model, ...(supervisionSelection.reasoningEffort ? { reasoningEffort: supervisionSelection.reasoningEffort } : {}) } : null
  const fail = error => {
    const saved = store.recordFailure(issueKey, { at, error, pendingRecheck, triggers: triggerReasons, selection, nextDueAt })
    const newInterruption = entryBefore.interruption?.id !== saved.interruption?.id
    return {
      ok: false, status: 'unavailable', skipped: false, advice: null, error, changes,
      recheck: null, service: selection, checkedAt: at, suggestions: [], suggestionAlerts: [],
      triggers: triggerReasons, findings,
      stall, correction,
      interruption: saved.interruption ?? null,
      alerts: newInterruption && saved.interruption ? [{ id: saved.interruption.id, kind: 'interruption', status: 'open', openedAt: saved.interruption.since }] : [],
    }
  }
  const useNative = observer !== null && observer !== undefined
  if (provider === '' || model === '') return fail({ code: 'model-unavailable', message: ERROR_HINTS['model-unavailable'], at })
  if (useNative && typeof observer.observe !== 'function') return fail({ code: 'model-unavailable', message: ERROR_HINTS['model-unavailable'], at })
  if (!useNative && (!llm || typeof llm.stream !== 'function')) return fail({ code: 'model-unavailable', message: ERROR_HINTS['model-unavailable'], at })
  if (useNative && (!targetInput || targetInput.error || !targetInput.target)) {
    return fail({ code: 'trusted-target-unavailable', message: ERROR_HINTS['trusted-target-unavailable'], reason: targetInput?.error ?? 'managed-target-missing', at })
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  let iterator = null
  let advice = ''
  let native = null
  if (useNative) {
    let observed
    try {
      // Only caller cancellation is an external abort signal. The session observer
      // enforces its own turn budget from timeoutMs, so outer budget expiry is
      // reported as supervisor-turn-timeout rather than supervisor-aborted.
      const observeSignal = signal ?? new AbortController().signal
      observed = await observer.observe(targetInput.target, { timeoutMs, signal: observeSignal, periodic })
    } catch (caught) {
      const classified = classifyLlmError(caught, { timedOut: timeoutSignal.aborted, callerAborted: Boolean(signal?.aborted) })
      return fail({ ...classified, at })
    }
    if (!observed || typeof observed !== 'object') return fail({ code: 'invalid-response', message: ERROR_HINTS['invalid-response'], at })
    native = {
      status: observed.status ?? null, verdict: observed.rawVerdict ?? null, reason: observed.reason ?? null,
      findings: Array.isArray(observed.findings) ? observed.findings.slice(0, 8) : [],
      evidence: observed.evidence ?? null, compression: observed.compression ?? null,
      targetUnchangedDuringCompaction: observed.targetUnchangedDuringCompaction ?? null,
      sessionId: observed.sessionId ?? null, reused: observed.reused ?? null, key: observed.key ?? null,
    }
    if (observed.status !== 'deviation' && observed.status !== 'aligned') {
      const reason = typeof observed.reason === 'string' ? observed.reason : ''
      const code = reason === 'supervisor-turn-timeout' ? 'timeout'
        : reason === 'supervisor-aborted' || signal?.aborted ? 'aborted'
        : observed.status === 'unreadable' ? 'unreadable'
        : /busy|in-flight/.test(reason) ? 'supervision-busy' : 'supervision-unverified'
      if ((observed.status === 'unverified' && DEFERRED_OBSERVATIONS.has(reason)) || BUSY_DEFER_REASONS.has(reason)) {
        store.recordDeferral(issueKey, { at, reason, selection, nextDueAt })
        return {
          ok: false, status: 'unavailable', deferred: true, error: null, reason, checkedAt: at,
          watermark: entry.watermark ?? null, advice: null, changes: [], findings: [],
          suggestions: [], correction: null, triggers: triggerReasons, alerts: [],
          interruption: entry.interruption ?? null, stall, native,
        }
      }
      return { ...fail({ code, message: code === 'aborted' ? '监督调用已被取消。' : ERROR_HINTS[code], reason: reason || null, at }), native }
    }
    if (!isNonEmptyString(observed.response)) return { ...fail({ code: 'invalid-response', message: ERROR_HINTS['invalid-response'], at }), native }
    advice = observed.response
  } else {
  const evidence = buildSupervisionEvidence({ record, intake, changes, events, tests, triggers: triggers.reasons, stall })
  const prompt = buildSupervisionPrompt(evidence, maxPromptChars)
  try {
    const stream = llm.stream({
      ...selection,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal: requestSignal,
    })
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
      throw Object.assign(new Error('invalid stream'), { code: 'invalid-response' })
    }
    iterator = stream[Symbol.asyncIterator]()
    while (true) {
      const { value, done } = await nextWithSignal(iterator, requestSignal)
      if (done) break
      if (value?.type === 'text-delta' && typeof value.text === 'string') advice += value.text
      else if (value?.type === 'finish' && value.reason?.kind === 'error') {
        const failure = value.reason.failure
        throw Object.assign(new Error('model stream failed'), { code: failure?.code ?? 'llm-error', status: failure?.status })
      } else if (value?.type === 'finish' && value.reason?.kind === 'aborted') {
        throw Object.assign(new Error('model stream aborted'), { code: 'aborted' })
      }
    }
  } catch (caught) {
    if (iterator !== null) {
      try { const closing = iterator.return?.(); if (closing && typeof closing.catch === 'function') closing.catch(() => {}) } catch { /* already closed */ }
    }
    const classified = classifyLlmError(caught, { timedOut: timeoutSignal.aborted, callerAborted: Boolean(signal?.aborted) })
    return fail({ ...classified, at })
  }
  }

  if (!isNonEmptyString(advice)) return fail({ code: 'invalid-response', message: ERROR_HINTS['invalid-response'], at })
  const trimmed = advice.trim().slice(0, MAX_ADVICE)
  const recoveredFrom = entry.status === 'unavailable' ? 'unavailable' : null
  // The model's prose is saved as a report only. Structured suggestions are
  // re-derived against saved receipts, and even a verified one only becomes an
  // owner-facing notice: nothing here writes the queue or user authority.
  const suggestions = verifySuggestions({ suggestions: parseSupervisionSuggestions(trimmed), record, intake, managedIssueKeys })
  const saved = store.recordSuccess(issueKey, { at, advice: trimmed, watermark: current, changes, eventSeq: triggers.maxEventSeq, triggers: triggerReasons, findings, suggestions, selection, nextDueAt })
  const knownAlerts = new Set((entryBefore.alerts ?? []).map(alert => alert.id))
  const alerts = (saved.alerts ?? []).filter(alert => alert.status === 'open' && !knownAlerts.has(alert.id))
  const knownSuggestions = new Set((entryBefore.suggestions ?? []).map(suggestion => suggestion.id))
  const suggestionAlerts = (saved.suggestions ?? []).filter(suggestion => suggestion.status !== 'closed' && !knownSuggestions.has(suggestion.id)).map(suggestion => suggestion.id)
  return {
    ok: true, status: 'online', skipped: false, advice: trimmed, error: null, changes,
    recheck: recoveredFrom ? { recoveredFrom, changed: changes } : null,
    service: selection, checkedAt: at,
    triggers: triggerReasons, findings, alerts, suggestions, suggestionAlerts,
    stall, correction,
    interruption: saved.interruption ?? null,
    ...(native ? { native } : {}),
  }
}

/** Production read-only native supervision entry. Only this form is wired into the normal supervision scan. */
export async function superviseNativeIssue(args = {}) {
  return superviseIssue({ ...args, llm: null })
}

/**
 * T60c pure, read-only projection of current production supervision status.
 * Derived from the global switch/model selection and persisted ledger entries
 * of currently managed issues (managedIssueKeys). Per-issue switches, stale
 * entries of unmanaged tasks and Settings probes never masquerade as global
 * state. Never calls a model, persists, or triggers reminders.
 */
export function summarizeSupervisionStatus({
  hasService = true, enabled = true, provider = '', model = '', entries = [], managedIssueKeys = null,
} = {}) {
  const p = typeof provider === 'string' ? provider : ''
  const m = typeof model === 'string' ? model : ''
  const configured = p !== '' && m !== ''
  const selection = configured ? { provider: p, model: m } : null
  const base = {
    enabled: enabled !== false, configured, selection,
    lastCheckedAt: null, lastSuccessAt: null, lastError: null,
    recovered: false, recoveredAt: null, openInterruptions: [], checkedIssues: 0, managedIssues: 0,
  }
  if (!hasService) return { ...base, status: 'unavailable', label: '未接入', reason: 'no-production-service', detail: '生产监督服务未接入' }
  if (enabled === false) return { ...base, status: 'disabled', label: '主动关闭', reason: 'global-switch-off', detail: '监督已由全局开关主动关闭：不发起模型检查，也不产生新的离线告警' }
  if (!configured) return { ...base, status: 'unavailable', label: '未接入', reason: 'not-configured', detail: '未配置监督模型 provider/model（监督未接入）' }
  const list = Array.isArray(entries) ? entries : []
  const scopedAll = Array.isArray(managedIssueKeys) ? list.filter(item => managedIssueKeys.includes(item?.issueKey)) : list
  const scoped = scopedAll.filter(item => item && item.enabled !== false)
  const matchesSelection = check => check?.selection?.provider === p && check.selection.model === m
  const lastChecks = scoped.map(item => ({ item, check: item.checks?.findLast(check => check?.status !== 'deferred') }))
    .filter(({ item, check }) => matchesSelection(check) && item.status === check.status)
    .sort((a, b) => String(b.check.at ?? '').localeCompare(String(a.check.at ?? '')))
  const latest = lastChecks[0]?.check ?? null
  const lastSuccessAt = scoped.flatMap(item => (item.checks ?? []).filter(c => c.status === 'online' && matchesSelection(c)).map(c => c.at)).sort().at(-1) ?? null
  const failing = lastChecks.filter(({ check }) => check.status === 'unavailable')
  const openInterruptions = failing.flatMap(({ item }) => (Array.isArray(item.interruptions) ? item.interruptions : [])
    .filter(i => i && i.status === 'open').map(i => ({ id: i.id, issueKey: item.issueKey, since: i.since ?? null })))
  const stats = {
    ...base, lastCheckedAt: latest?.at ?? null, lastSuccessAt, openInterruptions,
    checkedIssues: lastChecks.length, managedIssues: scoped.length,
  }
  if (failing.length > 0) {
    const firstFailure = failing[0].check
    const firstErr = firstFailure.error ?? {}
    return {
      ...stats, status: 'offline', label: '意外离线', reason: 'outage-open',
      lastError: { code: firstErr.code ?? 'unavailable', at: firstFailure.at ?? null },
      detail: '监督模型意外离线（' + failing.length + ' 个受管任务最近检查失败，错误码 ' + (firstErr?.code ?? 'unavailable') + '）；派发与基础统计照常',
    }
  }
  if (lastChecks.length === 0) {
    return { ...stats, status: 'waiting', label: '待首查', reason: 'awaiting-first-check', detail: '监督已开启并配置模型（' + p + '/' + m + '），等待首次真实检查' }
  }
  if (latest?.status === 'online' && latest?.recoveredFrom === 'unavailable') {
    return { ...stats, status: 'online', label: '已恢复', reason: 'last-check-recovered', recovered: true, recoveredAt: latest.at, detail: '监督已由真实检查从离线恢复（' + latest.at + '）' }
  }
  if (latest?.status === 'online') {
    return { ...stats, status: 'online', label: '正常', reason: 'last-check-online', detail: '监督最近一次真实检查正常（' + latest.at + '）' }
  }
  return { ...stats, status: 'waiting', label: '待首查', reason: 'awaiting-first-check', detail: '等待新的真实检查确认监督状态' }
}
