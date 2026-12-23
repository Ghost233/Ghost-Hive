// Resume-from-evidence guidance for Ghost Hive (T21). Pure deterministic code:
// no model, no daemon, no registered tool. It reads trusted local evidence
// (git HEAD of the registered worktree, the persisted intake snapshot, and — in
// the production wiring — a freshly re-read GitHub issue plus native session
// state) and decides whether a settled round deserves a resume prompt back into
// the ORIGINAL execution session.
//
// State discipline (Q19/Q23/Q26/Q28–Q29 of the Ghost Hive spec):
//  - completed / waiting-dependency / waiting-decision / stopped stay distinct
//    and are never auto-resumed;
//  - a repeated failure with no new trusted evidence is never re-prompted;
//  - timestamps, unreadable state and unknown outcomes never count as progress;
//  - a resume requires a provably clean last round (native turn/end completed),
//    credible new evidence (real worktree commits or freshly checked acceptance
//    items) and a derivable next step, and is always delivered as a NEW stable
//    delivery key — an already used key is never re-sent.
//  - manual operations in the native execution session always win over automatic
//    scheduling (T22, Q25/Q34/Q113): a native stop or two consecutive read-only
//    question turns latches a durable manual hold; exactly one explicit user
//    continue per message lifts it once, and a queued stale automatic instruction
//    (a Hive delivery rpcId) can never lift it.
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { modelLimitEvidenceOf, planModelLimitWait } from './model-limits.js'

export const RESUME_STATES = new Set([
  'completed',
  'waiting-dependency',
  'waiting-decision',
  'stopped',
  'no-evidence',
  'resumable',
])

const ACCEPTANCE_HEADING = /^#{1,6}\s*(?:[^#]*?)(验收|acceptance)([^#]*)$/i
const TASK_ITEM = /^\s*[-*]\s+\[([ xX])\]\s+(.*?)\s*$/
const FENCE = /^\s*(```+|~~~+)/

/**
 * Parse the acceptance checklist of an issue body: checkbox items collected
 * only under an 「验收 / acceptance」 heading, and never inside fenced code
 * blocks — ordinary checklists and fenced examples are not acceptance criteria.
 * Without such a heading the body has no parseable acceptance list.
 */
export function parseAcceptanceItems(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const items = []
  let inFence = false
  let fenceMarker = ''
  let inAcceptance = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const fence = line.match(FENCE)
    if (fence) {
      const marker = fence[1][0]
      if (!inFence) { inFence = true; fenceMarker = marker }
      else if (marker === fenceMarker) { inFence = false; fenceMarker = '' }
      continue
    }
    if (inFence) continue
    const heading = line.match(/^#{1,6}\s/)
    if (heading) {
      inAcceptance = ACCEPTANCE_HEADING.test(line)
      continue
    }
    if (!inAcceptance) continue
    const item = line.match(TASK_ITEM)
    if (item) items.push({ index, text: item[2], done: item[1] !== ' ' })
  }
  return items
}

function shortSha(value) {
  return typeof value === 'string' && value.length >= 7 ? value.slice(0, 7) : (value ?? '未知')
}

/**
 * Stable fingerprint of the trusted evidence vector. Only verifiable outcome
 * signals count: worktree HEAD and checked acceptance count. Issue timestamps,
 * conversational reports and unreadable state never advance the fingerprint,
 * so a bare edit or a "talk-only" round can never trigger a re-prompt loop.
 */
export function fingerprintOf({ headCommit = null, checkedCount = 0 } = {}) {
  const canonical = JSON.stringify({
    head: typeof headCommit === 'string' && headCommit !== '' ? headCommit : null,
    checked: Number.isSafeInteger(checkedCount) ? checkedCount : 0,
  })
  return crypto.createHash('sha256').update(canonical).digest('hex')
}

function latestDeliveredRound(record) {
  const delivered = (record?.deliveries ?? []).filter(delivery => delivery?.status === 'observed' || delivery?.status === 'accepted')
  return delivered.at(-1) ?? null
}

function ownPlanItem(intake) {
  const key = intake?.repoKey + '#' + intake?.number
  for (const item of intake?.plan?.items ?? []) {
    if (item?.key === key) return item
  }
  return null
}

/** Unresolved dependency blockers of this intake's own plan item, if any. */
export function dependencyBlockersOf(intake) {
  const item = ownPlanItem(intake)
  const blockers = []
  for (const detail of item?.dependencyDetails ?? []) {
    if (detail?.status === 'ready') continue
    const label = (detail?.repoKey ?? '归属不明') + (detail?.number ? '#' + detail.number : '')
    blockers.push('前置 ' + label + '（' + (detail?.status === 'unknown' ? '无法核对' : '等待产物') + '）')
    for (const blocker of detail?.blockers ?? []) blockers.push('前置 ' + label + ' 等待：' + blocker)
  }
  return blockers
}

/**
 * Whether the trusted evidence vector shows NEW progress relative to a baseline.
 * A null/unreadable HEAD never counts (unknown is not progress); only a real
 * commit on the recorded worktree or a grown checked-acceptance count does.
 */
export function hasNewEvidence({ headCommit = null, baseCommit = null, checkedCount = 0, baselineChecked = 0 } = {}) {
  const headKnown = typeof headCommit === 'string' && headCommit !== ''
  const baseKnown = typeof baseCommit === 'string' && baseCommit !== ''
  const newCommits = headKnown && baseKnown && headCommit !== baseCommit
  const newChecks = Number.isSafeInteger(checkedCount) && Number.isSafeInteger(baselineChecked) && checkedCount > baselineChecked
  return newCommits || newChecks
}

/**
 * Real Git ancestry evidence on the recorded worktree: commit progress only
 * counts when the baseline HEAD is readable AND is an ancestor of the current
 * HEAD AND the HEAD actually moved forward. A revert/rewrite/divergence or an
 * unreadable repository stays 'unknown' — never treat a rollback of real work
 * as resumable progress. Callers may inject the result via evidence.commitProgress
 * (complete, verifiable state); production lets this function read the worktree.
 */
export function commitProgressOf({ worktreePath, from, to } = {}) {
  const known = value => typeof value === 'string' && value !== ''
  if (!known(from) || !known(to)) return 'unknown'
  if (from === to) return 'same'
  try {
    execFileSync('git', ['-C', worktreePath, 'merge-base', '--is-ancestor', from, to], { stdio: ['ignore', 'ignore', 'ignore'] })
    return 'advanced'
  } catch (error) {
    if (error?.status === 1) return 'diverged'
    return 'unknown'
  }
}
// ---------------------------------------------------------------------------
// T22 manual gate (人工停止 / 只读提问 / 明确继续). Pure policy: the caller parses
// native session events into chronological "user turns" and this planner folds
// them into one durable gate persisted on the execution record. Only provable
// signals count — an unreadable or ambiguous turn never lifts and never latches.
//
// A user turn is: one turn containing a genuine user message (its rpcId is NOT
// one of this record's Hive delivery ids and its text carries no HIVE header).
// Hive delivery turns model the automatic side: their non-completed ends are the
// manual-stop signal (the user stopped the round), and their completed ends must
// never lift a hold (a stale queued automatic instruction can never resume the
// issue by itself).

/** Conservative full-message patterns for the one explicit user continue. */
const EXPLICIT_CONTINUE = /^\s*(?:继续|请继续|接着做|继续做|往下做|继续完成|continue|resume|go on)[\s!！。.~～]*$/i

/**
 * Default read-only tool registry: ONLY actually verified, side-effect-free
 * Hive read tools — never future or arbitrary prefixes. A caller with its own
 * verified list may override; anything unlisted is never read-only.
 */
export const READ_ONLY_TOOL_NAMES = new Set([
  'hive_list_spaces',
  'hive_list_ready_queue',
  'hive_query_issue_progress',
  'hive_resolve_issue_owner',
])

export function isExplicitContinueText(text) {
  return EXPLICIT_CONTINUE.test(String(text ?? ''))
}

export function isReadOnlyToolName(name, { names = READ_ONLY_TOOL_NAMES } = {}) {
  const value = String(name ?? '')
  if (value === '') return false
  return names.has(value)
}

function userTextOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}

function isHiveUserMessage(message, deliveryIds, extraAutomaticIds = null) {
  const rpcId = message?.source?.rpcId
  if (typeof rpcId === 'string' && deliveryIds.has(rpcId)) return true
  // Board-registered user-message keys that an explicit stop invalidated are
  // stale automatic instructions too: their completed turns must never lift a
  // fresh manual gate (#26 stale-instruction semantics, T43c).
  if (extraAutomaticIds !== null && typeof rpcId === 'string' && extraAutomaticIds.has(rpcId)) return true
  return /^\s*\[HIVE-(?:DISPATCH|RESUME)\b/.test(userTextOf(message))
}

/**
 * Board-continue request ids that a later explicit stop invalidated (claimed,
 * withdrawn or superseded). The CURRENT active key is never included: its
 * completed turn is the genuine user continue that lifts its own gate.
 */
export function boardContinueAutomaticIds(record) {
  const ids = []
  const current = record?.boardContinue
  if (typeof current?.requestId === 'string'
    && (current.status === 'superseded-by-stop' || current.status === 'withdrawn')) {
    ids.push(current.requestId)
  }
  for (const id of record?.boardContinueInvalidated ?? []) {
    if (typeof id === 'string' && id !== '') ids.push(id)
  }
  return [...new Set(ids)]
}

/**
 * Parse native session events into chronological user turns. Each entry:
 * { seq (turn/start seq), userSeq, hive, text, endKind, toolNames }. Turns
 * without a user message are skipped. The final open turn can be exposed for
 * preflight checks, but never changes the persistent stop gate.
 */
export function summarizeUserTurns(events, deliveryIdList = [], { includeOpen = false, extraAutomaticIds = [] } = {}) {
  const deliveryIds = new Set(deliveryIdList.filter(id => typeof id === 'string' && id !== ''))
  const extraIds = new Set(extraAutomaticIds.filter(id => typeof id === 'string' && id !== ''))
  const turns = []
  let current = null
  const close = (allowOpen = false) => {
    if (current !== null && current.userSeq !== null && (current.endKind !== null || allowOpen)) turns.push(current)
    current = null
  }
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'turn/start') {
      close()
      current = { seq: event.seq, turn: event.data?.turn ?? null, userSeq: null, kind: null, hive: false, text: '', endKind: null, toolNames: [] }
    } else if (event?.type === 'turn/end') {
      if (current !== null && (current.turn === null || event.data?.turn === current.turn)) current.endKind = event.data?.reason?.kind ?? (event.data?.reason ? String(event.data.reason) : null)
    } else if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
      if (current === null) current = { seq: event.seq, turn: null, userSeq: null, kind: null, hive: false, text: '', endKind: null, toolNames: [] }
      if (current.userSeq === null) {
        current.userSeq = event.seq
        // #19/#43 source discipline: only an actual native user source counts as
        // human. Runtime context, synthetic tool injections, retry/continuation
        // receipts and managed (registered-rpcId) queue items never are.
        current.kind = event.data?.source?.kind ?? null
        current.hive = isHiveUserMessage(event.data, deliveryIds, extraIds)
        // FULL message text: continue classification must never see a truncated
        // head (a long "继续……先别恢复" message would otherwise false-match).
        current.text = userTextOf(event.data)
      }
    } else if (event?.type === 'tool/call') {
      if (current !== null && typeof event.data?.name === 'string') current.toolNames.push(event.data.name)
    }
  }
  close(includeOpen)
  return turns
}

function readOnlyQuestionOf(turn) {
  if (turn.endKind !== 'completed') return false
  // No tool call at all is a pure conversational answer: no side effect possible.
  return turn.toolNames.every(name => isReadOnlyToolName(name))
}

/**
 * Fold chronological user turns into the next durable manual gate.
 * `gate` is the persisted { active, reason, untilSeq, updatedAt } (absent on
 * first sight). `untilSeq` is the consumption horizon: explicit continues at
 * seq <= untilSeq were already used — by the native round they started or by the
 * one resume dispatch they lifted — and can never lift again.
 *
 * Returns { gate, changed } with gate === null when nothing was provable yet
 * (keep waiting on whatever the record already holds).
 */
export function planManualGate({ gate = null, turns = [], now = new Date().toISOString() } = {}) {
  const horizon = Number.isSafeInteger(gate?.untilSeq) ? gate.untilSeq : -1
  let active = gate?.active === true
  let reason = typeof gate?.reason === 'string' ? gate.reason : null
  let untilSeq = Number.isSafeInteger(gate?.untilSeq) ? gate.untilSeq : null
  let readonlyRun = 0
  let sawSignal = gate !== null
  for (const turn of Array.isArray(turns) ? turns : []) {
    if (!Number.isSafeInteger(turn?.seq) || turn.seq <= horizon) continue
    if (turn.userSeq === null) continue
    if (turn.endKind === null || turn.endKind === undefined) continue // open turn: proves nothing yet
    if (turn.kind !== 'user') continue // runtime context / synthetic sources are never human
    sawSignal = true
    if (turn.hive) {
      // Automatic side: a stopped round is the manual-stop signal; a completed
      // stale instruction never lifts the hold and resets no question count.
      readonlyRun = 0
      if (turn.endKind !== 'completed') { active = true; reason = 'stopped' }
      continue
    }
    if (isExplicitContinueText(turn.text)) {
      readonlyRun = 0
      // One explicit continue lifts exactly once; consumed the moment the native
      // round it started has ended (it was used natively) or, for the dispatch
      // path, by resumeDispatchMetadata before delivery. A continuation the user
      // immediately stopped is itself a fresh manual stop.
      untilSeq = turn.userSeq
      if (turn.endKind === 'completed') { active = false; reason = null }
      else { active = true; reason = 'stopped' }
      continue
    }
    if (readOnlyQuestionOf(turn)) {
      readonlyRun += 1
      if (readonlyRun >= 2) { active = true; reason = 'questioning' }
      continue
    }
    // Any other genuine user turn (write-like, interrupted ask, …): the user is
    // driving manually; only a non-completed end is itself a stop signal.
    readonlyRun = 0
    if (turn.endKind !== 'completed') { active = true; reason = 'stopped' }
  }
  if (!sawSignal) return { gate: gate ?? null, changed: false }
  const next = { active, reason, untilSeq, updatedAt: now }
  const changed = gate === null
    || gate.active !== next.active
    || gate.reason !== next.reason
    || gate.untilSeq !== next.untilSeq
  return { gate: next, changed }
}

/**
 * Classify one settled execution record for resume. `evidence` carries the
 * trusted outcome vector; body/state fields fall back to the persisted intake
 * snapshot when absent, keeping the classification conservative offline.
 *
 * Returns { state, reason, acceptance, fingerprint, evidenceSummary }.
 */
export function classifyResume({ record, intake, evidence = {} } = {}) {
  const issueState = evidence.issueState ?? intake?.issueState ?? null
  const body = typeof evidence.body === 'string' ? evidence.body : (intake?.bodyExcerpt ?? '')
  const bodyUsable = typeof evidence.body === 'string' ? true : intake?.bodyTruncated !== true
  const items = bodyUsable ? parseAcceptanceItems(body) : []
  const checked = items.filter(item => item.done)
  const remaining = items.filter(item => !item.done)
  const headCommit = typeof evidence.headCommit === 'string' && evidence.headCommit !== '' ? evidence.headCommit : null
  const baseCommit = record?.baseCommit ?? null
  const acceptance = {
    items,
    total: items.length,
    checked: checked.map(item => item.text),
    remaining: remaining.map(item => item.text),
  }
  const fingerprint = fingerprintOf({ headCommit, checkedCount: checked.length })

  // 1) 完成交付：工单已关闭，或验收清单存在且全部勾选。
  if (issueState === 'CLOSED') {
    return { state: 'completed', reason: '工单已在 GitHub 关闭', acceptance, fingerprint, evidenceSummary: { headCommit } }
  }
  if (items.length > 0 && remaining.length === 0) {
    return { state: 'completed', reason: '验收项已全部勾选', acceptance, fingerprint, evidenceSummary: { headCommit } }
  }

  // 2) 待依赖：本工单计划项仍有未满足的前置产物。
  const dependencyBlockers = dependencyBlockersOf(intake)
  if (dependencyBlockers.length > 0) {
    return { state: 'waiting-dependency', reason: dependencyBlockers.join('；'), acceptance, fingerprint, evidenceSummary: { headCommit } }
  }

  // 3) T22 人工门优先：持久化门 active 时保持停止，只有新的明确用户继续
  //    才解除（且一次只解除一次）。门 active 时即使上一轮因限流/故障结束也不自动续做；
  //    门未知（纯离线/从未同步）时回退到回合结束原因与模型限流分类检查。
  const gate = evidence.manualGate ?? record?.manualGate ?? null
  if (gate && gate.active === true) {
    const label = gate.reason === 'questioning' ? '用户连续只读提问' : '人工停止'
    return { state: 'stopped', reason: label + '，自动续做保持停止，等待明确继续', acceptance, fingerprint, evidenceSummary: { headCommit, manualGate: gate } }
  }
  // T54b：模型服务错误按原因细分——认证/配置错误与共享额度耗尽转待决
  // （提示人工处理/暂缓），短时故障与限流保持停止并按退避/Retry-After
  // 时间等待恢复；绝不自动续做、不覆盖人工停止。
  const round = latestDeliveredRound(record)
  if (!gate) {
    if (round && typeof round.endKind === 'string' && round.endKind !== 'completed') {
      const limit = modelLimitEvidenceOf({ deliveries: [round], lastError: null, compaction: null })
      if (limit !== null) {
        const limitAt = Date.parse(limit.at ?? '')
        const plan = planModelLimitWait(limit, { at: Number.isNaN(limitAt) ? null : limitAt })
        if (limit.class === 'auth-config') {
          return { state: 'waiting-decision', reason: plan.reason + '；上一轮回合因 ' + limit.class + ' 结束（' + limit.detail + '）', acceptance, fingerprint, evidenceSummary: { headCommit }, modelLimit: plan }
        }
        if (limit.class === 'quota-exhausted') {
          return { state: 'waiting-decision', reason: plan.reason + '；上一轮回合因 ' + limit.class + ' 结束（' + limit.detail + '）', acceptance, fingerprint, evidenceSummary: { headCommit }, modelLimit: plan }
        }
        return { state: 'stopped', reason: plan.reason + '；上一轮回合因 ' + limit.class + ' 结束，保持停止不自动续做', acceptance, fingerprint, evidenceSummary: { headCommit }, modelLimit: plan }
      }
      return { state: 'stopped', reason: '上一轮回合结束原因为 ' + round.endKind + '，保持停止等待明确继续', acceptance, fingerprint, evidenceSummary: { headCommit } }
    }
  }
  if (!round || round.endKind == null) {
    return { state: 'waiting-decision', reason: '上一轮原生结束未确认（无已交付记录或结果不明），等待', acceptance, fingerprint, evidenceSummary: { headCommit } }
  }

  // 4) 待决：原生会话仍在等用户答复，不叠加催促。
  if (Array.isArray(evidence.pendingInput) && evidence.pendingInput.length > 0) {
    return { state: 'waiting-decision', reason: '会话待用户答复：' + evidence.pendingInput.join(','), acceptance, fingerprint, evidenceSummary: { headCommit } }
  }

  // 5) 进展只认可信信号：提交进展必须用真实 Git 祖先证据核实（旧 HEAD 可读、
  //    是当前 HEAD 的祖先且确实前进）；回退/重写/分叉/证据未知保持待核实，
  //    绝不把真实成果的回退当作可续做。验收勾选增长是独立的可信信号。
  const baselineChecked = Number.isSafeInteger(record?.resume?.checkedCount)
    ? record.resume.checkedCount
    : checked.length
  const storedHead = typeof record?.resume?.headCommit === 'string' && record.resume.headCommit !== '' ? record.resume.headCommit : null
  const baselineHead = storedHead ?? baseCommit
  const commitProgress = typeof evidence.commitProgress === 'string'
    ? evidence.commitProgress
    : commitProgressOf({ worktreePath: record?.worktreePath, from: baselineHead, to: headCommit })
  const newChecks = checked.length > baselineChecked
  if (commitProgress === 'diverged' || (commitProgress === 'unknown' && !newChecks)) {
    return { state: 'waiting-decision', reason: '工作树提交谱系无法核实（回退/重写/证据未知），该轮保持待核实', acceptance, fingerprint, evidenceSummary: { headCommit, commitProgress } }
  }
  const progressed = commitProgress === 'advanced' || newChecks
  if (!progressed) {
    return { state: 'no-evidence', reason: '无新的可信成果证据（提交未前进、无验收勾选增长），不重复催促', acceptance, fingerprint, evidenceSummary: { headCommit, commitProgress } }
  }

  // 6) 可续做：必须有实际剩余验收与可推导的明确下一步。
  if (items.length === 0) {
    return { state: 'waiting-decision', reason: '工单正文无验收清单，无法推导明确下一步，待用户/总管补充', acceptance, fingerprint, evidenceSummary: { headCommit } }
  }
  return { state: 'resumable', reason: '存在新可信成果与 ' + remaining.length + ' 项剩余验收', acceptance, fingerprint, evidenceSummary: { headCommit } }
}

/**
 * Decide the resume action for one settled record. The delivery key is derived
 * from the recorded resume attempts, so a retry of the same guidance reuses the
 * same stable key while every new guidance round gets a fresh one.
 */
export function planResume({ record, intake, evidence = {} } = {}) {
  const classification = classifyResume({ record, intake, evidence })
  if (classification.state !== 'resumable') {
    return { action: 'skip', ...classification }
  }
  const attempts = Number.isSafeInteger(record?.resume?.attempts) ? record.resume.attempts : 0
  const deliveryId = 'hive-resume-' + intake.number + '-' + (attempts + 1)
  return {
    action: 'resume',
    ...classification,
    deliveryId,
    instruction: buildResumePrompt({ record, intake, classification, deliveryId }),
  }
}

/**
 * Build the resume prompt. By contract it contains ONLY three sections:
 * verified outcomes (有效成果), remaining acceptance (剩余验收) and blockers
 * (阻塞). It never asserts test failures or unverified claims — the prompt is
 * only ever delivered back into the original execution session.
 */
export function buildResumePrompt({ record, intake, classification, deliveryId }) {
  const { acceptance, evidenceSummary } = classification
  const lines = [
    '[HIVE-RESUME issue=' + record.issueKey + ' resume=' + deliveryId + ' worktree=' + record.worktreePath + ' branch=' + record.branch + ']',
    '按工单验收与现场证据生成本轮续做提示（仅含有效成果、剩余验收与阻塞）：',
    '',
    '有效成果：',
  ]
  if (acceptance.checked.length > 0) {
    for (const item of acceptance.checked) lines.push('- ✅ ' + item)
  } else {
    lines.push('- （暂无已核实的验收成果）')
  }
  const base = shortSha(record.baseCommit)
  const head = shortSha(evidenceSummary.headCommit)
  const advanced = typeof evidenceSummary.headCommit === 'string' && typeof record.baseCommit === 'string' && evidenceSummary.headCommit !== record.baseCommit
  lines.push('- 分支 ' + record.branch + '：' + base + ' → ' + head + (advanced ? '（有新提交）' : '（暂无新提交）'))
  lines.push('', '剩余验收：')
  for (const item of acceptance.remaining) lines.push('- ☐ ' + item)
  if (acceptance.remaining.length === 0) lines.push('- （无）')
  lines.push('', '阻塞：')
  const blockers = dependencyBlockersOf(intake)
  if (blockers.length === 0) lines.push('- 无')
  else for (const blocker of blockers) lines.push('- ' + blocker)
  return lines.join('\n')
}

/** Metadata recorded on the execution registration once a resume was dispatched. */
export function resumeDispatchMetadata({ classification, deliveryId, attempts, at = new Date().toISOString() }) {
  return {
    fingerprint: classification.fingerprint,
    headCommit: classification.evidenceSummary?.headCommit ?? null,
    checkedCount: classification.acceptance?.checked?.length ?? 0,
    deliveryId,
    attempts: attempts + 1,
    at,
  }
}
