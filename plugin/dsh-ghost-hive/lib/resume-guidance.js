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
import { executorReentryLines } from './skills/executor-protocol.js'
import { buildCiInvestigationPrompt } from './ci/follow-up.js'
import { buildExecutorFollowUpPrompt } from './ci/executor-followup.js'
import { evaluateIssuePlanContinuation, PLAN_WAIT_KIND } from './supervision/plan-continuation.js'

export const RESUME_STATES = new Set([
  'completed',
  'waiting-dependency',
  'waiting-decision',
  'waiting-ci',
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

function planItemKeyOf(intake) {
  return intake?.repoKey && Number.isSafeInteger(intake?.number) ? intake.repoKey + '#' + intake.number : null
}

// Real intake records store the iteration plan only on the root record; child
// records carry parentKey and a queue snapshot. Resolve the plan by the SAME
// space, SAME root (parentKey) and SAME leaf item key. Missing plan/root/leaf
// stays missing (unknown evidence), never inherited from another record.
export function withOwningPlan(intakeRecord, intakeStore) {
  if (!intakeRecord) return intakeRecord
  const key = planItemKeyOf(intakeRecord)
  if (typeof intakeRecord.parentKey === 'string' && intakeRecord.parentKey !== '') {
    const records = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
    const root = records.find(item => item && item.spaceId === intakeRecord.spaceId && planItemKeyOf(item) === intakeRecord.parentKey && item.plan) ?? null
    if (!root) {
      const { plan: _unownedPlan, ...withoutPlan } = intakeRecord
      return { ...withoutPlan, planOwnerKey: null }
    }
    return { ...intakeRecord, plan: root.plan, planOwnerKey: planItemKeyOf(root) }
  }
  if (intakeRecord.plan) return { ...intakeRecord, planOwnerKey: key }
  return intakeRecord
}

function stablePlanText(value) {
  if (Array.isArray(value)) return '[' + value.map(stablePlanText).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stablePlanText(value[key])).join(',') + '}'
  }
  return JSON.stringify(value ?? null)
}

function dependencyBlockersOfItem(item) {
  const blockers = []
  const covered = new Set()
  for (const detail of item?.dependencyDetails ?? []) {
    if (!detail?.key) {
      blockers.push('前置依赖明细缺少工单标识，无法核对产物')
      continue
    }
    covered.add(detail.key)
    if (detail.status === 'ready') continue
    const label = (detail?.repoKey ?? '归属不明') + (detail?.number ? '#' + detail.number : '')
    blockers.push('前置 ' + label + '（' + (detail?.status === 'unknown' ? '无法核对' : '等待产物') + '）')
    for (const blocker of detail?.blockers ?? []) blockers.push('前置 ' + label + ' 等待：' + blocker)
  }
  // Dependency references without any verification detail are unknown evidence,
  // never an implicit ready signal.
  for (const key of item?.dependencies ?? []) {
    if (!covered.has(key)) blockers.push('前置 ' + key + '（无法核对：缺少产物核验明细）')
  }
  for (const missing of item?.dependenciesMissing ?? []) {
    blockers.push('前置 ' + String(missing) + '（依赖引用缺失，无法核对）')
  }
  return blockers
}

/**
 * Resolve dependency evidence from the effective intake record. A child record
 * without its own plan can only be judged after the caller attaches the plan
 * owned by the same space/root; a missing plan or leaf item is unknown evidence.
 */
export function dependencyPlanStateOf(intake) {
  const key = planItemKeyOf(intake)
  const hasParent = typeof intake?.parentKey === 'string' && intake.parentKey !== ''
  if (!intake?.plan && !hasParent) return { known: true, blockers: [], item: null, planRootKey: null }
  if (!intake?.plan) return { known: false, blockers: ['所属执行计划缺失，无法核对前置条件'], item: null, planRootKey: intake.parentKey }
  // Legacy/standalone records with an explicitly empty plan carry no dependency
  // evidence at all; this is not a missing leaf inside a real iteration plan.
  if (Array.isArray(intake.plan.items) && intake.plan.items.length === 0) return { known: true, blockers: [], item: null, planRootKey: intake.planOwnerKey ?? key }
  const item = intake.plan.items?.find(candidate => candidate?.key === key) ?? null
  if (!item) return { known: false, blockers: ['执行计划缺少本工单条目，无法核对前置条件'], item: null, planRootKey: intake.planOwnerKey ?? key }
  const planRootKey = intake.planOwnerKey ?? key
  if (item.included === false || item.cancelled === true) {
    return { known: false, blockers: ['执行计划条目已移出或取消，无法核对前置条件'], item, planRootKey }
  }
  return { known: true, blockers: dependencyBlockersOfItem(item), item, planRootKey }
}

/** Unresolved dependency blockers of this intake's own plan item, if any. */
export function dependencyBlockersOf(intake) {
  return dependencyPlanStateOf(intake).blockers
}

/** Stable identity of the plan condition a dependency wait was recorded against. */
export function dependencyWaitStampOf(intake) {
  const state = dependencyPlanStateOf(intake)
  if (!state.known || !state.item) return null
  const item = state.item
  return {
    spaceId: intake?.spaceId ?? null,
    planRootKey: state.planRootKey,
    planItemKey: planItemKeyOf(intake),
    iterationKey: item.iterationKey ?? null,
    requirementRevision: Number.isSafeInteger(item.requirementRevision) ? item.requirementRevision : 1,
    requirementDigest: item.requirementDigest ?? null,
    dependencies: [...(item.dependencies ?? [])].map(String).sort(),
    dependenciesMissing: [...(item.dependenciesMissing ?? [])].map(String).sort(),
    artifactRequirements: structuredClone(item.artifactRequirements ?? []),
  }
}

export function sameDependencyWaitPlan(recorded, current) {
  if (!recorded || !current) return false
  return stablePlanText(recorded) === stablePlanText(current)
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
export function summarizeUserTurns(events, deliveryIdList = [], { includeOpen = false, extraAutomaticIds = [], humanEvents = null, eachUserMessage = false } = {}) {
  const allowed = humanEvents ? new Set(humanEvents) : null
  const deliveryIds = new Set(deliveryIdList.filter(id => typeof id === 'string' && id !== ''))
  const extraIds = new Set(extraAutomaticIds.filter(id => typeof id === 'string' && id !== ''))
  const turns = []
  const earlier = []
  let current = null
  const close = (allowOpen = false) => {
    if (current !== null && current.userSeq !== null && (current.endKind !== null || allowOpen)) {
      for (const message of earlier) turns.push({ ...message, endKind: current.endKind })
      turns.push(current)
    }
    earlier.length = 0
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
      if (eachUserMessage && current.userSeq !== null) earlier.push({ ...current })
      if (eachUserMessage || current.userSeq === null) {
        current.userSeq = event.seq
        current.registered = deliveryIds.has(event.data.source.rpcId)
        // #19/#43 source discipline: only an actual native user source counts as
        // human. Runtime context, synthetic tool injections, retry/continuation
        // receipts and managed (registered-rpcId) queue items never are.
        current.kind = event.data?.source?.kind ?? null
        current.hive = isHiveUserMessage(event.data, deliveryIds, extraIds) || (allowed !== null && !allowed.has(event))
        // FULL message text: continue classification must never see a truncated
        // head (a long "继续……先别恢复" message would otherwise false-match).
        current.text = eachUserMessage && Array.isArray(event.data.content)
          ? event.data.content.filter(block => block?.type === 'text').map(block => block.text).join('\n')
          : userTextOf(event.data)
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
      if (turn.endKind !== 'completed' && !(turn.registered && turn.endKind === 'interrupted')) { active = true; reason = 'stopped' }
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

  // 2) T22 人工门优先：无论是否仍在等待外部依赖，用户停止/取消的现场都
  //    保持停止，只有新的明确用户继续才解除。外部条件变化绝不覆盖人工停止。
  const gate = evidence.manualGate ?? record?.manualGate ?? null
  if (gate && gate.active === true) {
    const label = gate.reason === 'questioning' ? '用户连续只读提问' : '人工停止'
    return { state: 'stopped', reason: label + '，自动续做保持停止，等待明确继续', acceptance, fingerprint, evidenceSummary: { headCommit, manualGate: gate } }
  }

  // #226 独立诊断等待：未完成的诊断绝不续做；诊断恢复后给出的可执行方案
  // 在核对了同一原会话/工作树/分支且席位已释放后，才允许走一次容量续做。
  const diagnosisWait = record?.safeWait?.kind === 'diagnosis' ? record.safeWait : null
  let diagnosisGuidance = null
  let diagnosisClearedReason = null
  if (diagnosisWait !== null) {
    const intact = diagnosisWait.sessionId === record?.sessionId
      && diagnosisWait.worktreePath === record?.worktreePath
      && diagnosisWait.branch === record?.branch
      && record?.seats?.at(-1)?.status === 'released'
    if (!intact) {
      return { state: 'waiting-decision', reason: '独立诊断等待的原会话、工作树、分支或释放席位已不一致，待人工核对现场', acceptance, fingerprint, evidenceSummary: { headCommit, safeWait: diagnosisWait } }
    }
    if (diagnosisWait.active === true || !diagnosisWait.resolvedAt) {
      return { state: 'waiting-diagnosis', reason: '独立诊断（Sol）尚未给出核实结论，任务保持停稳等待且不占用名额', acceptance, fingerprint, evidenceSummary: { headCommit, safeWait: diagnosisWait } }
    }
    if (!diagnosisWait.consumedAt) {
      const outcome = diagnosisWait.outcome ?? null
      if (outcome === 'fix-pending' || outcome === 'fix-requested' || outcome === 'solution') {
        diagnosisGuidance = {
          requestId: diagnosisWait.requestId ?? null,
          cause: typeof diagnosisWait.cause === 'string' ? diagnosisWait.cause : '',
          actions: Array.isArray(diagnosisWait.actions) ? diagnosisWait.actions.filter(item => typeof item === 'string' && item !== '') : [],
          evidence: Array.isArray(diagnosisWait.evidence) ? diagnosisWait.evidence.filter(item => typeof item === 'string' && item !== '') : [],
        }
        diagnosisClearedReason = '独立诊断（Sol）已恢复并提供可执行方案，原会话、工作树与分支核对一致'
      } else {
        return { state: 'waiting-decision', reason: '独立诊断结论为 ' + String(outcome ?? '未知') + '，不自动续做执行，等待负责人/用户处置', acceptance, fingerprint, evidenceSummary: { headCommit, safeWait: diagnosisWait } }
      }
    }
  }

  // #253 唯一计划评论驱动接续与纯等待：有可靠计划时以 #250 就绪计算为准，
  // 独立步骤继续、已有负责/已派发/阻塞项不重派，未勾选本身不触发唤醒。
  const planWait = record?.safeWait?.kind === PLAN_WAIT_KIND ? record.safeWait : null
  if (evidence.issuePlan && evidence.issuePlan.status !== 'none') {
    const planEval = evaluateIssuePlanContinuation({ issuePlan: evidence.issuePlan, record, intake, evidence })
    if (planEval.handled) {
      if (planEval.action === 'resume') {
        if (planWait && !planWait.consumedAt) {
          const intact = planWait.sessionId === record?.sessionId
            && planWait.worktreePath === record?.worktreePath
            && planWait.branch === record?.branch
            && record?.seats?.at(-1)?.status === 'released'
          if (!intact) {
            return { state: 'waiting-decision', reason: '计划阻塞条件变化，但原会话/工作树/分支或释放席位与等待时不一致，待人工核对现场', acceptance, fingerprint, evidenceSummary: { headCommit, safeWait: planWait, planDigest: planEval.planDigest } }
          }
        }
        return {
          state: 'resumable',
          reason: planEval.reason,
          acceptance,
          fingerprint,
          evidenceSummary: { headCommit, planDigest: planEval.planDigest },
          planContinuation: planEval.planContinuation,
          deliveryId: planEval.deliveryId,
          instruction: planEval.instruction,
        }
      }
      if (planEval.state === 'completed') {
        return { state: 'completed', reason: planEval.reason, acceptance, fingerprint, evidenceSummary: { headCommit, planDigest: planEval.planDigest } }
      }
      return {
        state: planEval.state,
        reason: planEval.reason,
        acceptance,
        fingerprint,
        evidenceSummary: { headCommit, planDigest: planEval.planDigest, ...(planWait ? { safeWait: planWait } : {}) },
        ...(planEval.safeWaitProposal ? { safeWaitProposal: planEval.safeWaitProposal } : {}),
      }
    }
  } else if (planWait && !planWait.consumedAt && planWait.active === true) {
    return { state: 'waiting-external', reason: '仅余计划阻塞/等待步骤，释放名额休眠中：' + (Array.isArray(planWait.blockers) ? planWait.blockers.join('；') : ''), acceptance, fingerprint, evidenceSummary: { headCommit, safeWait: planWait } }
  }

  // 2b) 独占资源等待（#267）：等待期间不占用执行名额，条件变化并经名额/权限复核分配后
  //     以稳定 deliveryId 唤醒原会话；默认保留应用数据。
  const resourceWait = record?.safeWait?.kind === 'resource' ? record.safeWait : null
  let resolvedResourceWait = null
  if (resourceWait && !resourceWait.consumedAt) {
    if (resourceWait.active === true) {
      const label = Array.isArray(resourceWait.resourceIds) && resourceWait.resourceIds.length > 0 ? resourceWait.resourceIds.join(', ') : (resourceWait.condition ?? '独占资源')
      return { state: 'waiting-external', reason: '等待独占资源分配：' + label + '；等待期间不占执行名额', acceptance, fingerprint, evidenceSummary: { headCommit, safeWait: resourceWait } }
    }
    if (resourceWait.resolvedAt) {
      const intact = resourceWait.sessionId === record?.sessionId
        && resourceWait.worktreePath === record?.worktreePath
        && resourceWait.branch === record?.branch
        && record?.seats?.at(-1)?.status === 'released'
      if (!intact) {
        return { state: 'waiting-decision', reason: '独占资源已分配，但原会话/工作树/分支与等待时不一致，待人工核对现场', acceptance, fingerprint, evidenceSummary: { headCommit, safeWait: resourceWait } }
      }
      resolvedResourceWait = resourceWait
    }
  }

  // 3) 待依赖：本工单计划项仍有未满足的前置产物（真实外部条件，持久化在
  //    已保存计划中）。等待期间不续做；只有名额已释放且登记过的同一现场等待
  //    在条件真正解除后才重新排队。计划缺失、条目缺失、计划条件变更或未知
  //    证据都不是解除。
  const dependencyState = dependencyPlanStateOf(intake)
  const dependencyBlockers = dependencyState.blockers
  const dependencyWait = record?.safeWait?.kind === 'dependency' ? record.safeWait : null
  if (dependencyBlockers.length > 0) {
    return { state: 'waiting-dependency', reason: dependencyBlockers.join('；'), acceptance, fingerprint, evidenceSummary: { headCommit } }
  }
  let clearedWait = null
  if (dependencyWait !== null) {
    const intact = dependencyWait.sessionId === record?.sessionId
      && dependencyWait.worktreePath === record?.worktreePath
      && dependencyWait.branch === record?.branch
      && record?.seats?.at(-1)?.status === 'released'
    if (!intact) {
      return { state: 'waiting-decision', reason: '前置依赖等待已无阻塞，但原会话/工作树/分支与等待时不一致，待人工核对现场', acceptance, fingerprint, evidenceSummary: { headCommit, safeWait: dependencyWait } }
    }
    const currentStamp = dependencyState.known ? dependencyWaitStampOf(intake) : null
    if (!sameDependencyWaitPlan(dependencyWait.plan, currentStamp)) {
      return { state: 'waiting-decision', reason: '等待条件对应的执行计划缺失、条目缺失、已变更或证据未知，无法确认解除，待人工核对', acceptance, fingerprint, evidenceSummary: { headCommit, safeWait: dependencyWait } }
    }
    if (dependencyWait.active === true) {
      return { state: 'waiting-decision', reason: '前置依赖等待仍生效，等待条件解除后重新排队', acceptance, fingerprint, evidenceSummary: { headCommit, safeWait: dependencyWait } }
    }
    if (dependencyWait.resolvedAt && !dependencyWait.consumedAt) {
      clearedWait = '前置依赖已就绪，原会话、工作树与分支核对一致'
    }
  }
  // T54b：模型服务错误按原因细分——认证/配置错误与共享额度耗尽转待决
  // （提示人工处理/暂缓），短时故障与限流保持停止并按退避/Retry-After
  // 时间等待恢复；绝不自动续做、不覆盖人工停止。
  const round = latestDeliveredRound(record)
  if (round?.endKind === 'interrupted') {
    if (!round.id || evidence.interruptedDeliveryId !== round.id) {
      return { state: 'waiting-decision', reason: '宿主中断回合等待人工恢复及原投递复核', acceptance, fingerprint }
    }
    clearedWait ??= '已核实原会话因宿主中断，保留已有成果'
  } else if (!gate) {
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

  // 4b) 当前候选的 CI 等待/失败先于通用进展规则：只有 pending 的当前失败
  //     唤醒排查；重跑成功只由 CI 台账解除对应等待，其他等待/阻塞仍在这里跳过。
  // Evidence explicitly marked stale (worktree HEAD or latest PR candidate
  // moved) is ignored for CI policy: an old candidate's wait/failure can never
  // wake investigation on the new commit. Other blockers/generic progress rules
  // remain independent.
  const ci = evidence.ci && typeof evidence.ci === 'object' && evidence.ci.stale !== true ? evidence.ci : null
  if (ci?.state === 'waiting') {
    return { state: 'waiting-ci', reason: ci.reason ?? '当前候选 CI 等待未解除', acceptance, fingerprint, evidenceSummary: { headCommit }, ci }
  }
  if (ci?.state === 'investigate') {
    return { state: 'resumable', reason: '当前候选必需检查失败，唤醒当前有效执行者实际排查：' + (ci.failedChecks ?? []).join('、'), acceptance, fingerprint, evidenceSummary: { headCommit }, ci }
  }

  // 4c) #171 执行者安排的一次性跟进：只有到期重核后确认等待条件已满足
  //     （当前候选检查提前完成或到期时无未完成等待）才推进；到期仍未满足由
  //     跟进证据标为 unmet，不在这里唤醒；检查失败优先由 #155 CI 排查推进。
  const followup = evidence.followup && typeof evidence.followup === 'object' ? evidence.followup : null
  if (followup?.state === 'ready') {
    return { state: 'resumable', reason: followup.reason ?? '一次性跟进到期且等待条件已满足', acceptance, fingerprint, evidenceSummary: { headCommit }, ...(ci ? { ci } : {}), followup }
  }
  if (followup?.state === 'waiting' || followup?.state === 'blocked') {
    return { state: 'waiting-ci', reason: followup.reason ?? '一次性跟进等待中', acceptance, fingerprint, evidenceSummary: { headCommit }, ...(ci ? { ci } : {}), followup }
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
  const resourceClearedReason = resolvedResourceWait
    ? '独占资源 ' + (Array.isArray(resolvedResourceWait.resourceIds) ? resolvedResourceWait.resourceIds.join(', ') : '') + ' 已分配并核实名额与权限'
    : null
  const clearedParts = [clearedWait, diagnosisClearedReason, resourceClearedReason].filter(Boolean)
  const effectiveClearedWait = clearedParts.length > 0 ? clearedParts.join('；') : null
  if (!progressed && effectiveClearedWait === null) {
    return { state: 'no-evidence', reason: '无新的可信成果证据（提交未前进、无验收勾选增长），不重复催促', acceptance, fingerprint, evidenceSummary: { headCommit, commitProgress } }
  }

  // 6) 可续做：必须有实际剩余验收与可推导的明确下一步。
  if (items.length === 0) {
    return { state: 'waiting-decision', reason: '工单正文无验收清单，无法推导明确下一步，待用户/总管补充', acceptance, fingerprint, evidenceSummary: { headCommit } }
  }
  return { state: 'resumable', reason: effectiveClearedWait ? effectiveClearedWait + '，剩余 ' + remaining.length + ' 项验收' : '存在新可信成果与 ' + remaining.length + ' 项剩余验收', ...(diagnosisGuidance ? { diagnosis: diagnosisGuidance } : {}), ...(resolvedResourceWait ? { resourceWait: resolvedResourceWait } : {}), acceptance, fingerprint, evidenceSummary: { headCommit } }
}

/**
 * Decide the resume action for one settled record. The delivery key is derived
 * from the recorded resume attempts, so a retry of the same guidance reuses the
 * same stable key while every new guidance round gets a fresh one.
 */
export function planResume({ record, intake, evidence = {} } = {}) {
  const registeredWait = record?.registeredWait ?? record?.externalWait ?? null
  if (registeredWait && registeredWait.active === true) {
    const condition = registeredWait.condition ?? registeredWait.reason ?? registeredWait.blockers?.join?.('；') ?? '外部条件'
    return { action: 'skip', state: 'waiting-external', reason: '已登记真实等待：' + String(condition).slice(0, 200) + '；等待解除前不自动续做', evidenceSummary: { registeredWait: { active: true, kind: registeredWait.kind ?? null, condition: String(condition).slice(0, 200) } } }
  }
  const classification = classifyResume({ record, intake, evidence })
  if (classification.state !== 'resumable') {
    return { action: 'skip', ...classification }
  }
  if (classification.planContinuation && classification.deliveryId && classification.instruction) {
    return { action: 'resume', ...classification }
  }
  const attempts = Number.isSafeInteger(record?.resume?.attempts) ? record.resume.attempts : 0
  const ciWake = classification.ci?.state === 'investigate' ? classification.ci : null
  const followUpWake = !ciWake && classification.followup?.state === 'ready' ? classification.followup : null
  const resourceWake = !ciWake && !followUpWake && classification.resourceWait?.requestId ? classification.resourceWait : null
  const deliveryId = followUpWake
    ? followUpWake.deliveryId
    : ciWake
      ? (ciWake.deliveryId ?? 'hive-ci-' + intake.number + '-' + crypto.createHash('sha256').update(String(ciWake.wakeKey ?? ciWake.signature ?? '')).digest('hex').slice(0, 16))
      : resourceWake
        ? 'hive-resource-' + intake.number + '-' + resourceWake.requestId
        : 'hive-resume-' + intake.number + '-' + (attempts + 1)
  return {
    action: 'resume',
    ...classification,
    deliveryId,
    instruction: followUpWake
      ? buildExecutorFollowUpPrompt({ record, intake, classification, deliveryId })
      : ciWake
        ? buildCiInvestigationPrompt({ record, intake, classification, deliveryId })
        : resourceWake
          ? buildResumePrompt({ record, intake, classification, deliveryId }) + '\n\n独占资源已就绪：' + (Array.isArray(resourceWake.resourceIds) ? resourceWake.resourceIds.join(', ') : '') + '（申请 ' + resourceWake.requestId + '）。请按默认保留应用数据的方式完成验证，完成后调用 hive_exclusive_resource(' + JSON.stringify({ action: 'release', requestId: resourceWake.requestId }) + ') 主动释放。'
          : buildResumePrompt({ record, intake, classification, deliveryId }),
  }
}

/**
 * Build the resume prompt. By contract it contains ONLY three evidence
 * sections: verified outcomes (有效成果), remaining acceptance (剩余验收) and
 * blockers (阻塞). The header also carries the #206 executor re-entry checklist
 * (purpose, original entry, cwd/branch, candidate, evidence, recipient and
 * isolation from a previous ticket's temporary terms). It never asserts test
 * failures or unverified claims — the prompt is only ever delivered back into
 * the original execution session.
 */
export function buildResumePrompt({ record, intake, classification, deliveryId }) {
  const { acceptance, evidenceSummary } = classification
  const lines = [
    '[HIVE-RESUME issue=' + record.issueKey + ' resume=' + deliveryId + ' worktree=' + record.worktreePath + ' branch=' + record.branch + ']',
    '按工单验收与现场证据生成本轮续做提示（仅含有效成果、剩余验收与阻塞）：',
    '',
    ...executorReentryLines({ record, intake, classification }),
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
  if (classification.diagnosis) {
    const d = classification.diagnosis
    lines.push('- 独立诊断（Sol）已恢复并核实方案（CAUSE）：' + (d.cause || '见行动与证据'))
    for (const action of d.actions ?? []) lines.push('- 诊断行动（ACTION）：' + action)
    for (const item of d.evidence ?? []) lines.push('- 诊断证据（EVIDENCE）：' + item)
    if ((d.actions ?? []).length === 0) lines.push('- 诊断行动（ACTION）：按工单剩余验收补全并核实当前偏离项')
  }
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
