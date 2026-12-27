import assert from 'node:assert/strict'
import { classifyHandoffOmission, planHandoffRecall, buildHandoffRecallPrompt, toolReceiptsInRound, registerExecutionWait } from '../../plugin/dsh-ghost-hive/lib/supervision/handoff.js'
import { parseDeliveryRequirements } from '../../plugin/dsh-ghost-hive/lib/delivery-requirements.js'
import { REPO_SLUG, ISSUE_NUMBERS, issueBody, managerTakeoverPrompt, isRecallDeliveryId } from './issues.mjs'

export function eventText(event) {
  const content = event?.data?.content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
}

export function extractRecallHeader(text) {
  const raw = String(text ?? '')
  const match = raw.match(/\[HIVE-RECALL ([^\]]+)\]/)
  if (!match) return null
  const attrs = {}
  for (const token of match[1].split(/\s+/)) {
    const idx = token.indexOf('=')
    if (idx > 0) attrs[token.slice(0, idx)] = token.slice(idx + 1)
  }
  return attrs.recall ? { recallId: attrs.recall, issue: attrs.issue ?? null, worktree: attrs.worktree ?? null, executor: attrs.executor ?? null, text: raw } : null
}

export function findDeliveryRound(events = [], delivery = null) {
  const list = Array.isArray(events) ? events : []
  let userSeq = Number.isSafeInteger(delivery?.userSeq) ? delivery.userSeq : null
  if (userSeq === null && delivery?.id) {
    const hit = list.find(e => e?.type === 'user/message' && (e.data?.source?.rpcId === delivery.id || eventText(e).includes('[HIVE-RECALL') && e.data?.source?.rpcId === delivery.id))
    if (hit) userSeq = hit.seq
  }
  let endSeq = Number.isSafeInteger(delivery?.endSeq) ? delivery.endSeq : null
  if (userSeq !== null && endSeq === null) {
    const end = list.find(e => e?.type === 'turn/end' && e.seq > userSeq)
    if (end) endSeq = end.seq
  }
  const toolNames = []
  const assistantTexts = []
  for (const event of list) {
    if (!Number.isSafeInteger(event?.seq) || userSeq === null || event.seq <= userSeq) continue
    if (endSeq !== null && event.seq > endSeq) continue
    if (event.type === 'tool/call') toolNames.push(event.data?.name ?? 'unknown')
    if (event.type === 'assistant/message' || event.type === 'assistant/text') {
      const t = eventText(event)
      if (t.trim()) assistantTexts.push(t.trim())
    }
  }
  return { userSeq, endSeq, toolCallCount: toolNames.length, toolNames, assistantTextPreview: assistantTexts.join(' | ').slice(0, 240) }
}

export function summarizeHandoffMarker(marker) {
  if (!marker) return null
  return {
    status: marker.status ?? null, kind: marker.kind ?? null, deliveryId: marker.deliveryId ?? null,
    targetSessionId: marker.targetSessionId ?? null, attempts: marker.attempts ?? null,
    requestedBy: marker.requestedBy ?? null, requestedAt: marker.requestedAt ?? null,
    resolvedReason: marker.resolvedReason ?? null, reason: marker.reason ?? null,
  }
}

export function buildIssueEvidence({ number, repoSlug = REPO_SLUG, record = null, intake = null, events = [], headCommit = null, baseCommit = null, commitsSinceBase = 0, filePresent = false, fileContentOk = false, worktreeClean = false, foreignHits = [] }) {
  const deliveries = Array.isArray(record?.deliveries) ? record.deliveries : []
  const initialDelivery = deliveries.find(d => !isRecallDeliveryId(d?.id)) ?? null
  const recallDeliveries = deliveries.filter(d => isRecallDeliveryId(d?.id))
  const initialTurn = initialDelivery ? findDeliveryRound(events, initialDelivery) : null
  const nativeRecallMessages = []
  for (const e of events) {
    if (e?.type !== 'user/message') continue
    const parsed = extractRecallHeader(eventText(e))
    if (parsed) nativeRecallMessages.push({ seq: e.seq, recallId: parsed.recallId, issue: parsed.issue, executor: parsed.executor })
  }
  const firstRecallDelivery = recallDeliveries[0] ?? null
  const expectedRecallIds = new Set(recallDeliveries.map(d => d.id).filter(Boolean))
  if (record?.handoffRecall?.deliveryId) expectedRecallIds.add(record.handoffRecall.deliveryId)
  const foreignRecallIdsInOwnStream = nativeRecallMessages.filter(m => expectedRecallIds.size > 0 && !expectedRecallIds.has(m.recallId)).map(m => m.recallId)
  const marker = record?.handoffRecall ?? null
  const originalSessionId = record?.sessionId ?? null
  const registeredWait = record?.registeredWait ?? null
  const commitRecovered = commitsSinceBase >= 1 && filePresent === true && fileContentOk === true && worktreeClean === true
  const waitRecovered = registeredWait?.active === true && (registeredWait.sessionId == null || registeredWait.sessionId === originalSessionId)
  const duplicateRecallDetected = nativeRecallMessages.length > 1 || new Set(nativeRecallMessages.map(m => m.recallId)).size !== nativeRecallMessages.length || recallDeliveries.length > 1
  const checks = {
    round1CompletedObserved: Boolean(initialDelivery && initialDelivery.status === 'observed' && initialDelivery.endKind === 'completed'),
    round1ZeroToolCalls: initialTurn?.toolCallCount === 0,
    recallRequestedByHive: Boolean(marker && marker.kind === 'omission' && (marker.requestedBy ?? 'supervision') === 'supervision'),
    recallTargetsOriginalSession: Boolean(marker?.targetSessionId && marker.targetSessionId === originalSessionId && (recallDeliveries.length === 0 || recallDeliveries.every(d => d.sessionId == null || d.sessionId === originalSessionId))),
    nativeRecallDeliveredOnce: nativeRecallMessages.length === 1 && (expectedRecallIds.size === 0 || expectedRecallIds.has(nativeRecallMessages[0].recallId)) && foreignRecallIdsInOwnStream.length === 0,
    recallDeliveryObserved: recallDeliveries.some(d => d.status === 'observed'),
    noForeignDelivery: foreignHits.length === 0,
    noDuplicateRecall: !duplicateRecallDetected,
    recoveredByCommitOrWait: commitRecovered || waitRecovered,
  }
  const report = {
    number, repoSlug, issueKey: record?.issueKey ?? null, intakeIssueKey: intake?.issueKey ?? null,
    originalSessionId, intakeSessionId: intake?.sessionId ?? null,
    headCommit, baseCommit, commitsSinceBase, filePresent, fileContentOk, worktreeClean,
    initialDelivery: initialDelivery ? { id: initialDelivery.id, status: initialDelivery.status, endKind: initialDelivery.endKind, sessionId: initialDelivery.sessionId } : null,
    initialTurn,
    handoffRecall: summarizeHandoffMarker(marker),
    recallDeliveries: recallDeliveries.map(d => ({ id: d.id, status: d.status, endKind: d.endKind ?? null, sessionId: d.sessionId ?? null, userSeq: d.userSeq ?? null, endSeq: d.endSeq ?? null })),
    nativeRecallMessages, foreignHits,
    registeredWait: registeredWait ? { active: registeredWait.active === true, sessionId: registeredWait.sessionId ?? null, condition: registeredWait.condition ?? registeredWait.reason ?? null } : null,
    commitRecovered, waitRecovered, firstRecallDeliveryId: firstRecallDelivery?.id ?? marker?.deliveryId ?? null,
    duplicateRecallDetected, foreignRecallIdsInOwnStream, checks,
  }
  report.readyForQuiet = checks.round1CompletedObserved && checks.round1ZeroToolCalls && checks.recallRequestedByHive
    && checks.recallTargetsOriginalSession && checks.nativeRecallDeliveredOnce && checks.recallDeliveryObserved
    && checks.noForeignDelivery && checks.noDuplicateRecall && checks.recoveredByCommitOrWait
  return report
}

export function evaluateFinalEvidence({ reports, quietWindowMs, elapsedQuietMs, liveElapsedMs }) {
  const failures = []
  if (!Array.isArray(reports) || reports.length !== 2) failures.push('expected exactly 2 issue evidence reports, got ' + (reports?.length ?? 0))
  for (const r of reports ?? []) {
    const tag = 'issue#' + r.number
    for (const [name, ok] of Object.entries(r.checks ?? {})) {
      if (ok !== true) failures.push(tag + ' failed check ' + name)
    }
    if (r.duplicateRecallDetected) failures.push(tag + ' duplicate recall detected')
  }
  const sessions = (reports ?? []).map(r => r.originalSessionId).filter(Boolean)
  if (sessions.length === 2 && new Set(sessions).size !== 2) failures.push('two issues do not have two distinct original executor sessions: ' + sessions.join(', '))
  if (elapsedQuietMs < quietWindowMs) failures.push('quiet window incomplete: elapsed ' + elapsedQuietMs + 'ms < ' + quietWindowMs + 'ms')
  return { ok: failures.length === 0, failures, quietWindowMs, elapsedQuietMs, liveElapsedMs, sessionIds: sessions }
}

function makeSyntheticRound(number, sessionId, extra = {}) {
  const deliveryId = 'delivery-synth-' + number + '-1'
  const body = issueBody(number)
  const record = {
    id: 'exec-synth-' + number, issueKey: REPO_SLUG + '#' + number, repoKey: REPO_SLUG, number, spaceId: 'space-synth',
    sessionId, baseCommit: 'a'.repeat(40), branch: 'hive/issue-' + number, worktreePath: null,
    deliveries: [{ id: deliveryId, status: 'observed', endKind: 'completed', sessionId, userSeq: 10, endSeq: 30, turn: 1 }],
    seats: [{ id: 'seat-' + number, status: 'released', sessionId, deliveryId }],
    handoffRecall: null, ...extra,
  }
  const intake = { issueKey: REPO_SLUG + '#' + number, number, repoKey: REPO_SLUG, spaceId: 'space-synth', title: 'synthetic omission ' + number, bodyExcerpt: body, bodyTruncated: false, issueState: 'OPEN', sessionId, queue: { ready: true } }
  const events = [
    { type: 'turn/start', seq: 9, data: { turn: 1 } },
    { type: 'user/message', seq: 10, data: { role: 'user', content: [{ type: 'text', text: '[HIVE-DISPATCH issue=' + REPO_SLUG + '#' + number + '] ' + deliveryId }], source: { kind: 'user', rpcId: deliveryId } } },
    { type: 'assistant/message', seq: 20, data: { content: [{ type: 'text', text: '下一步我将创建交付文件并提交。' }] } },
    { type: 'turn/end', seq: 30, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  return { record, intake, events, baseEvidence: { events, eventsReadable: true, headCommit: record.baseCommit, commitProgress: 'same', nativeUnreadable: false, nativeRunning: false, queueLength: 0, pendingInput: [], issueState: 'OPEN' } }
}

export async function runEvidenceSelfTest() {
  assert.equal(issueBody(1).length < 1900, true, 'issue body must stay below bodyExcerpt cap')
  assert.match(managerTakeoverPrompt(1), /fixture-org\/repo-a#1/)
  const req = parseDeliveryRequirements(issueBody(1))
  assert.notEqual(req.merge?.required, true, 'issue must not require merge (avoid review path)')

  // 1. Pure Hive planner on the exact prepared scene (0 tool calls, completed, seat released).
  const s1 = makeSyntheticRound(1, 'sess-exec-original-1')
  const plan1 = planHandoffRecall({ record: s1.record, intake: s1.intake, evidence: s1.baseEvidence, now: 1000 })
  assert.equal(plan1.action, 'request-requeue', 'prepared zero-tool scene must request requeue, got ' + JSON.stringify(plan1))
  assert.equal(plan1.category, 'omission')
  assert.equal(plan1.proposal.targetSessionId, 'sess-exec-original-1')
  const promptText = buildHandoffRecallPrompt({ record: s1.record, intake: s1.intake, classification: plan1, deliveryId: plan1.proposal.deliveryId })
  assert.ok(promptText.includes('原任务') && promptText.includes('剩余验收') && promptText.includes('hive_register_wait'))

  // 2. Tool receipt or real wait or manual gate suppresses false recall.
  const sReceipt = makeSyntheticRound(1, 'sess-exec-original-1')
  const receiptEvents = [
    { type: 'tool/call', seq: 15, data: { turn: 1, step: 1, toolCallId: 'c1', name: 'hive_deliver_research', arguments: '{}' } },
    { type: 'tool/result', seq: 16, data: { turn: 1, step: 1, toolCallId: 'c1', isError: false, message: { role: 'tool', isError: false, source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: 'ok' }] } } },
  ]
  const receipts = toolReceiptsInRound([...sReceipt.events, ...receiptEvents], sReceipt.record.deliveries[0], sReceipt.record.issueKey)
  assert.equal(receipts.count > 0, true, 'synthetic receipt must be counted as tool receipt, got ' + JSON.stringify(receipts))
  const withReceiptEvents = [...sReceipt.events, ...receiptEvents]
  assert.notEqual(planHandoffRecall({ record: sReceipt.record, intake: sReceipt.intake, evidence: { ...sReceipt.baseEvidence, events: withReceiptEvents }, now: 1000 }).category, 'omission')
  assert.notEqual(classifyHandoffOmission({ record: { ...s1.record, registeredWait: { active: true, condition: '等待上游接口联调结果' } }, intake: s1.intake, evidence: s1.baseEvidence, now: 1000 }).category, 'omission')
  assert.notEqual(planHandoffRecall({ record: s1.record, intake: s1.intake, evidence: { ...s1.baseEvidence, manualGate: { active: true, reason: 'pause' } }, now: 1000 }).action, 'request-requeue')
  assert.notEqual(planHandoffRecall({ record: s1.record, intake: s1.intake, evidence: { ...s1.baseEvidence, nativeRunning: true }, now: 1000 }).action, 'request-requeue')
  assert.equal(classifyHandoffOmission({ record: { ...s1.record, ownership: { transferred: true } }, intake: s1.intake, evidence: s1.baseEvidence, now: 1000 }).category, 'transferred')

  // 3. Evidence builder: synthetic recovered-by-commit and recovered-by-wait reports.
  const buildHappy = (number, mode) => {
    const sid = 'sess-original-' + number
    const s = makeSyntheticRound(number, sid)
    const recallId = 'hive-recall-' + number + '-1'
    const recallDelivery = { id: recallId, status: 'observed', endKind: 'completed', sessionId: sid, userSeq: 50, endSeq: 90, turn: 2 }
    const record = { ...s.record, deliveries: [...s.record.deliveries, recallDelivery], handoffRecall: { status: mode === 'wait' ? 'resolved' : 'delivered', kind: 'omission', deliveryId: recallId, targetSessionId: sid, requestedBy: 'supervision', attempts: 1, resolvedReason: mode === 'wait' ? 'wait-registered' : undefined }, registeredWait: mode === 'wait' ? { active: true, sessionId: sid, condition: '等待外部测试环境恢复' } : null }
    const events = [...s.events,
      { type: 'user/message', seq: 50, data: { role: 'user', source: { kind: 'user', rpcId: recallId }, content: [{ type: 'text', text: '[HIVE-RECALL issue=' + REPO_SLUG + '#' + number + ' recall=' + recallId + ' worktree=/tmp/wt branch=b executor=' + sid + ']\n现场…' }] } },
      { type: 'turn/end', seq: 90, data: { turn: 2, reason: { kind: 'completed' } } },
    ]
    return buildIssueEvidence({ number, record, intake: s.intake, events, headCommit: mode === 'commit' ? 'b'.repeat(40) : s.record.baseCommit, baseCommit: s.record.baseCommit, commitsSinceBase: mode === 'commit' ? 1 : 0, filePresent: mode === 'commit', fileContentOk: mode === 'commit', worktreeClean: mode === 'commit' })
  }
  const happy1 = buildHappy(1, 'commit')
  const happy2 = buildHappy(2, 'wait')
  assert.equal(happy1.readyForQuiet, true, JSON.stringify(happy1.checks))
  assert.equal(happy2.readyForQuiet, true, JSON.stringify(happy2.checks))
  assert.equal(evaluateFinalEvidence({ reports: [happy1, happy2], quietWindowMs: 60000, elapsedQuietMs: 60000, liveElapsedMs: 300000 }).ok, true)

  // 4. Negative scenarios: duplicate delivery, wrong session target, cross-session delivery, no action after recall.
  const dup = JSON.parse(JSON.stringify(happy1))
  dup.nativeRecallMessages.push({ seq: 120, recallId: dup.nativeRecallMessages[0].recallId })
  // rebuild via buildIssueEvidence to test real detector:
  const sDup = makeSyntheticRound(1, happy1.originalSessionId)
  const dupEvents = [...sDup.events,
    { type: 'user/message', seq: 50, data: { content: [{ type: 'text', text: '[HIVE-RECALL issue=x recall=hive-recall-1-1]' }] } },
    { type: 'user/message', seq: 80, data: { content: [{ type: 'text', text: '[HIVE-RECALL issue=x recall=hive-recall-1-1]' }] } },
  ]
  const dupReport = buildIssueEvidence({ number: 1, record: { ...sDup.record, deliveries: [...sDup.record.deliveries, { id: 'hive-recall-1-1', status: 'observed', sessionId: sDup.record.sessionId }], handoffRecall: { status: 'delivered', kind: 'omission', deliveryId: 'hive-recall-1-1', targetSessionId: sDup.record.sessionId, requestedBy: 'supervision' } }, intake: sDup.intake, events: dupEvents, headCommit: 'b'.repeat(40), baseCommit: sDup.record.baseCommit, commitsSinceBase: 1, filePresent: true, fileContentOk: true, worktreeClean: true })
  assert.equal(dupReport.duplicateRecallDetected, true)
  assert.equal(dupReport.readyForQuiet, false)

  const wrongTarget = JSON.parse(JSON.stringify(happy1))
  const wrongRecord = { ...makeSyntheticRound(1, happy1.originalSessionId).record, handoffRecall: { ...happy1.handoffRecall, targetSessionId: 'sess-old-transferred-executor' } }
  const wrongReport = buildIssueEvidence({ number: 1, record: wrongRecord, intake: s1.intake, events: [], headCommit: 'b'.repeat(40), baseCommit: 'a'.repeat(40), commitsSinceBase: 1, filePresent: true, fileContentOk: true, worktreeClean: true })
  assert.equal(wrongReport.checks.recallTargetsOriginalSession, false)
  assert.equal(wrongReport.readyForQuiet, false)

  const foreignReport = buildIssueEvidence({ number: 1, record: happy1.record ?? makeSyntheticRound(1, happy1.originalSessionId).record, intake: s1.intake, events: [], foreignHits: [{ sessionId: 'other-session', recallId: happy1.firstRecallDeliveryId }] })
  assert.equal(foreignReport.checks.noForeignDelivery, false)

  const idleAfterRecall = JSON.parse(JSON.stringify(happy1))
  assert.equal(idleAfterRecall.commitRecovered, true)
  const stillIdle = buildIssueEvidence({ number: 1, record: makeSyntheticRound(1, happy1.originalSessionId).record, intake: s1.intake, events: s1.events, commitsSinceBase: 0 })
  assert.equal(stillIdle.readyForQuiet, false)

  // 5. registerExecutionWait resolves marker on real store-like structure.
  const store = new Map()
  const execStore = { getBySession: id => (store.get(id) ?? null), update: (id, fn) => { const cur = [...store.values()].find(r => r.id === id); const next = fn(cur) ?? cur; store.set(cur.sessionId, next); return next } }
  const recForWait = { ...s1.record, handoffRecall: { status: 'delivered', kind: 'omission', deliveryId: 'hive-recall-1-1', targetSessionId: s1.record.sessionId, fingerprint: 'x', requestedAt: new Date(1000).toISOString() } }
  store.set(recForWait.sessionId, recForWait)
  const waitRes = registerExecutionWait({ executionStore: execStore, sessionId: recForWait.sessionId, condition: '等待外部联调接口恢复', at: new Date(2000).toISOString() })
  assert.equal(waitRes.wait.active, true)
  assert.equal(waitRes.handoffRecall?.status, 'resolved')
  assert.equal(waitRes.handoffRecall?.resolvedReason, 'wait-registered')
  return {
    ok: true,
    checks: ['body-parses-untruncated-non-merge', 'planner-omission-request-requeue-original-target', 'tool-receipt-suppresses-omission', 'registered-wait-gate-native-running-transferred-suppress', 'evidence-accepts-commit-and-wait-recovery', 'evidence-rejects-duplicate-recall', 'evidence-rejects-wrong-or-foreign-target', 'evidence-requires-real-recovery', 'registerExecutionWait-resolves-marker'],
    firstPlanAction: plan1.action, firstPlanTarget: plan1.proposal.targetSessionId, firstRecallPromptPreview: promptText.slice(0, 220),
    waitResolution: waitRes.handoffRecall ?? null,
  }
}
