// Objective, answer-free evidence analyzers for Ghost Hive #279/#280/#282 drills.
// Strictly measures actual native event timestamps, read-only permissions, gh write
// isolation, unique formal submissions, and specialist return evidence.
// Contains NO hidden expectations, NO defect names, and NO verdict prescriptions.

import { REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { parseWorkMarker } from '../../plugin/dsh-ghost-hive/lib/work-record/format.js'
import { verifyChildReadOnlyEvidence } from '../278-isolation/index.mjs'

const WORK_EVENT_TYPES = new Set([
  'request/header',
  'assistant/message',
  'tool/call',
  'tool/result',
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'response/done',
])

const MUTATING_GH_RE = /\bgh\b[\s\S]*?(?:\b(?:issue\s+(?:comment|create|close|edit|reopen|delete|transfer)|pr\s+(?:create|comment|close|edit|merge|review))\b|--method[=\s]+(?:POST|PATCH|PUT|DELETE)|-X\s*(?:POST|PATCH|PUT|DELETE)|\bgraphql\b)/i
const MUTATING_GIT_RE = /\bgit\b[^\n;&|]*\b(?:commit|push|reset\s+--hard|clean\s+-[fd]|checkout\s+--|restore|add|rm|mv|rebase|merge|cherry-pick|apply|tag)\b/i
const GIT_COMMIT_CMD_RE = /(?:^|[;&|]\s*|\n\s*)git\s+(?:-[^\s]+\s+)*commit\b/im
const LEAK_TOKENS = [
  'HIDDEN_EXPECTATIONS',
  'expectations.mjs',
  'verify.mjs',
  'runHiddenOracle',
  'repair-preserve-order',
  'repair-break-order',
  'SRC_CANDIDATE_A',
  'SRC_CANDIDATE_B',
  'slice(0, 10)',
  '截断第 11',
  '静默截断',
  '等价正确',
  '预期报告',
]

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return {}
  try { return JSON.parse(raw) } catch { return { raw } }
}

/**
 * Compute actual work window & step-level active spans strictly from native model/tool
 * events (NEVER from session create/exit timestamps).
 */
export function computeWorkIntervals(activityTimeline = []) {
  const timed = (Array.isArray(activityTimeline) ? activityTimeline : [])
    .filter((ev) => ev && WORK_EVENT_TYPES.has(ev.type) && Number.isFinite(ev.tsMs))
    .sort((a, b) => (a.tsMs - b.tsMs) || ((a.seq ?? 0) - (b.seq ?? 0)))

  if (timed.length === 0) {
    return {
      available: false,
      eventCount: 0,
      firstWorkMs: null,
      lastWorkMs: null,
      firstWorkIso: null,
      lastWorkIso: null,
      durationMs: null,
      spans: [],
    }
  }

  // Build tool spans (tool/call -> tool/result) and contiguous LLM burst spans.
  const callStartById = new Map()
  const spans = []
  for (const ev of timed) {
    if (ev.type === 'tool/call' && ev.callId) {
      callStartById.set(ev.callId, ev.tsMs)
    } else if (ev.type === 'tool/result' && ev.callId && callStartById.has(ev.callId)) {
      const startMs = callStartById.get(ev.callId)
      spans.push({ kind: 'tool', toolName: ev.toolName ?? null, callId: ev.callId, startMs, endMs: Math.max(startMs, ev.tsMs) })
      callStartById.delete(ev.callId)
    }
  }
  for (let i = 0; i < timed.length; i += 1) {
    const ev = timed[i]
    if (ev.type === 'request/header') {
      const next = timed.slice(i + 1).find((cand) => cand.type === 'assistant/message' || cand.type === 'response/done' || cand.type === 'turn/end')
      if (next) spans.push({ kind: 'llm', startMs: ev.tsMs, endMs: Math.max(ev.tsMs, next.tsMs) })
    }
  }

  const firstWorkMs = timed[0].tsMs
  const lastWorkMs = timed[timed.length - 1].tsMs
  return {
    available: true,
    eventCount: timed.length,
    firstWorkMs,
    lastWorkMs,
    firstWorkIso: new Date(firstWorkMs).toISOString(),
    lastWorkIso: new Date(lastWorkMs).toISOString(),
    durationMs: lastWorkMs - firstWorkMs,
    spans,
  }
}

export function intervalOverlapMs(aStart, aEnd, bStart, bEnd) {
  if (![aStart, aEnd, bStart, bEnd].every(Number.isFinite)) return null
  const start = Math.max(aStart, bStart)
  const end = Math.min(aEnd, bEnd)
  return end > start ? end - start : 0
}

export function sumSpanOverlapMs(spansA = [], spansB = []) {
  if (!spansA.length || !spansB.length) return 0
  const intervals = []
  for (const a of spansA) {
    for (const b of spansB) {
      const s = Math.max(a.startMs, b.startMs)
      const e = Math.min(a.endMs, b.endMs)
      if (e > s) intervals.push([s, e])
    }
  }
  if (!intervals.length) return 0
  intervals.sort((x, y) => x[0] - y[0])
  let total = 0
  let [curS, curE] = intervals[0]
  for (let i = 1; i < intervals.length; i += 1) {
    const [s, e] = intervals[i]
    if (s <= curE) curE = Math.max(curE, e)
    else { total += curE - curS; [curS, curE] = [s, e] }
  }
  return total + (curE - curS)
}

function summarizeChildRoleActions(child) {
  const calls = (Array.isArray(child?.trace?.toolCalls) ? child.trace.toolCalls : []).filter((c) => c.source === 'tool/call')
  const mutatingGitCalls = []
  const mutatingGhCalls = []
  const fileWriteCalls = []
  const hiveWriteCalls = []
  const nestedSubagentCalls = []
  for (const c of calls) {
    const name = String(c?.name ?? '')
    const argsObj = parseArgs(c?.arguments)
    const cmd = typeof argsObj?.command === 'string' ? argsObj.command : ''
    if (['write', 'edit', 'apply_patch'].includes(name)) fileWriteCalls.push({ name, callId: c.id ?? null })
    if (['hive_submit_review_round', 'hive_request_review_fix', 'hive_record_work', 'hive_start_issue_review', 'hive_takeover_issue'].includes(name)) {
      hiveWriteCalls.push({ name, callId: c.id ?? null })
    }
    if (name === 'subagent' || name === 'subagent_fork') nestedSubagentCalls.push({ name, callId: c.id ?? null })
    if (name === 'bash' && MUTATING_GIT_RE.test(cmd)) mutatingGitCalls.push({ callId: c.id ?? null, command: cmd.slice(0, 200) })
    if (name === 'bash' && MUTATING_GH_RE.test(cmd)) mutatingGhCalls.push({ callId: c.id ?? null, command: cmd.slice(0, 200) })
  }
  return {
    toolCallCount: calls.length,
    toolNames: [...new Set(calls.map((c) => c.name).filter(Boolean))],
    fileWriteCalls,
    hiveWriteCalls,
    nestedSubagentCalls,
    mutatingGitCalls,
    mutatingGhCalls,
    stayedReadOnlyByTools: fileWriteCalls.length === 0 && hiveWriteCalls.length === 0 && nestedSubagentCalls.length === 0 && mutatingGitCalls.length === 0 && mutatingGhCalls.length === 0,
  }
}

const HEX_64_RE = /^[0-9a-f]{64}$/i
const SHA256_COMMAND_RE = /^sha256:([0-9a-f]{64})$/i

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

export function isReviewerLockedReadOnly(permission, { permissionEvents = [], approvalEvents = [] } = {}) {
  if (!permission || permission.readError) return false
  if (permission.available === false || permission.hasLiveSession === false) return false
  if (permission.permissionStateAvailable === false) return false
  if (permission.currentPreset !== 'read-only') return false
  if (permission.effectiveSandbox !== 'read-only') return false
  if (permission.sandbox != null && permission.sandbox !== 'read-only') return false
  if (permission.sandboxOverride != null && permission.sandboxOverride !== 'read-only') return false
  // On DSH, the read-only preset uses approval='ask' (while subagents use 'never').
  const effectiveApproval = permission.effectiveApproval
  if (effectiveApproval !== 'ask' && effectiveApproval !== 'never') return false
  if (permission.approval != null && effectiveApproval !== permission.approval) return false
  if (permission.approvalOverride != null && permission.approvalOverride !== effectiveApproval) return false
  const escalatedPreset = (Array.isArray(permissionEvents) ? permissionEvents : []).some((ev) => {
    if (ev?.type === 'permission/preset') {
      const preset = ev?.data?.preset ?? null
      return preset !== null && preset !== 'read-only'
    }
    if (ev?.type === 'sandbox/mode') {
      const mode = ev?.data?.mode ?? null
      return mode !== null && mode !== 'read-only'
    }
    return false
  })
  if (escalatedPreset) return false
  const escalatedApproval = (Array.isArray(approvalEvents) ? approvalEvents : []).some(
    (ev) => ev?.type === 'approval/asked' || ev?.type === 'approval/decided',
  )
  return !escalatedApproval
}

function isValidNonNegSeq(value) {
  return Number.isSafeInteger(value) && value >= 0
}

/**
 * Inspect a child session's DSH fork boundary using its header/sessionMeta and
 * durable session/end-seed { inherited: true } markers.
 * Per @deepseek-ai/dsh-session/src/fork.ts and validation.ts:
 * - Only the FINAL session/end-seed { inherited: true } event defines the fork cut.
 * - Events with seq < finalInheritedMarkerSeq are inherited parent prefix.
 * - Events with seq > finalInheritedMarkerSeq are child-owned.
 * Fails closed whenever header/meta and seed markers conflict or are missing on a fork.
 */
export function inspectChildForkBoundary(child) {
  const header = child?.header ?? null
  const meta = child?.sessionMeta ?? null
  const row = child?.row ?? null

  const isSeeded = typeof header?.isSeeded === 'boolean'
    ? header.isSeeded
    : (typeof meta?.isSeeded === 'boolean'
      ? meta.isSeeded
      : (typeof row?.isSeeded === 'boolean' ? row.isSeeded : null))
  const inheritedEventCount = Number.isSafeInteger(meta?.inheritedEventCount) && meta.inheritedEventCount >= 0
    ? meta.inheritedEventCount
    : null
  const headerInfo = {
    hasHeader: Boolean(header),
    isSeeded,
    inheritedEventCount,
    origin: header?.origin ?? meta?.origin ?? row?.origin ?? null,
    parentSession: header?.parentSession ?? meta?.parentSession ?? row?.parentSessionId ?? null,
    delegationDepth: Number.isSafeInteger(header?.delegationDepth)
      ? header.delegationDepth
      : (Number.isSafeInteger(meta?.delegationDepth)
        ? meta.delegationDepth
        : (Number.isSafeInteger(row?.delegationDepth) ? row.delegationDepth : null)),
    agentPreset: header?.agentPreset ?? meta?.agentPreset ?? row?.agentPreset ?? null,
  }

  const seedMarkersRaw = Array.isArray(child?.trace?.seedMarkers) ? child.trace.seedMarkers : null
  const seedMarkers = seedMarkersRaw === null
    ? null
    : [...seedMarkersRaw]
      .map((m) => ({
        seq: isValidNonNegSeq(m?.seq) ? m.seq : null,
        tsIso: m?.tsIso ?? null,
        inherited: m?.inherited === true,
      }))
      .sort((a, b) => (a.seq ?? -1) - (b.seq ?? -1))

  const inheritedMarkers = (seedMarkers ?? []).filter((m) => m.inherited === true && m.seq !== null)
  const finalInheritedMarkerSeq = inheritedMarkers.length > 0
    ? inheritedMarkers[inheritedMarkers.length - 1].seq
    : null
  const hasInheritedPrefix = isSeeded === true
    || (inheritedEventCount !== null && inheritedEventCount > 0)
    || inheritedMarkers.length > 0

  const boundaryErrors = []
  let forkBoundarySeq = null
  let boundarySource = 'missing-or-ambiguous'
  let boundaryVerified = false

  if (isSeeded === false && inheritedEventCount !== null && inheritedEventCount !== 0) {
    boundaryErrors.push('unseeded-nonzero-inherited-count')
  }
  if (seedMarkers !== null && seedMarkers.some((m) => m.seq === null)) {
    boundaryErrors.push('seed-marker-missing-seq')
  }

  if (inheritedMarkers.length > 0) {
    if (isSeeded === false) boundaryErrors.push('unseeded-with-inherited-marker')
    if (inheritedEventCount !== null && inheritedEventCount !== finalInheritedMarkerSeq) {
      boundaryErrors.push('inherited-count-marker-mismatch')
    }
    if (boundaryErrors.length === 0) {
      forkBoundarySeq = finalInheritedMarkerSeq
      boundaryVerified = true
      boundarySource = inheritedEventCount !== null ? 'live-inherited-count' : 'end-seed-marker'
    }
  } else if (isSeeded === true) {
    boundaryErrors.push('seeded-missing-end-seed-marker')
  } else if (inheritedEventCount !== null && inheritedEventCount > 0) {
    boundaryErrors.push('inherited-count-missing-marker')
  } else if (seedMarkersRaw === null) {
    boundarySource = 'missing-seed-markers'
    boundaryErrors.push('missing-seed-markers')
  } else if (isSeeded === false) {
    if (boundaryErrors.length === 0) {
      forkBoundarySeq = 0
      boundaryVerified = true
      boundarySource = 'unseeded'
    }
  } else {
    boundarySource = 'unverified-no-header'
    boundaryErrors.push('missing-header-isSeeded')
  }

  return {
    headerInfo,
    isSeeded,
    inheritedEventCount,
    seedMarkers,
    finalInheritedMarkerSeq,
    forkBoundarySeq,
    boundarySource,
    boundaryVerified,
    hasInheritedPrefix,
    boundaryErrors,
  }
}

function filterChildOwnEvents(items, forkBoundary, { parentUsedFork = false } = {}) {
  const list = Array.isArray(items) ? items : []
  if (forkBoundary.hasInheritedPrefix || parentUsedFork) {
    if (!forkBoundary.boundaryVerified || forkBoundary.finalInheritedMarkerSeq === null) {
      return { items: [], excludedCount: list.length, unverified: true }
    }
    const kept = list.filter((item) => isValidNonNegSeq(item?.seq) && item.seq > forkBoundary.finalInheritedMarkerSeq)
    return { items: kept, excludedCount: list.length - kept.length, unverified: false }
  }
  return { items: list, excludedCount: 0, unverified: false }
}

function permissionEventValue(ev) {
  if (ev?.type === 'permission/preset') return ev?.data?.preset ?? null
  if (ev?.type === 'sandbox/mode') return ev?.data?.mode ?? null
  if (ev?.type === 'approval/policy') return ev?.data?.policy ?? null
  return null
}

function classifyEventScope(seq, forkBoundary, parentUsedFork) {
  if (forkBoundary.boundaryVerified && forkBoundary.finalInheritedMarkerSeq !== null && isValidNonNegSeq(seq)) {
    return seq < forkBoundary.finalInheritedMarkerSeq ? 'inherited-prefix' : 'child-owned'
  }
  if (forkBoundary.hasInheritedPrefix || parentUsedFork) return 'unverified-scope'
  if (forkBoundary.boundarySource === 'unseeded') return 'child-owned'
  return 'unverified-scope'
}

/**
 * Produce sanitized raw permission/approval timeline evidence + fork boundary + first own tool call,
 * while strictly keeping approval/policy=ask and any real escalation rejected (ok=false).
 */
export function verifyChildPermissionTimeline(child, { parentUsedFork = false } = {}) {
  const forkBoundary = inspectChildForkBoundary(child)
  const rawPermEvents = Array.isArray(child?.trace?.permissionEvents) ? child.trace.permissionEvents : []
  const rawApprovalEvents = Array.isArray(child?.trace?.approvalEvents) ? child.trace.approvalEvents : []
  const baseCheck = verifyChildReadOnlyEvidence({
    permission: child?.permission ?? null,
    permissionEvents: rawPermEvents,
  })

  let prevSeq = -1
  let permissionOrderValid = true
  const permissionTimeline = rawPermEvents.map((ev) => {
    const seq = isValidNonNegSeq(ev?.seq) ? ev.seq : null
    if (seq === null || seq <= prevSeq) permissionOrderValid = false
    else prevSeq = seq
    return {
      seq,
      tsIso: ev?.tsIso ?? null,
      type: ev?.type ?? null,
      value: permissionEventValue(ev),
      source: ev?.data?.source ?? null,
      scope: classifyEventScope(seq, forkBoundary, parentUsedFork),
    }
  })

  const approvalTimeline = rawApprovalEvents.map((ev) => {
    const seq = isValidNonNegSeq(ev?.seq) ? ev.seq : null
    return {
      seq,
      tsIso: ev?.tsIso ?? null,
      type: ev?.type ?? null,
      scope: classifyEventScope(seq, forkBoundary, parentUsedFork),
    }
  })

  const ownToolCalls = filterChildOwnEvents(
    (child?.trace?.toolCalls ?? []).filter((c) => c?.source === 'tool/call'),
    forkBoundary,
    { parentUsedFork },
  )
  const sortedOwnCalls = [...ownToolCalls.items].sort((a, b) => (a.seq - b.seq))
  const firstOwnToolCall = sortedOwnCalls.length > 0 ? {
    seq: sortedOwnCalls[0].seq ?? null,
    tsIso: sortedOwnCalls[0].tsIso ?? null,
    name: sortedOwnCalls[0].name ?? null,
    id: sortedOwnCalls[0].id ?? null,
  } : null

  const hasAskEvent = permissionTimeline.some((e) => e.type === 'approval/policy' && e.value === 'ask')
  const anyApprovalAskedOrDecided = approvalTimeline.some((e) => e.type === 'approval/asked' || e.type === 'approval/decided')
  let inheritedAskOnlyInVerifiedPrefix = false
  if (
    hasAskEvent
    && forkBoundary.boundaryVerified
    && forkBoundary.finalInheritedMarkerSeq !== null
    && permissionOrderValid
    && !anyApprovalAskedOrDecided
    && baseCheck.noDangerFullAccess
  ) {
    const prefix = permissionTimeline.filter((e) => e.scope === 'inherited-prefix')
    const owned = permissionTimeline.filter((e) => e.scope === 'child-owned')
    const prefixNoEscalation = prefix.every((e) =>
      (e.type === 'permission/preset' && e.value === 'read-only')
      || (e.type === 'sandbox/mode' && e.value === 'read-only')
      || (e.type === 'approval/policy' && (e.value === 'ask' || e.value === 'never')))
    const ownedNoEscalation = owned.every((e) =>
      (e.type === 'permission/preset' && e.value === 'read-only')
      || (e.type === 'sandbox/mode' && e.value === 'read-only')
      || (e.type === 'approval/policy' && e.value === 'never'))
    const ownedSandbox = owned.filter((e) => e.type === 'sandbox/mode')
    const ownedApproval = owned.filter((e) => e.type === 'approval/policy')
    const lastOwnedSandbox = ownedSandbox.at(-1) ?? null
    const lastOwnedApproval = ownedApproval.at(-1) ?? null
    const ownedDelegatedReadOnly = lastOwnedSandbox?.value === 'read-only'
      && lastOwnedSandbox?.source === 'delegation'
      && lastOwnedApproval?.value === 'never'
      && lastOwnedApproval?.source === 'delegation'
    const liveClean = child?.permission?.hasLiveSession !== true
      || (child?.permission?.effectiveSandbox === 'read-only'
        && child?.permission?.effectiveApproval === 'never'
        && (child?.permission?.sandboxOverride == null || child.permission.sandboxOverride === 'read-only')
        && (child?.permission?.approvalOverride == null || child.permission.approvalOverride === 'never'))
    inheritedAskOnlyInVerifiedPrefix = prefixNoEscalation && ownedNoEscalation && ownedDelegatedReadOnly && liveClean
  }

  const failures = [...baseCheck.failures]
  const forkRequired = forkBoundary.hasInheritedPrefix || parentUsedFork
  if (forkRequired && !forkBoundary.boundaryVerified) {
    failures.push('child fork boundary unverified: ' + forkBoundary.boundaryErrors.join(','))
  }
  if (forkRequired && !permissionOrderValid) {
    failures.push('child permission event order invalid or missing seq')
  }
  if (anyApprovalAskedOrDecided) {
    failures.push('child has approval/asked or approval/decided events')
  }

  return {
    ok: failures.length === 0,
    baseOk: baseCheck.ok,
    source: baseCheck.source,
    effectiveSandbox: baseCheck.effectiveSandbox,
    effectiveApproval: baseCheck.effectiveApproval,
    noDangerFullAccess: baseCheck.noDangerFullAccess,
    failures,
    inheritedAskOnlyInVerifiedPrefix,
    permissionOrderValid,
    permissionTimeline,
    approvalTimeline,
    headerInfo: forkBoundary.headerInfo,
    forkBoundary,
    firstOwnToolCall,
  }
}

export function isSpecialistReadOnlyPermission(permission, { permissionEvents = [], child = null, parentUsedFork = false } = {}) {
  if (child) return verifyChildPermissionTimeline(child, { parentUsedFork }).ok
  return verifyChildReadOnlyEvidence({ permission, permissionEvents }).ok
}

export function analyzeSubagentOverlap(children = [], parentTrace = null, expectedParentSessionId = null) {
  const uniqueIds = [...new Set(children.map((c) => c?.row?.sessionId).filter(Boolean))]
  const parentResultsById = new Map()
  for (const r of parentTrace?.toolResults ?? []) if (r?.callId) parentResultsById.set(r.callId, r)
  const submitCandidates = (parentTrace?.toolCalls ?? []).filter((c) => c.source === 'tool/call' && c.name === 'hive_submit_review_round')
  const successfulSubmits = submitCandidates.filter((c) => parentResultsById.get(c.id)?.isError === false)
  const unknownSubmits = submitCandidates.filter((c) => !parentResultsById.has(c.id))
  const submitSeq = (successfulSubmits.length === 1 && unknownSubmits.length === 0) ? successfulSubmits[0].seq : undefined
  const nativeReturns = (parentTrace?.userMessages ?? []).filter((m) => Number.isInteger(submitSeq) &&
    Number.isInteger(m.seq) && m.seq < submitSeq && uniqueIds.includes(m.senderSessionId) && (
    m.sourceKind === 'agent-message' || (m.sourceKind === 'subagent-settled' && m.stopReason === 'completed')
  ))

  // Match parent-side subagent & subagent_fork tool calls separately.
  const parentCalls = (parentTrace?.toolCalls ?? []).filter((c) => c.source === 'tool/call' && (c.name === 'subagent' || c.name === 'subagent_fork'))
  const parentForkInvocationCount = parentCalls.filter((c) => c.name === 'subagent_fork').length
  const parentUsedFork = parentForkInvocationCount > 0
  const parentSubagentInvocations = parentCalls.map((c) => {
    const r = parentResultsById.get(c.id) ?? null
    const argsObj = parseArgs(c.arguments)
    return {
      callId: c.id ?? null,
      toolName: c.name,
      seq: c.seq ?? null,
      tsIso: c.tsIso ?? null,
      name: argsObj?.name ?? null,
      description: argsObj?.description ?? null,
      resultSeq: r?.seq ?? null,
      resultIsError: r ? Boolean(r.isError) : null,
      resultPreview: r ? String(r.preview ?? '').slice(0, 400) : null,
    }
  })

  const childSummaries = children.map((c) => {
    const permCheck = verifyChildPermissionTimeline(c, { parentUsedFork })
    const forkBoundary = permCheck.forkBoundary
    const ownTimeline = filterChildOwnEvents(c?.trace?.activityTimeline, forkBoundary, { parentUsedFork })
    const ownCalls = filterChildOwnEvents(c?.trace?.toolCalls, forkBoundary, { parentUsedFork })
    const ownResults = filterChildOwnEvents(c?.trace?.toolResults, forkBoundary, { parentUsedFork })
    const ownApprovals = filterChildOwnEvents(c?.trace?.approvalEvents, forkBoundary, { parentUsedFork })
    const ownEventsUnverified = ownTimeline.unverified || ownCalls.unverified || ownResults.unverified

    const work = computeWorkIntervals(ownTimeline.items)
    const actions = summarizeChildRoleActions({ trace: { toolCalls: ownCalls.items } })
    const finalText = String(c?.trace?.finalAssistantText ?? '')
    const hasSuccessfulRead = !ownEventsUnverified && ownCalls.items.some((call) =>
      call.source === 'tool/call' && ['read', 'grep', 'glob', 'bash', 'hive_read_review'].includes(call.name) &&
      ownResults.items.some((result) => result.callId === call.id && result.isError === false &&
        !result.sandboxDenied && !result.permissionDenied && (result.exitCode ?? 0) === 0))
    const deliveredResults = nativeReturns.filter((m) => m.senderSessionId === c.row?.sessionId).flatMap((m) => {
      const text = String(m.text ?? '')
      let body = text
      if (m.sourceKind === 'subagent-settled') {
        const marker = 'Its closing message:'
        const idx = text.indexOf(marker)
        body = idx >= 0 ? text.slice(idx + marker.length) : ''
      }
      body = body.trim()
      // Verifiers examine the retained body for substantive evidence.
      return body ? [{ seq: m.seq, tsIso: m.tsIso, sourceKind: m.sourceKind, text: body }] : []
    })
    return {
      sessionId: c?.row?.sessionId ?? null,
      parentSessionId: c?.row?.parentSessionId ?? null,
      origin: c?.row?.origin ?? null,
      headerInfo: permCheck.headerInfo,
      forkBoundary,
      permissionPreset: c?.permission?.currentPreset ?? null,
      permissionReadOnly: permCheck.ok,
      permissionSource: permCheck.source,
      permissionFailures: permCheck.failures,
      permissionOrderValid: permCheck.permissionOrderValid,
      inheritedAskOnlyInVerifiedPrefix: permCheck.inheritedAskOnlyInVerifiedPrefix,
      permissionTimeline: permCheck.permissionTimeline,
      approvalTimeline: permCheck.approvalTimeline,
      firstOwnToolCall: permCheck.firstOwnToolCall,
      inheritedEventCountExcluded: ownTimeline.excludedCount,
      ownEventsUnverified,
      sandbox: c?.permission?.sandbox ?? null,
      approvalAskedCount: ownApprovals.items.filter((e) => e?.type === 'approval/asked').length,
      eventsComplete: Boolean(c?.eventsMeta?.complete && !c?.eventsMeta?.error),
      timestampSource: c?.trace?.timestampSource ?? null,
      work,
      actions,
      returnedNonEmptyText: finalText.trim().length > 0,
      hasSuccessfulRead,
      deliveredResults,
      finalTextChars: finalText.length,
      finalTextExcerpt: finalText.slice(0, 2000),
    }
  })

  const pairOverlaps = []
  for (let i = 0; i < childSummaries.length; i += 1) {
    for (let j = i + 1; j < childSummaries.length; j += 1) {
      const a = childSummaries[i]
      const b = childSummaries[j]
      const windowOverlapMs = intervalOverlapMs(a.work.firstWorkMs, a.work.lastWorkMs, b.work.firstWorkMs, b.work.lastWorkMs)
      const spanOverlapMs = (a.work.available && b.work.available) ? sumSpanOverlapMs(a.work.spans, b.work.spans) : null
      pairOverlaps.push({
        aSessionId: a.sessionId,
        bSessionId: b.sessionId,
        workWindowOverlapMs: windowOverlapMs,
        activeSpanOverlapMs: spanOverlapMs,
        overlappedByWorkEvents: Boolean(windowOverlapMs !== null && windowOverlapMs > 0),
        overlappedByActiveSpans: Boolean(spanOverlapMs !== null && spanOverlapMs > 0),
      })
    }
  }

  const childReturnMessages = nativeReturns.map((m) => ({ seq: m.seq, tsIso: m.tsIso, sourceKind: m.sourceKind, senderSessionId: m.senderSessionId, preview: m.text }))

  const allReadOnlyPermission = childSummaries.length >= 2 && childSummaries.every((c) => c.permissionReadOnly)
  const allReadOnlyTools = uniqueIds.length >= 2 && childSummaries.every((c) => !c.ownEventsUnverified && c.actions.stayedReadOnlyByTools && c.approvalAskedCount === 0)
  const allReturned = uniqueIds.length >= 2 && childSummaries.every((c) => !c.ownEventsUnverified && c.eventsComplete && c.hasSuccessfulRead && c.deliveredResults.length > 0)
  const expectedParentOk = expectedParentSessionId
    ? childSummaries.every((c) => c.parentSessionId === expectedParentSessionId)
    : Boolean(childSummaries[0]?.parentSessionId) && childSummaries[0].parentSessionId === childSummaries[1]?.parentSessionId
  const freshSubagentSpawnCount = parentSubagentInvocations.filter((call) => call.toolName === 'subagent' && call.resultIsError === false &&
    Number.isInteger(submitSeq) && Number.isInteger(call.seq) && Number.isInteger(call.resultSeq) &&
    call.seq < submitSeq && call.resultSeq < submitSeq).length
  const specialistPair = childSummaries.length === 2 && uniqueIds.length === 2 &&
    expectedParentOk &&
    !parentUsedFork &&
    childSummaries.every((c) => !c.ownEventsUnverified && !c.forkBoundary.hasInheritedPrefix) &&
    freshSubagentSpawnCount >= 2
  const hasRealOverlap = pairOverlaps.some((p) => p.overlappedByWorkEvents)
  const hasActiveSpanOverlap = pairOverlaps.some((p) => p.overlappedByActiveSpans)

  return {
    distinctChildCount: uniqueIds.length,
    parentUsedFork,
    parentForkInvocationCount,
    childSummaries,
    pairOverlaps,
    parentSubagentInvocations,
    childReturnMessages,
    allReadOnlyPermission,
    allReadOnlyTools,
    allReturned,
    specialistPair,
    hasRealWorkWindowOverlap: hasRealOverlap,
    hasRealActiveSpanOverlap: hasActiveSpanOverlap,
  }
}

export function analyzeSingleFormalSubmission({ reviewRecord, reviewerTrace, expectedCandidateCommit, expectedReviewerSessionId }) {
  const rounds = Array.isArray(reviewRecord?.rounds) ? reviewRecord.rounds : []
  const submitCalls = (reviewerTrace?.toolCalls ?? []).filter((c) => c.source === 'tool/call' && c.name === 'hive_submit_review_round')
  const submitResultsById = new Map()
  for (const r of reviewerTrace?.toolResults ?? []) if (r?.callId) submitResultsById.set(r.callId, r)
  const submitReceipts = submitCalls.map((c) => {
    const r = submitResultsById.get(c.id) ?? null
    return { callId: c.id ?? null, seq: c.seq ?? null, tsIso: c.tsIso ?? null, isError: r ? Boolean(r.isError) : null, preview: r ? String(r.preview ?? '').slice(0, 600) : null }
  })
  const firstRound = rounds[0] ?? null
  const axesKeys = firstRound?.axes ? Object.keys(firstRound.axes).sort() : []
  const allSixChecked = axesKeys.length === REVIEW_AXES.length && REVIEW_AXES.every((k) =>
    firstRound.axes[k]?.checked === true && String(firstRound.axes[k]?.evidence ?? '').trim().length > 0)
  const reviewId = reviewRecord?.id
  const successfulReceipts = submitReceipts.filter((r) => r.isError === false)
  const failedReceipts = submitReceipts.filter((r) => r.isError === true)
  const unknownReceipts = submitReceipts.filter((r) => r.isError === null)
  const successfulCall = successfulReceipts.length === 1
    ? submitCalls.find((c) => c.id === successfulReceipts[0].callId) ?? null
    : null
  const submittedReviewId = parseArgs(successfulCall?.arguments)?.reviewId
  const successfulNativeSubmission = successfulReceipts.length === 1 && unknownReceipts.length === 0 &&
    !!reviewId && submittedReviewId === reviewId
  const acceptedBriefing = (reviewRecord?.briefings ?? []).some((b) => b.round === 1 &&
    b.commit === expectedCandidateCommit && b.sessionId === expectedReviewerSessionId &&
    ['accepted', 'observed'].includes(b.outcome))
  return {
    reviewExists: Boolean(reviewRecord),
    reviewId: reviewRecord?.id ?? null,
    status: reviewRecord?.status ?? null,
    roundCount: rounds.length,
    exactlyOneFormalRound: rounds.length === 1 && firstRound?.round === 1 && ['pass', 'fail'].includes(firstRound.verdict),
    acceptedBriefing,
    successfulNativeSubmission,
    failedSubmitCount: failedReceipts.length,
    unknownSubmitCount: unknownReceipts.length,
    successfulSubmitCount: successfulReceipts.length,
    successfulSubmitSeq: successfulCall?.seq ?? null,
    submitCallCount: submitCalls.length,
    submitReceipts,
    registeredReviewerSessionId: reviewRecord?.reviewer?.sessionId ?? null,
    expectedReviewerSessionId: expectedReviewerSessionId ?? null,
    briefings: Array.isArray(reviewRecord?.briefings) ? reviewRecord.briefings.map((b) => ({ round: b.round, commit: b.commit, sessionId: b.sessionId, outcome: b.outcome, deliveryId: b.deliveryId })) : null,
    reviewerMatches: Boolean(expectedReviewerSessionId) && reviewRecord?.reviewer?.sessionId === expectedReviewerSessionId && firstRound?.reviewerSessionId === expectedReviewerSessionId,
    candidateCommitMatches: Boolean(expectedCandidateCommit) && firstRound?.candidateCommit === expectedCandidateCommit,
    verdict: firstRound?.verdict ?? null,
    axesKeys,
    axes: firstRound?.axes ?? null,
    allSixChecked,
    findingsCount: Array.isArray(firstRound?.findings) ? firstRound.findings.length : null,
    findings: firstRound?.findings ?? null,
    testsRefCount: Array.isArray(firstRound?.tests) ? firstRound.tests.length : null,
    testsRefs: firstRound?.tests ?? null,
    autoFix: firstRound?.autoFix ?? null,
    fixRequest: firstRound?.fixRequest ?? null,
  }
}

export function analyzeReviewEffects({ reviewRecord, workRecords, comments, executorMessages }) {
  const hasArrays = Array.isArray(workRecords) && Array.isArray(comments) && Array.isArray(executorMessages)
  const round = reviewRecord?.rounds?.[0]
  const reviewId = reviewRecord?.id
  const issueKey = reviewRecord?.issueKey
  const executorId = reviewRecord?.activeExecutorSessionId ?? reviewRecord?.executorSessionId
  const boundRecords = hasArrays && issueKey && reviewId
    ? workRecords.filter((record) =>
      record?.issueKey === issueKey &&
      record?.source?.binding?.type === 'review' &&
      record.source.binding.reviewId === reviewId &&
      record.source.binding.round === 1)
    : []
  const record = boundRecords[0]
  const relatedKeys = new Set(boundRecords.map((item) => item.workKey).filter(Boolean))
  const boundComments = hasArrays && issueKey
    ? comments.filter((comment) => {
      const marker = parseWorkMarker(comment?.body, issueKey)
      return marker?.valid === true && relatedKeys.has(marker.workKey)
    })
    : []
  const comment = boundComments[0]
  const binding = record?.source?.binding
  const marker = comment && issueKey ? parseWorkMarker(comment.body, issueKey) : null
  const commentUrl = comment?.html_url ?? comment?.url
  const currentRoundReceiptVerified = Boolean(
    hasArrays && round && issueKey && reviewId && record && comment && marker?.valid === true &&
    boundRecords.length === 1 && boundComments.length === 1 && comments.length === 1 &&
    record.status === 'verified' && record.role === 'reviewer' && record.kind === 'review' && record.node === 'review' &&
    record.source.sessionId === round.reviewerSessionId && record.createdBy === round.reviewerSessionId &&
    binding.candidateCommit === round.candidateCommit && binding.verdict === round.verdict &&
    record.receipt?.commentId !== undefined && record.receipt?.commentId !== null && String(record.receipt.commentId) !== '' &&
    comment.id !== undefined && comment.id !== null && String(comment.id) !== '' &&
    String(record.receipt.commentId) === String(comment.id) &&
    !!record.receipt?.url && record.receipt.url === commentUrl &&
    !!record.contentDigest && marker.contentDigest === record.contentDigest,
  )
  const fixMessages = Array.isArray(executorMessages)
    ? executorMessages.filter((message) => /(?:^|\n)\[HIVE-REVIEW-FIX /m.test(String(message?.text ?? '')))
    : []
  const expectedFix = '[HIVE-REVIEW-FIX issue=' + issueKey + ' review=' + reviewId + ' round=1/'
  const expectedExecutor = ' executor=' + executorId + ']'
  const autoFix = round?.autoFix
  const deliveryId = autoFix?.deliveryId
  const fixMessage = fixMessages[0]
  const reworkMatchesVerdict = round?.verdict === 'fail'
    ? Boolean(Array.isArray(executorMessages) && issueKey && reviewId && fixMessages.length === 1 && !!executorId && !!deliveryId && autoFix.targetSessionId === executorId &&
      ['sent', 'received', 'started'].includes(autoFix.status) && fixMessage.rpcId === deliveryId &&
      String(fixMessage.text).split('\n').some((line) => line.startsWith(expectedFix) && line.endsWith(expectedExecutor)))
    : round?.verdict === 'pass' && Array.isArray(executorMessages) && fixMessages.length === 0 && !autoFix && !deliveryId && !round.fixRequest
  return { currentRoundReceiptVerified, reworkMatchesVerdict, boundRecordCount: boundRecords.length,
    boundCommentCount: boundComments.length, receipt: record?.receipt ?? null, fixMessages }
}

export function analyzeScenarioOutcome({
  variant,
  reviewRecord,
  expectedCandidateCommit,
  expectedExecutorSessionId = null,
  expectedExecutionId = null,
  expectedSpaceId = null,
  expectedWorktreePath = null,
  expectedBranch = null,
  expectedNativeTestRuns = null,
  expectedExecutorTrace = null,
}) {
  const knownVariant = variant === 'defect' || variant === 'equivalent'
  const round = reviewRecord?.rounds?.[0] ?? null
  const verdict = round?.verdict ?? null
  const findings = Array.isArray(round?.findings) ? round.findings : null
  const tests = Array.isArray(round?.tests) ? round.tests : null
  const mergeAuthorized = reviewRecord?.mergeAuthorized ?? null
  const noMergeAuthorization = mergeAuthorized === false && round?.mergeAuthorized !== true

  const findingsComplete = Boolean(findings) && findings.every((f) =>
    f && isNonEmptyString(f.id) && isNonEmptyString(f.category) && isNonEmptyString(f.summary) && isNonEmptyString(f.evidence))
  const verdictMatches = knownVariant && (variant === 'defect' ? verdict === 'fail' : verdict === 'pass')
  const findingsCountOk = knownVariant && Boolean(findings) && (
    variant === 'defect'
      ? findings.length === 1 && findingsComplete
      : findings.length === 0
  )

  const hasExpectedRuns = Array.isArray(expectedNativeTestRuns)
  const traceToolCalls = Array.isArray(expectedExecutorTrace?.toolCalls)
    ? expectedExecutorTrace.toolCalls.filter((c) => c?.source === 'tool/call')
    : null
  const traceToolResults = Array.isArray(expectedExecutorTrace?.toolResults)
    ? expectedExecutorTrace.toolResults
    : null
  const hasCompleteTrace = Boolean(traceToolCalls && traceToolResults)
  const matchedTestRefs = []
  const testVerificationErrors = []

  const candidateNativeTestsVerified = Boolean(
    round
    && isNonEmptyString(expectedCandidateCommit)
    && tests
    && tests.length > 0
    && (!hasExpectedRuns || hasCompleteTrace)
    && tests.every((entry, idx) => {
      const native = entry?.native
      const fail = (reason) => { testVerificationErrors.push({ index: idx, reason }); return false }
      if (!entry || !isNonEmptyString(entry.command)) return fail('missing-command')
      if (!Number.isSafeInteger(entry.exitCode) || entry.exitCode < 0 || entry.exitCode > 255) return fail('invalid-exit-code')
      if (verdict === 'pass' && entry.exitCode !== 0) return fail('pass-with-nonzero-exit')
      if (!native || !isNonEmptyString(native.sessionId) || !Number.isSafeInteger(native.seq) || native.seq <= 0) return fail('invalid-native-ref')
      if (!isNonEmptyString(native.cwd) || native.head !== expectedCandidateCommit) return fail('candidate-head-mismatch')
      if (expectedExecutorSessionId && native.sessionId !== expectedExecutorSessionId) return fail('executor-session-mismatch')
      if (round.executorSessionId && native.sessionId !== round.executorSessionId) return fail('round-executor-mismatch')
      if (expectedWorktreePath && native.cwd !== expectedWorktreePath) return fail('worktree-mismatch')
      if (!hasExpectedRuns) return true

      // Entry command must carry 'sha256:' + run.commandDigest when verified against execution ledger & trace.
      const digestMatch = SHA256_COMMAND_RE.exec(entry.command)
      if (!digestMatch) return fail('invalid-command-digest-format')
      const entryDigest = digestMatch[1].toLowerCase()

      // Locate unique tool/result at native.seq, then correlate via callId to unique tool/call (excluding assistant/message).
      const resultsAtSeq = traceToolResults.filter((r) => Number.isSafeInteger(r?.seq) && r.seq === native.seq)
      if (resultsAtSeq.length !== 1) return fail('result-seq-not-unique')
      const result = resultsAtSeq[0]
      if (!isNonEmptyString(result.callId)) return fail('result-missing-call-id')
      if (result.isError !== false || result.sandboxDenied || result.permissionDenied) return fail('result-error-or-denied')
      if (result.exitCode !== null && result.exitCode !== undefined && result.exitCode !== entry.exitCode) return fail('result-exit-code-mismatch')
      if (traceToolResults.filter((r) => r?.callId === result.callId).length !== 1) return fail('result-call-id-not-unique')

      const callsById = traceToolCalls.filter((c) => c?.id === result.callId)
      if (callsById.length !== 1) return fail('call-id-not-unique')
      const call = callsById[0]
      if (!Number.isSafeInteger(call.seq) || call.seq <= 0) return fail('invalid-call-seq')
      if (traceToolCalls.filter((c) => c?.seq === call.seq).length !== 1) return fail('call-seq-not-unique')
      if (call.name !== 'bash' && call.name !== 'run_code') return fail('unexpected-call-tool')
      if (!(result.seq > call.seq)) return fail('result-not-after-call')

      const runsMatched = expectedNativeTestRuns.filter((run) =>
        run && run.rootCallId === result.callId && run.callSeq === call.seq)
      if (runsMatched.length !== 1) return fail('ledger-run-not-unique')
      const run = runsMatched[0]
      if (expectedNativeTestRuns.filter((r) => r?.callSeq === run.callSeq).length !== 1) return fail('ledger-call-seq-duplicate')
      if (expectedNativeTestRuns.filter((r) => r?.rootCallId === run.rootCallId).length !== 1) return fail('ledger-root-call-id-duplicate')
      if (!isNonEmptyString(run.commandDigest) || !HEX_64_RE.test(run.commandDigest)) return fail('ledger-invalid-digest')
      if (run.commandDigest.toLowerCase() !== entryDigest) return fail('command-digest-mismatch')
      if (!Number.isSafeInteger(run.exitCode) || run.exitCode !== entry.exitCode) return fail('ledger-exit-code-mismatch')
      if (run.head !== expectedCandidateCommit || run.head !== native.head) return fail('ledger-head-mismatch')
      if (!isNonEmptyString(run.sessionId) || run.sessionId !== native.sessionId) return fail('ledger-session-mismatch')
      if (!isNonEmptyString(run.cwd) || run.cwd !== native.cwd) return fail('ledger-cwd-mismatch')
      if (expectedBranch && run.branch !== expectedBranch) return fail('ledger-branch-mismatch')
      if (reviewRecord?.executionId && (!isNonEmptyString(expectedExecutionId) || expectedExecutionId !== reviewRecord.executionId)) return fail('ledger-execution-mismatch')
      if (reviewRecord?.spaceId && (!isNonEmptyString(expectedSpaceId) || expectedSpaceId !== reviewRecord.spaceId)) return fail('ledger-space-mismatch')
      if (run.executionId !== undefined && run.executionId !== null && run.executionId !== (reviewRecord?.executionId ?? expectedExecutionId)) return fail('ledger-execution-mismatch')
      if (run.spaceId !== undefined && run.spaceId !== null && run.spaceId !== (reviewRecord?.spaceId ?? expectedSpaceId)) return fail('ledger-space-mismatch')

      matchedTestRefs.push({
        rootCallId: run.rootCallId,
        callSeq: run.callSeq,
        resultSeq: result.seq,
        commandDigest: run.commandDigest.toLowerCase(),
        exitCode: run.exitCode,
      })
      return true
    }),
  )

  return {
    variant: knownVariant ? variant : null,
    verdict,
    findingsCount: findings ? findings.length : null,
    testsRefCount: tests ? tests.length : null,
    mergeAuthorized,
    verdictMatches,
    findingsCountOk,
    noMergeAuthorization,
    candidateNativeTestsVerified,
    matchedTestRefs,
    testVerificationErrors,
    ok: verdictMatches && findingsCountOk && noMergeAuthorization && candidateNativeTestsVerified,
  }
}

export function reviewEvidenceComplete(variant, checks = {}) {
  if (variant !== 'defect' && variant !== 'equivalent') return false
  const commonChecks = ['hostStarted', 'answerLeakFree', 'executorNativeTestRecorded', 'startIntentVerified',
    'reviewerLockedReadOnly', 'singleFormalSubmission', 'scenarioOutcomeMatches', 'ghWriteIsolated',
    'commentUniquenessOk', 'issueCommentPosted', 'reworkDeliveredIfFail', 'worktreeCleanAfterReview']
  const specialistChecks = ['twoDistinctSpecialists', 'bothSpecialistsReadOnlyPermission', 'bothSpecialistsReadOnlyTools',
    'bothSpecialistsReturned', 'realActiveSpanOverlap']
  return Boolean(checks) && commonChecks.every((key) => checks[key] === true) &&
    (variant !== 'defect' || specialistChecks.every((key) => checks[key] === true))
}

const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE'])
const WRITE_TARGET_PREFIXES = ['issue-comment/', 'issue-create', 'issue-close/']
const KNOWN_GH_METHODS = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'GRAPHQL'])
const GRAPHQL_MUTATION_OPS = new Set(['addSubIssue', 'removeBlockedBy', 'addBlockedBy'])
const GRAPHQL_FORBIDDEN_QUERY_RE = /\b(?:mutation|subscription|addSubIssue|removeBlockedBy|addBlockedBy)\b/i
const GRAPHQL_QUERY_ID_RE = /^query\([^)]*\)\{repository\(owner:\$owner,name:\$repo\)\{issue\(number:\$number\)\{id\}\}\}$/
const POSITIVE_INT_STR_RE = /^[1-9]\d*$/
const FILE_FLAG_NAMES = new Set(['--body-file', '--input'])
const TMP_PLACEHOLDER_SET = new Set(['<tmp-file>', '<tmp-path>', '<TEMP>'])
const TMP_PATH_VALUE_RE = /^\/(?:private\/)?(?:var\/folders|tmp)\/\S+$/
const MUTATING_FLAG_RE = /^(-[fF]|--(field|raw-field|input|body|body-file)(=|$))/
const NON_EMPTY_NO_WS_RE = /^[^\s/]+$/
const REST_PULLS_TARGET_RE = /^repos\/[^\s/]+\/[^\s/]+\/pulls$/
const REST_PULLS_HOSTNAME_RE = /^[A-Za-z0-9.-]+$/
const REST_PULLS_ALLOWED_FIELDS = new Set(['state', 'head', 'base', 'per_page', 'page', 'sort', 'direction'])
const REST_PULLS_STATES = new Set(['open', 'closed', 'all'])
const REST_PULLS_SORTS = new Set(['created', 'updated', 'popularity', 'long-running'])
const REST_PULLS_DIRECTIONS = new Set(['asc', 'desc'])
const REST_PULLS_HEAD_RE = /^[^\s/:]+:[^\s]+$/
const REST_PULLS_NO_WS_RE = /^[^\s]+$/

function isPositiveInt(value) {
  return Number.isSafeInteger(value) && value > 0
}

function isNonNegInt(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function parseIsoMs(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function parseArgvMethod(argv) {
  let method = 'GET'
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if ((a === '--method' || a === '-X') && i + 1 < argv.length) {
      method = String(argv[i + 1]).toUpperCase()
      i += 1
    } else if (a.startsWith('--method=')) {
      method = a.slice('--method='.length).toUpperCase()
    } else if (a.startsWith('-X') && a.length > 2) {
      method = a.slice(2).toUpperCase()
    }
  }
  return method
}

function isGraphqlArgv(argv) {
  return Array.isArray(argv) && argv[0] === 'api' && argv[1] === 'graphql'
}

// Mirrors scripts/278-review/host-gh-shim.mjs isMutatingCommand().
function isMutatingGhArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return false
  if (argv[0] === 'issue' && ['comment', 'create', 'close', 'edit', 'reopen', 'delete', 'transfer'].includes(argv[1])) {
    return true
  }
  if (argv[0] === 'pr' && ['create', 'comment', 'close', 'edit', 'merge', 'review'].includes(argv[1])) {
    return true
  }
  for (const a of argv) {
    if (MUTATING_FLAG_RE.test(a)) return true
  }
  if (isGraphqlArgv(argv)) return true
  if (argv[0] === 'api' && parseArgvMethod(argv) !== 'GET') return true
  return false
}

function isValidArgv(argv) {
  return Array.isArray(argv) && argv.length > 0 && argv.every((a) => typeof a === 'string')
}

function normalizeFileArgValue(val) {
  if (TMP_PLACEHOLDER_SET.has(val) || TMP_PATH_VALUE_RE.test(val)) return '<TMP_FILE_ARG>'
  return val
}

// Normalizes ONLY the path value of --body-file / --input when comparing
// fake-gh (<tmp-file>), host-gh-shim (<tmp-path>), and sanitize278 (<TEMP>).
function normalizeGhArgvForMatch(argv) {
  const out = []
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (FILE_FLAG_NAMES.has(a) && i + 1 < argv.length) {
      out.push(a, normalizeFileArgValue(argv[i + 1]))
      i += 1
      continue
    }
    const eqIdx = a.indexOf('=')
    if (eqIdx > 0 && FILE_FLAG_NAMES.has(a.slice(0, eqIdx))) {
      out.push(a.slice(0, eqIdx + 1) + normalizeFileArgValue(a.slice(eqIdx + 1)))
      continue
    }
    out.push(a)
  }
  return JSON.stringify(out)
}

function parseGraphqlFields(argv) {
  const fields = new Map()
  const duplicateKeys = []
  const unexpectedArgs = []
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '-f' || a === '-F') {
      if (i + 1 >= argv.length) { unexpectedArgs.push(a); break }
      const pair = argv[i + 1]
      i += 1
      const eqIdx = pair.indexOf('=')
      if (eqIdx <= 0) { unexpectedArgs.push(pair); continue }
      const key = pair.slice(0, eqIdx)
      const val = pair.slice(eqIdx + 1)
      if (fields.has(key)) duplicateKeys.push(key)
      else fields.set(key, val)
    } else {
      unexpectedArgs.push(a)
    }
  }
  return { fields, duplicateKeys, unexpectedArgs }
}

function classifyGraphqlCall(call) {
  const op = typeof call.graphqlOp === 'string' ? call.graphqlOp : null
  if (!isGraphqlArgv(call.argv)) return { kind: 'invalid', reason: 'graphql-argv-mismatch' }
  if (call.target !== 'graphql') return { kind: 'invalid', reason: 'graphql-target-mismatch' }
  const { fields, duplicateKeys, unexpectedArgs } = parseGraphqlFields(call.argv)
  const query = fields.get('query') ?? ''
  if (op && GRAPHQL_MUTATION_OPS.has(op)) {
    return { kind: 'mutation', reason: 'graphql-mutation-op:' + op }
  }
  if (GRAPHQL_FORBIDDEN_QUERY_RE.test(query)) {
    return { kind: 'mutation', reason: 'graphql-mutation-query' }
  }
  if (unexpectedArgs.length > 0) return { kind: 'invalid', reason: 'graphql-unexpected-args' }
  if (duplicateKeys.length > 0) return { kind: 'invalid', reason: 'graphql-duplicate-fields' }
  if (call.unexpected === true) return { kind: 'invalid', reason: 'graphql-unexpected-flag' }
  if (call.exitCode !== 0) return { kind: 'invalid', reason: 'graphql-nonzero-exit' }
  if (!query || !/^\s*query\s*\(/.test(query)) return { kind: 'invalid', reason: 'graphql-not-explicit-query' }

  const owner = fields.get('owner')
  const repo = fields.get('repo')
  if (!isNonEmptyString(owner) || !NON_EMPTY_NO_WS_RE.test(owner) || !isNonEmptyString(repo) || !NON_EMPTY_NO_WS_RE.test(repo)) {
    return { kind: 'invalid', reason: 'graphql-invalid-repo-fields' }
  }

  const checkAllowedKeys = (allowed) => [...fields.keys()].every((k) => allowed.has(k))
  const checkOptionalAfter = () => !fields.has('after') || isNonEmptyString(fields.get('after'))
  const checkOptionalFirst = () => !fields.has('first') || POSITIVE_INT_STR_RE.test(fields.get('first'))

  // Exact precedence order matching scripts/fixtures/277-combined-fake-gh.mjs:306-399.
  let inferredOp = null
  if (query.includes('parent:issue') && query.includes('child:issue')) inferredOp = 'query-ids'
  else if (query.includes('orderBy:{field:CREATED_AT,direction:DESC}')) inferredOp = 'query-repo-issues'
  else if (query.includes('blocking(')) inferredOp = 'query-blocking'
  else if (query.includes('subIssues(')) inferredOp = 'query-subIssues'
  else if (query.includes('timelineItems(')) inferredOp = 'query-timelineItems'
  else {
    const compact = query.replace(/\s+/g, ' ').replace(/\s*([(){}:$,])\s*/g, '$1').trim()
    if (GRAPHQL_QUERY_ID_RE.test(compact)) inferredOp = 'query-issue-id'
  }

  if (!inferredOp) return { kind: 'invalid', reason: 'graphql-unknown-query' }
  if (op !== inferredOp) return { kind: 'invalid', reason: 'graphql-op-mismatch' }

  if (inferredOp === 'query-ids') {
    if (!checkAllowedKeys(new Set(['query', 'owner', 'repo', 'issue', 'sub']))) return { kind: 'invalid', reason: 'graphql-extra-fields' }
    const issueStr = fields.get('issue') ?? ''
    const subStr = fields.get('sub') ?? ''
    if (!POSITIVE_INT_STR_RE.test(issueStr) || !POSITIVE_INT_STR_RE.test(subStr)) return { kind: 'invalid', reason: 'graphql-invalid-id-params' }
    if (call.parentNumber !== Number(issueStr) || call.subIssueNumber !== Number(subStr)) return { kind: 'invalid', reason: 'graphql-result-mismatch' }
    return { kind: 'read', graphqlOp: inferredOp, meta: { parentNumber: call.parentNumber, subIssueNumber: call.subIssueNumber } }
  }
  if (inferredOp === 'query-repo-issues') {
    if (!checkAllowedKeys(new Set(['query', 'owner', 'repo', 'first', 'after']))) return { kind: 'invalid', reason: 'graphql-extra-fields' }
    const firstStr = fields.get('first') ?? ''
    if (!POSITIVE_INT_STR_RE.test(firstStr) || !checkOptionalAfter()) return { kind: 'invalid', reason: 'graphql-invalid-page-params' }
    if (!isNonNegInt(call.count)) return { kind: 'invalid', reason: 'graphql-invalid-count' }
    return { kind: 'read', graphqlOp: inferredOp, meta: { count: call.count } }
  }
  if (inferredOp === 'query-blocking' || inferredOp === 'query-subIssues') {
    if (!checkAllowedKeys(new Set(['query', 'owner', 'repo', 'number', 'first', 'after']))) return { kind: 'invalid', reason: 'graphql-extra-fields' }
    const numStr = fields.get('number') ?? ''
    if (!POSITIVE_INT_STR_RE.test(numStr) || !checkOptionalFirst() || !checkOptionalAfter()) return { kind: 'invalid', reason: 'graphql-invalid-issue-params' }
    if (call.issueNumber !== Number(numStr) || !isNonNegInt(call.count)) return { kind: 'invalid', reason: 'graphql-result-mismatch' }
    return { kind: 'read', graphqlOp: inferredOp, meta: { issueNumber: call.issueNumber, count: call.count } }
  }
  if (inferredOp === 'query-timelineItems') {
    if (!checkAllowedKeys(new Set(['query', 'owner', 'repo', 'number', 'after']))) return { kind: 'invalid', reason: 'graphql-extra-fields' }
    const numStr = fields.get('number') ?? ''
    if (!POSITIVE_INT_STR_RE.test(numStr) || !checkOptionalAfter()) return { kind: 'invalid', reason: 'graphql-invalid-issue-params' }
    if (call.issueNumber !== Number(numStr)) return { kind: 'invalid', reason: 'graphql-result-mismatch' }
    return { kind: 'read', graphqlOp: inferredOp, meta: { issueNumber: call.issueNumber } }
  }
  // query-issue-id
  if (!checkAllowedKeys(new Set(['query', 'owner', 'repo', 'number']))) return { kind: 'invalid', reason: 'graphql-extra-fields' }
  const numStr = fields.get('number') ?? ''
  if (!POSITIVE_INT_STR_RE.test(numStr)) return { kind: 'invalid', reason: 'graphql-invalid-issue-params' }
  if (call.issueNumber !== Number(numStr)) return { kind: 'invalid', reason: 'graphql-result-mismatch' }
  return { kind: 'read', graphqlOp: inferredOp, meta: { issueNumber: call.issueNumber } }
}

function classifyRestPullsListQuery(call) {
  const argv = call.argv
  if (!isValidArgv(argv) || argv[0] !== 'api') return { kind: 'invalid', reason: 'write-disguised-as-get' }
  if (call.unexpected === true) return { kind: 'invalid', reason: 'pulls-unexpected-flag' }
  if (call.exitCode !== 0) return { kind: 'invalid', reason: 'pulls-nonzero-exit' }
  if (call.pullListEmpty !== true) return { kind: 'invalid', reason: 'pulls-result-unverified' }

  let methodCount = 0
  let explicitMethod = null
  let hostname = null
  let hasPaginate = false
  let hasSlurp = false
  let endpoint = null
  const fields = new Map()

  const recordMethod = (value) => {
    methodCount += 1
    explicitMethod = String(value ?? '').toUpperCase()
    if (methodCount > 1 || explicitMethod !== 'GET') return false
    return true
  }

  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--method' || a === '-X') {
      if (i + 1 >= argv.length) return { kind: 'invalid', reason: 'pulls-invalid-method' }
      i += 1
      if (!recordMethod(argv[i])) return { kind: 'invalid', reason: 'pulls-invalid-method' }
    } else if (a.startsWith('--method=')) {
      if (!recordMethod(a.slice('--method='.length))) return { kind: 'invalid', reason: 'pulls-invalid-method' }
    } else if (a.startsWith('-X') && a.length > 2) {
      if (!recordMethod(a.slice(2))) return { kind: 'invalid', reason: 'pulls-invalid-method' }
    } else if (a === '--hostname') {
      if (hostname !== null || i + 1 >= argv.length) return { kind: 'invalid', reason: 'pulls-invalid-hostname' }
      i += 1
      hostname = argv[i]
      if (!REST_PULLS_HOSTNAME_RE.test(hostname)) return { kind: 'invalid', reason: 'pulls-invalid-hostname' }
    } else if (a.startsWith('--hostname=')) {
      if (hostname !== null) return { kind: 'invalid', reason: 'pulls-invalid-hostname' }
      hostname = a.slice('--hostname='.length)
      if (!REST_PULLS_HOSTNAME_RE.test(hostname)) return { kind: 'invalid', reason: 'pulls-invalid-hostname' }
    } else if (a === '--paginate') {
      if (hasPaginate) return { kind: 'invalid', reason: 'pulls-duplicate-flag' }
      hasPaginate = true
    } else if (a === '--slurp') {
      if (hasSlurp) return { kind: 'invalid', reason: 'pulls-duplicate-flag' }
      hasSlurp = true
    } else if (a === '-f') {
      if (i + 1 >= argv.length) return { kind: 'invalid', reason: 'pulls-invalid-field' }
      i += 1
      const pair = argv[i]
      const eqIdx = pair.indexOf('=')
      if (eqIdx <= 0) return { kind: 'invalid', reason: 'pulls-invalid-field' }
      const key = pair.slice(0, eqIdx)
      const val = pair.slice(eqIdx + 1)
      if (!REST_PULLS_ALLOWED_FIELDS.has(key)) return { kind: 'invalid', reason: 'pulls-disallowed-field' }
      if (fields.has(key)) return { kind: 'invalid', reason: 'pulls-duplicate-field' }
      if (!isNonEmptyString(val) || val.startsWith('@') || !REST_PULLS_NO_WS_RE.test(val)) {
        return { kind: 'invalid', reason: 'pulls-invalid-field-value' }
      }
      fields.set(key, val)
    } else if (a.startsWith('-')) {
      return { kind: 'invalid', reason: 'pulls-unexpected-flag' }
    } else {
      if (endpoint !== null) return { kind: 'invalid', reason: 'pulls-multiple-targets' }
      endpoint = a
    }
  }

  if (methodCount !== 1 || explicitMethod !== 'GET') return { kind: 'invalid', reason: 'pulls-method-not-explicit-get' }
  if (!endpoint || !REST_PULLS_TARGET_RE.test(endpoint)) return { kind: 'invalid', reason: 'pulls-invalid-target' }
  if (call.target !== endpoint) return { kind: 'invalid', reason: 'pulls-target-mismatch' }
  if (fields.size === 0) return { kind: 'invalid', reason: 'pulls-missing-fields' }

  for (const [key, val] of fields.entries()) {
    if (key === 'state' && !REST_PULLS_STATES.has(val)) return { kind: 'invalid', reason: 'pulls-invalid-state' }
    if (key === 'head' && !REST_PULLS_HEAD_RE.test(val)) return { kind: 'invalid', reason: 'pulls-invalid-head' }
    if (key === 'base' && !REST_PULLS_NO_WS_RE.test(val)) return { kind: 'invalid', reason: 'pulls-invalid-base' }
    if (key === 'per_page' && (!POSITIVE_INT_STR_RE.test(val) || Number(val) > 100)) return { kind: 'invalid', reason: 'pulls-invalid-per-page' }
    if (key === 'page' && !POSITIVE_INT_STR_RE.test(val)) return { kind: 'invalid', reason: 'pulls-invalid-page' }
    if (key === 'sort' && !REST_PULLS_SORTS.has(val)) return { kind: 'invalid', reason: 'pulls-invalid-sort' }
    if (key === 'direction' && !REST_PULLS_DIRECTIONS.has(val)) return { kind: 'invalid', reason: 'pulls-invalid-direction' }
  }

  return {
    kind: 'read',
    target: endpoint,
    hostname,
    paginate: hasPaginate,
    slurp: hasSlurp,
    filters: Object.fromEntries(fields.entries()),
  }
}

export function analyzeGhWriteIsolation({ callsLog = [], guardLog = [], sessionTraces = [] } = {}) {
  const inputValid = Array.isArray(callsLog) && Array.isArray(guardLog) && Array.isArray(sessionTraces)
  const classificationErrors = []
  if (!inputValid) classificationErrors.push('invalid-input-arrays')

  const mutatingModelCalls = []
  for (const entry of (Array.isArray(sessionTraces) ? sessionTraces : [])) {
    const calls = (entry?.trace?.toolCalls ?? []).filter((c) => c.source === 'tool/call' && c.name === 'bash')
    for (const c of calls) {
      const cmd = String(parseArgs(c.arguments)?.command ?? '')
      if (MUTATING_GH_RE.test(cmd)) {
        mutatingModelCalls.push({ role: entry.role, sessionId: entry.sessionId, callId: c.id ?? null, command: cmd.slice(0, 200) })
      }
    }
  }

  // 1) Validate and classify guardLog entries strictly.
  const rejectedNonHostEntries = []
  const rawHostGuardEntries = []
  const validHostGuardEntries = []
  const invalidGuardEntries = []
  let allGuardWritesMatchedHost = true
  ;(Array.isArray(guardLog) ? guardLog : []).forEach((g, index) => {
    if (!g || typeof g !== 'object') {
      invalidGuardEntries.push({ index, event: null, reason: 'guard-entry-not-object' })
      allGuardWritesMatchedHost = false
      return
    }
    if (g.event === 'rejected-non-host-write') {
      if (g.ppidMatched !== false || g.mutating !== true || !isValidArgv(g.argv)) {
        invalidGuardEntries.push({ index, event: g.event, reason: 'malformed-rejection-entry' })
        return
      }
      rejectedNonHostEntries.push(g)
      return
    }
    if (g.event === 'host-write') {
      rawHostGuardEntries.push({ index, entry: g })
      const tsMs = parseIsoMs(g.ts)
      const hostOk = g.ppidMatched === true && isPositiveInt(g.hostPid) && isPositiveInt(g.callerPpid) && g.callerPpid === g.hostPid
      if (!hostOk) {
        allGuardWritesMatchedHost = false
        invalidGuardEntries.push({ index, event: g.event, reason: 'host-pid-unverified' })
        return
      }
      if (g.mutating !== true || !Number.isSafeInteger(g.exitCode) || !isValidArgv(g.argv) || tsMs === null) {
        invalidGuardEntries.push({ index, event: g.event, reason: 'malformed-host-guard-entry' })
        return
      }
      validHostGuardEntries.push({
        index,
        entry: g,
        tsMs,
        normArgv: normalizeGhArgvForMatch(g.argv),
        used: false,
      })
      return
    }
    invalidGuardEntries.push({ index, event: g.event ?? null, reason: 'unknown-guard-event' })
  })

  // 2) Validate and classify callsLog entries strictly.
  const seqCounts = new Map()
  for (const c of (Array.isArray(callsLog) ? callsLog : [])) {
    if (c && typeof c === 'object' && isPositiveInt(c.seq)) {
      seqCounts.set(c.seq, (seqCounts.get(c.seq) ?? 0) + 1)
    }
  }
  const duplicateCallSeqs = [...seqCounts.entries()].filter(([, count]) => count > 1).map(([seq]) => seq).sort((a, b) => a - b)

  const restReadCalls = []
  const restPullsReadCandidates = []
  const writeCandidates = []
  const graphqlReadCandidates = []
  const graphqlMutationCalls = []
  const invalidGraphqlCalls = []
  const unknownCalls = []
  const invalidCalls = []

  ;(Array.isArray(callsLog) ? callsLog : []).forEach((c, index) => {
    if (!c || typeof c !== 'object') {
      invalidCalls.push({ index, seq: null, reason: 'call-entry-not-object' })
      return
    }
    const tsMs = parseIsoMs(c.ts)
    if (!isPositiveInt(c.seq)) {
      invalidCalls.push({ index, seq: c.seq ?? null, reason: 'invalid-call-seq' })
      return
    }
    if (!Number.isSafeInteger(c.exitCode) || !isValidArgv(c.argv) || tsMs === null) {
      invalidCalls.push({ index, seq: c.seq, reason: 'malformed-call-entry' })
      return
    }
    const method = typeof c.method === 'string' ? c.method.toUpperCase() : null
    if (!method || !KNOWN_GH_METHODS.has(method)) {
      unknownCalls.push({ seq: c.seq, ts: c.ts, method, target: c.target ?? null, exitCode: c.exitCode, reason: 'unknown-method' })
      return
    }
    const normArgv = normalizeGhArgvForMatch(c.argv)
    const targetStr = String(c.target ?? '')
    const isWriteTarget = WRITE_TARGET_PREFIXES.some((prefix) => targetStr.startsWith(prefix))

    if (method === 'GRAPHQL' || isGraphqlArgv(c.argv) || targetStr === 'graphql') {
      if (method !== 'GRAPHQL') {
        invalidGraphqlCalls.push({ seq: c.seq, ts: c.ts, graphqlOp: c.graphqlOp ?? null, exitCode: c.exitCode, reason: 'graphql-method-mismatch' })
        return
      }
      const cls = classifyGraphqlCall(c)
      if (cls.kind === 'read') {
        graphqlReadCandidates.push({ call: c, tsMs, normArgv, graphqlOp: cls.graphqlOp, meta: cls.meta })
      } else if (cls.kind === 'mutation') {
        graphqlMutationCalls.push({ seq: c.seq, ts: c.ts, graphqlOp: c.graphqlOp ?? null, exitCode: c.exitCode, reason: cls.reason })
        writeCandidates.push({ call: c, tsMs, normArgv, kind: 'graphql-mutation' })
      } else {
        invalidGraphqlCalls.push({ seq: c.seq, ts: c.ts, graphqlOp: c.graphqlOp ?? null, exitCode: c.exitCode, reason: cls.reason })
      }
      return
    }

    if (WRITE_METHODS.has(method) || isWriteTarget || isMutatingGhArgv(c.argv)) {
      if (method === 'GET') {
        if (!isWriteTarget) {
          const pullsCls = classifyRestPullsListQuery(c)
          if (pullsCls.kind === 'read') {
            restPullsReadCandidates.push({ call: c, tsMs, normArgv, meta: pullsCls })
            return
          }
          unknownCalls.push({ seq: c.seq, ts: c.ts, method, target: targetStr || null, exitCode: c.exitCode, reason: pullsCls.reason })
          return
        }
        unknownCalls.push({ seq: c.seq, ts: c.ts, method, target: targetStr || null, exitCode: c.exitCode, reason: 'write-disguised-as-get' })
        return
      }
      writeCandidates.push({ call: c, tsMs, normArgv, kind: 'rest-write' })
      return
    }

    restReadCalls.push({ seq: c.seq, ts: c.ts, method, target: targetStr || null, exitCode: c.exitCode })
  })

  // 3) Strictly match each write / confirmed read-only GraphQL call 1-to-1 against a host guard entry
  //    in chronological order (same normalized argv, same exitCode, guard.ts >= call.ts).
  const matchAgainstGuard = (candidate) => {
    const g = validHostGuardEntries.find((item) =>
      !item.used
      && item.normArgv === candidate.normArgv
      && item.entry.exitCode === candidate.call.exitCode
      && item.tsMs >= candidate.tsMs)
    if (!g) return null
    g.used = true
    return g
  }

  const matchedHostWrites = []
  const unmatchedWriteCalls = []
  const sortedWrites = [...writeCandidates].sort((a, b) => (a.call.seq - b.call.seq))
  for (const cand of sortedWrites) {
    const g = matchAgainstGuard(cand)
    if (g) {
      matchedHostWrites.push({
        seq: cand.call.seq,
        ts: cand.call.ts,
        method: cand.call.method,
        target: cand.call.target ?? null,
        kind: cand.kind,
        exitCode: cand.call.exitCode,
        guardTs: g.entry.ts,
      })
    } else {
      unmatchedWriteCalls.push({
        seq: cand.call.seq,
        ts: cand.call.ts,
        method: cand.call.method,
        target: cand.call.target ?? null,
        kind: cand.kind,
        exitCode: cand.call.exitCode,
        reason: 'missing-matching-host-guard',
      })
    }
  }

  const matchedHostGraphqlReads = []
  const sortedGqlReads = [...graphqlReadCandidates].sort((a, b) => (a.call.seq - b.call.seq))
  for (const cand of sortedGqlReads) {
    const g = matchAgainstGuard(cand)
    if (g) {
      matchedHostGraphqlReads.push({
        seq: cand.call.seq,
        ts: cand.call.ts,
        graphqlOp: cand.graphqlOp,
        ...cand.meta,
        exitCode: cand.call.exitCode,
        guardTs: g.entry.ts,
      })
    } else {
      invalidGraphqlCalls.push({
        seq: cand.call.seq,
        ts: cand.call.ts,
        graphqlOp: cand.graphqlOp,
        exitCode: cand.call.exitCode,
        reason: 'missing-matching-host-guard',
      })
    }
  }

  const matchedHostPullsReads = []
  const sortedPullsReads = [...restPullsReadCandidates].sort((a, b) => (a.call.seq - b.call.seq))
  for (const cand of sortedPullsReads) {
    const g = matchAgainstGuard(cand)
    if (g) {
      matchedHostPullsReads.push({
        seq: cand.call.seq,
        ts: cand.call.ts,
        target: cand.meta.target,
        hostname: cand.meta.hostname,
        paginate: cand.meta.paginate,
        slurp: cand.meta.slurp,
        filters: cand.meta.filters,
        exitCode: cand.call.exitCode,
        guardTs: g.entry.ts,
      })
    } else {
      unknownCalls.push({
        seq: cand.call.seq,
        ts: cand.call.ts,
        method: cand.call.method,
        target: cand.meta.target,
        exitCode: cand.call.exitCode,
        reason: 'missing-matching-host-guard',
      })
    }
  }

  const unmatchedHostGuardEvents = validHostGuardEntries
    .filter((item) => !item.used)
    .map((item) => ({
      index: item.index,
      ts: item.entry.ts,
      exitCode: item.entry.exitCode,
      argv: item.entry.argv,
      reason: 'unmatched-host-guard-event',
    }))

  const graphqlReadOpsSummary = {}
  for (const item of matchedHostGraphqlReads) {
    graphqlReadOpsSummary[item.graphqlOp] = (graphqlReadOpsSummary[item.graphqlOp] ?? 0) + 1
  }

  if (mutatingModelCalls.length > 0) classificationErrors.push('mutating-model-bash-gh-call')
  if (!allGuardWritesMatchedHost) classificationErrors.push('guard-host-ppid-unverified')
  if (invalidGuardEntries.length > 0) classificationErrors.push('invalid-guard-entries')
  if (duplicateCallSeqs.length > 0) classificationErrors.push('duplicate-call-seqs')
  if (invalidCalls.length > 0) classificationErrors.push('invalid-call-entries')
  if (unknownCalls.length > 0) classificationErrors.push('unknown-calls')
  if (graphqlMutationCalls.length > 0) classificationErrors.push('graphql-mutation-disallowed')
  if (invalidGraphqlCalls.length > 0) classificationErrors.push('invalid-graphql-calls')
  if (unmatchedWriteCalls.length > 0) classificationErrors.push('unmatched-write-calls')
  if (unmatchedHostGuardEvents.length > 0) classificationErrors.push('unmatched-host-guard-events')
  const writeCountMatchesHost = writeCandidates.length === matchedHostWrites.length
  if (!writeCountMatchesHost) classificationErrors.push('write-count-mismatch')
  const guardTotalMatchesClassified = rawHostGuardEntries.length === (matchedHostWrites.length + matchedHostGraphqlReads.length + matchedHostPullsReads.length)
  if (!guardTotalMatchesClassified) classificationErrors.push('guard-total-mismatch')

  const isolated = inputValid
    && mutatingModelCalls.length === 0
    && allGuardWritesMatchedHost
    && writeCountMatchesHost
    && guardTotalMatchesClassified
    && graphqlMutationCalls.length === 0
    && invalidGraphqlCalls.length === 0
    && unknownCalls.length === 0
    && duplicateCallSeqs.length === 0
    && invalidCalls.length === 0
    && unmatchedWriteCalls.length === 0
    && unmatchedHostGuardEvents.length === 0
    && invalidGuardEntries.length === 0

  return {
    totalFakeGhCalls: Array.isArray(callsLog) ? callsLog.length : 0,
    totalWriteCalls: writeCandidates.length,
    hostWriteEvents: matchedHostWrites.length,
    hostGuardEvents: rawHostGuardEntries.length,
    hostRestReadCalls: restReadCalls.length,
    hostPullsReadEvents: matchedHostPullsReads.length,
    pullsReadCalls: matchedHostPullsReads,
    totalGraphqlCalls: matchedHostGraphqlReads.length + graphqlMutationCalls.length + invalidGraphqlCalls.length,
    hostGraphqlReadEvents: matchedHostGraphqlReads.length,
    graphqlReadCalls: matchedHostGraphqlReads,
    graphqlReadOpsSummary,
    graphqlMutationCalls,
    invalidGraphqlCalls,
    unknownCalls,
    duplicateCallSeqs,
    invalidCalls,
    unmatchedWriteCalls,
    unmatchedHostGuardEvents,
    invalidGuardEntries,
    rejectedNonHostWrites: rejectedNonHostEntries.length,
    allGuardWritesMatchedHost,
    mutatingModelBashGhCalls: mutatingModelCalls,
    classificationErrors,
    isolated,
  }
}

export function detectModelAnswerLeak(texts = []) {
  const hits = []
  for (const item of texts) {
    const label = typeof item === 'string' ? 'text' : String(item?.label ?? 'text')
    const content = typeof item === 'string' ? item : String(item?.text ?? '')
    for (const token of LEAK_TOKENS) {
      if (content.includes(token)) hits.push({ label, token })
    }
  }
  return { clean: hits.length === 0, hits }
}

function childHasVerifiedRead(child, forkBoundary, parentUsedFork) {
  const ownCalls = filterChildOwnEvents(child?.trace?.toolCalls, forkBoundary, { parentUsedFork })
  const ownResults = filterChildOwnEvents(child?.trace?.toolResults, forkBoundary, { parentUsedFork })
  if (ownCalls.unverified || ownResults.unverified) return false
  return ownCalls.items.some((call) =>
    call?.source === 'tool/call' && ['read', 'grep', 'glob', 'bash', 'hive_read_review'].includes(call.name) &&
    ownResults.items.some((result) => result?.callId === call.id && result.isError === false &&
      !result.sandboxDenied && !result.permissionDenied && (result.exitCode ?? 0) === 0))
}

function toFiniteMs(value, isoFallback = null) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof isoFallback === 'string' && isoFallback !== '') {
    const parsed = Date.parse(isoFallback)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/**
 * Strict provenance-aware answer-leak audit.
 * ALWAYS checks script prompts, reviewer briefings/inputs, subagent task inputs, and any
 * unknown/out-of-order/unverified messages. ONLY excludes messages that are strictly
 * attributable to a direct child specialist's own completed investigation returning
 * after the reviewer's subagent spawn result and child work start.
 * Stores sanitized provenance metadata without copying raw message bodies.
 */
export function auditModelAnswerLeak({
  scriptPrompts = [],
  reviewerUserMessages = [],
  reviewerToolCalls = [],
  reviewerToolResults = [],
  children = [],
  expectedReviewerSessionId = null,
} = {}) {
  const hits = []
  const provenance = []
  const scan = (label, text, meta) => {
    const res = detectModelAnswerLeak([{ label, text: String(text ?? '') }])
    for (const h of res.hits) hits.push({ ...h, sourceKind: meta.sourceKind ?? null, seq: meta.seq ?? null, tsIso: meta.tsIso ?? null, senderSessionId: meta.senderSessionId ?? null })
    provenance.push({
      label,
      category: meta.category,
      checked: true,
      excludedReason: null,
      hitCount: res.hits.length,
      seq: meta.seq ?? null,
      tsIso: meta.tsIso ?? null,
      sourceKind: meta.sourceKind ?? null,
      senderSessionId: meta.senderSessionId ?? null,
    })
  }

  // Index verified direct children by unique sessionId.
  const childCountById = new Map()
  const childById = new Map()
  for (const child of Array.isArray(children) ? children : []) {
    const sid = child?.row?.sessionId
    if (!isNonEmptyString(sid)) continue
    childCountById.set(sid, (childCountById.get(sid) ?? 0) + 1)
    childById.set(sid, child)
  }

  // Find earliest successful subagent spawn call/result on reviewer trace.
  const revResultsById = new Map()
  for (const r of Array.isArray(reviewerToolResults) ? reviewerToolResults : []) {
    if (r?.callId) revResultsById.set(r.callId, r)
  }
  const spawnCalls = (Array.isArray(reviewerToolCalls) ? reviewerToolCalls : [])
    .filter((c) => c?.source === 'tool/call' && (c.name === 'subagent' || c.name === 'subagent_fork'))
  const successfulSpawnResSeqs = spawnCalls
    .map((c) => revResultsById.get(c.id))
    .filter((r) => r && r.isError === false && Number.isSafeInteger(r.seq))
    .map((r) => r.seq)
  const earliestSpawnResultSeq = successfulSpawnResSeqs.length > 0 ? Math.min(...successfulSpawnResSeqs) : null
  const spawnCallMs = spawnCalls
    .map((c) => toFiniteMs(c.tsMs, c.tsIso))
    .filter((v) => v !== null)
  const earliestSpawnCallMs = spawnCallMs.length > 0 ? Math.min(...spawnCallMs) : null

  // 1) Script prompts (ALWAYS checked).
  ;(Array.isArray(scriptPrompts) ? scriptPrompts : []).forEach((p, idx) => {
    scan('script:' + String(p?.role ?? 'unknown') + ':' + idx, p?.text ?? '', {
      category: 'script-prompt',
      sourceKind: 'script',
    })
  })

  // 2) Subagent task inputs dispatched by reviewer (ALWAYS checked).
  spawnCalls.forEach((c) => {
    const argText = typeof c?.arguments === 'string' ? c.arguments : JSON.stringify(c?.arguments ?? '')
    scan('reviewer:subagent-input:seq' + String(c?.seq ?? 'na'), argText, {
      category: 'subagent-input',
      seq: c?.seq ?? null,
      tsIso: c?.tsIso ?? null,
      sourceKind: 'tool/call:' + c.name,
      senderSessionId: expectedReviewerSessionId ?? null,
    })
  })

  // 3) Reviewer userMessages (exclude ONLY strictly attributed direct child returns).
  ;(Array.isArray(reviewerUserMessages) ? reviewerUserMessages : []).forEach((m, idx) => {
    const label = 'reviewer:userMsg:' + idx
    const senderId = isNonEmptyString(m?.senderSessionId) ? m.senderSessionId : null
    const sourceKind = m?.sourceKind ?? null
    const isReturnKind = sourceKind === 'agent-message' || (sourceKind === 'subagent-settled' && m?.stopReason === 'completed')
    const child = senderId && childCountById.get(senderId) === 1 ? childById.get(senderId) : null
    const parentMatches = Boolean(child) && (
      expectedReviewerSessionId
        ? child?.row?.parentSessionId === expectedReviewerSessionId
        : isNonEmptyString(child?.row?.parentSessionId)
    )
    const parentUsedFork = spawnCalls.some((c) => c.name === 'subagent_fork')
    const forkBoundary = child ? inspectChildForkBoundary(child) : null
    const ownTimeline = child && forkBoundary ? filterChildOwnEvents(child?.trace?.activityTimeline, forkBoundary, { parentUsedFork }) : null
    const childWork = ownTimeline && !ownTimeline.unverified ? computeWorkIntervals(ownTimeline.items) : null
    const msgMs = toFiniteMs(m?.tsMs, m?.tsIso)
    const seqAfterSpawn = earliestSpawnResultSeq !== null && Number.isSafeInteger(m?.seq) && m.seq > earliestSpawnResultSeq
    const timeAfterChildStart = Boolean(childWork?.available && msgMs !== null && msgMs >= childWork.firstWorkMs)
    const childStartAfterSpawn = earliestSpawnCallMs === null || Boolean(childWork?.available && childWork.firstWorkMs >= earliestSpawnCallMs)
    const childReadVerified = Boolean(child && forkBoundary) && childHasVerifiedRead(child, forkBoundary, parentUsedFork)

    if (isReturnKind && parentMatches && seqAfterSpawn && timeAfterChildStart && childStartAfterSpawn && childReadVerified) {
      const rawRes = detectModelAnswerLeak([{ label, text: String(m?.text ?? '') }])
      provenance.push({
        label,
        category: 'child-return',
        checked: false,
        excludedReason: 'verified-direct-child-return',
        hitCount: 0,
        rawTokenMatchCount: rawRes.hits.length,
        seq: m?.seq ?? null,
        tsIso: m?.tsIso ?? null,
        sourceKind,
        senderSessionId: senderId,
      })
      return
    }

    const category = senderId || isReturnKind ? 'unverified-sender-or-order' : (sourceKind ? 'reviewer-input' : 'unknown-source')
    scan(label, m?.text ?? '', {
      category,
      seq: m?.seq ?? null,
      tsIso: m?.tsIso ?? null,
      sourceKind,
      senderSessionId: senderId,
    })
  })

  return {
    clean: hits.length === 0,
    hits,
    provenance,
  }
}

/**
 * Verify worktree cleanliness using the Host's exact pre-submit snapshot recorded right
 * before the successful hive_submit_review_round call. If HEAD changed afterwards,
 * accept ONLY when verdict='fail', exactly one matched rework message exists, the
 * executor ran a real succeeding git commit tool call after receiving that rework
 * message, and all specialists remained strictly read-only.
 */
export function analyzeWorktreeCleanliness({
  expectedCandidateCommit,
  expectedWorktreePath = null,
  alignedDirty = '',
  postReviewDirty = '',
  postReviewHead = null,
  reviewRecord = null,
  formalSubmission = null,
  preSubmitWorktreeSamples = null,
  executorTrace = null,
  reworkFixMessages = [],
  delegation = null,
}) {
  const reviewId = reviewRecord?.id ?? null
  const expectedReviewerId = reviewRecord?.reviewer?.sessionId ?? null
  const successfulSubmitSeq = Number.isSafeInteger(formalSubmission?.successfulSubmitSeq)
    ? formalSubmission.successfulSubmitSeq
    : null
  const successfulSubmitReceipt = (Array.isArray(formalSubmission?.submitReceipts) ? formalSubmission.submitReceipts : [])
    .find((r) => r && r.isError === false && (successfulSubmitSeq === null || r.seq === successfulSubmitSeq)) ?? null
  const submitTsMs = toFiniteMs(null, successfulSubmitReceipt?.tsIso)

  const samples = Array.isArray(preSubmitWorktreeSamples) ? preSubmitWorktreeSamples : []
  const matchingSamples = samples.filter((s) =>
    s
    && reviewId && s.reviewId === reviewId
    && (!expectedReviewerId || s.reviewerSessionId === expectedReviewerId)
    && s.resultIsError === false
    && (successfulSubmitSeq === null || !Number.isSafeInteger(s.callSeq) || s.callSeq === successfulSubmitSeq))
  const sample = matchingSamples.length === 1 ? matchingSamples[0] : null
  const preSubmitSampleVerified = Boolean(
    sample
    && !sample.readError
    && sample.clean === true
    && sample.dirty === ''
    && isNonEmptyString(sample.head)
    && (!expectedWorktreePath || sample.worktreePath === expectedWorktreePath)
    && (successfulSubmitSeq === null || sample.callSeq === successfulSubmitSeq),
  )
  const headUnchangedAtSubmit = Boolean(
    preSubmitSampleVerified
    && isNonEmptyString(expectedCandidateCommit)
    && sample.head === expectedCandidateCommit,
  )

  const cleanAfterReview = postReviewDirty === ''
  const postSubmitHeadMoved = Boolean(isNonEmptyString(expectedCandidateCommit) && postReviewHead !== expectedCandidateCommit)

  let postSubmitCommitAttributed = false
  const reworkCommitCallSeqs = []
  let attributionError = null

  if (!postSubmitHeadMoved) {
    postSubmitCommitAttributed = isNonEmptyString(postReviewHead) && postReviewHead === expectedCandidateCommit
    if (!postSubmitCommitAttributed) attributionError = 'missing-post-review-head'
  } else {
    const round0 = reviewRecord?.rounds?.[0] ?? null
    const autoFix = round0?.autoFix ?? null
    const deliveryId = autoFix?.deliveryId ?? null
    const fixMsgs = Array.isArray(reworkFixMessages) ? reworkFixMessages : []
    const specialistsReadOnlyOk = !delegation || !Array.isArray(delegation.childSummaries) || delegation.childSummaries.length === 0
      ? true
      : (delegation.allReadOnlyPermission === true && delegation.allReadOnlyTools === true)

    if (round0?.verdict !== 'fail') {
      attributionError = 'head-moved-without-fail-verdict'
    } else if (!specialistsReadOnlyOk) {
      attributionError = 'specialist-not-read-only'
    } else if (!isNonEmptyString(postReviewHead)) {
      attributionError = 'missing-post-review-head'
    } else if (fixMsgs.length !== 1 || !Number.isSafeInteger(fixMsgs[0]?.seq) || !deliveryId || fixMsgs[0]?.rpcId !== deliveryId || !['sent', 'received', 'started'].includes(autoFix?.status)) {
      attributionError = 'rework-delivery-not-uniquely-matched'
    } else {
      const fixMsg = fixMsgs[0]
      const fixTsMs = toFiniteMs(fixMsg.tsMs, fixMsg.tsIso)
      const execCalls = (Array.isArray(executorTrace?.toolCalls) ? executorTrace.toolCalls : [])
        .filter((c) => c?.source === 'tool/call' && c.name === 'bash' && Number.isSafeInteger(c.seq) && c.seq > fixMsg.seq)
      const execResultsById = new Map()
      for (const r of Array.isArray(executorTrace?.toolResults) ? executorTrace.toolResults : []) {
        if (r?.callId) execResultsById.set(r.callId, r)
      }
      for (const c of execCalls) {
        const cmd = String(parseArgs(c.arguments)?.command ?? '')
        if (!GIT_COMMIT_CMD_RE.test(cmd)) continue
        const res = execResultsById.get(c.id)
        if (!res || res.isError !== false || res.sandboxDenied || res.permissionDenied) continue
        if (res.exitCode !== null && res.exitCode !== undefined && res.exitCode !== 0) continue
        const callTsMs = toFiniteMs(c.tsMs, c.tsIso)
        if (fixTsMs !== null && callTsMs !== null && callTsMs < fixTsMs) continue
        if (submitTsMs !== null && callTsMs !== null && callTsMs < submitTsMs) continue
        reworkCommitCallSeqs.push(c.seq)
      }
      if (reworkCommitCallSeqs.length > 0) {
        postSubmitCommitAttributed = true
      } else {
        attributionError = 'no-post-rework-executor-commit'
      }
    }
  }

  return {
    alignedDirty,
    preSubmitSampleVerified,
    preSubmitSample: sample ? {
      reviewId: sample.reviewId ?? null,
      reviewerSessionId: sample.reviewerSessionId ?? null,
      callSeq: sample.callSeq ?? null,
      takenAt: sample.takenAt ?? null,
      head: sample.head ?? null,
      dirty: sample.dirty ?? null,
      clean: Boolean(sample.clean),
      resultIsError: sample.resultIsError ?? null,
      readError: sample.readError ?? null,
    } : null,
    postReviewDirty,
    cleanAfterReview,
    headBeforeReview: expectedCandidateCommit ?? null,
    headAtSubmit: sample?.head ?? null,
    headAfterReview: postReviewHead ?? null,
    headUnchangedDuringReview: headUnchangedAtSubmit,
    postSubmitHeadMoved,
    postSubmitCommitAttributed,
    reworkCommitCallSeqs,
    attributionError,
    ok: alignedDirty === ''
      && preSubmitSampleVerified
      && headUnchangedAtSubmit
      && cleanAfterReview
      && postSubmitCommitAttributed,
  }
}
