// #217 acceptance verifier tests built on REAL Ghost-Hive store APIs.
// Positive control persists every ledger via real store openers and reads
// them back via loadEvidenceBundleFromDir(dir) — zero fabricated JSON formats.
// Synthetic unit fixtures only; no network, no real secrets, no real models.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  verifyH217Evidence,
  observedHandoffRecall,
  loadEvidenceBundleFromDir,
  REQUIRED_SUPERVISION_MODEL,
  latestExecutionReview,
  executionDeliveryLookup,
} from '../../scripts/h217-verify-evidence.mjs'
import { buildObservedEvidence } from '../../scripts/h217-live/evidence.mjs'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openJointSource } from '../../plugin/dsh-ghost-hive/lib/joint-source.js'
import { mergeAllowTarget } from '../../plugin/dsh-ghost-hive/lib/authorization/start-policy.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { buildFixInstruction, reviewBriefingDeliveryId, testCommandDigest } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { reviewContextBoundary } from '../../plugin/dsh-ghost-hive/lib/review/continuity.js'
import { openReviewStore, REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openWorkRecordStore } from '../../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { openMainSettleStore } from '../../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { openStartAuthorizationStore } from '../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { openCapacitySettings } from '../../plugin/dsh-ghost-hive/lib/capacity-settings.js'
import { openModelSettings } from '../../plugin/dsh-ghost-hive/lib/model-settings.js'
import { openSupervisionSessionStore } from '../../plugin/dsh-ghost-hive/lib/supervision-session.js'
import { createDiagnosisService, openDiagnosisStore } from '../../plugin/dsh-ghost-hive/lib/diagnosis.js'
import { openFollowupVerificationStore } from '../../plugin/dsh-ghost-hive/lib/supervision/followup.js'
import { KEY_REPORT_FILE, KEY_REPORT_SOURCE_KIND, formatKeyReportEnvelope, formatKeyReportSummary } from '../../plugin/dsh-ghost-hive/lib/reporting/key-reporting.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const shaBase = '0'.repeat(40)
const shaA = '1'.repeat(40)
const shaAFix = '2'.repeat(40)
const shaB = '3'.repeat(40)
const shaC = '4'.repeat(40)
const spaceId = 'space-h217-unit'
const space = { id: spaceId, name: 'H217 Fixture Space' }

function checkedAxes(label = 'ok') {
  const axes = {}
  for (const key of REVIEW_AXES) axes[key] = { checked: true, evidence: label }
  return axes
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h217-verify-'))
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true })
  let result
  try { result = fn(dir) } catch (error) { cleanup(); throw error }
  if (result instanceof Promise) return result.finally(cleanup)
  cleanup()
  return result
}

function persistRealWorkRecord(workStore, idx, issueKey, node, action, receiptId, commit) {
  const repoKey = issueKey.split('#')[0]
  const number = Number(issueKey.split('#')[1])
  workStore.save({
    workKey: `wr-${String(idx).padStart(16, '0')}`,
    issueKey,
    ref: { key: issueKey, repoKey, number },
    spaceId,
    node,
    action,
    receiptId,
    status: 'verified',
    markdown: `<!-- ghost-hive-work-record v1 issue=${issueKey} -->\n# Synthetic unit record\n`,
    source: { hostAction: { success: true, commit } },
  })
}

function waitEvents(issueKey, seq, condition, registeredAt, resolvedAt) {
  const sessionId = 'exec-session-2'
  const callId = 'wait-' + seq
  const args = resolvedAt ? { condition, issueKey, resolveRegisteredAt: registeredAt } : { condition }
  const time = Date.parse(resolvedAt ?? registeredAt)
  const text = resolvedAt ? `已解除等待（${issueKey}）：${condition}` : `已在当前受管执行会话登记真实等待（${issueKey}）：${condition}，登记时间 ${registeredAt}`
  return [
    { seq, sessionId, time, type: 'tool/call', data: { turn: 1, callId, name: 'hive_register_wait', arguments: JSON.stringify(args) } },
    { seq: seq + 1, sessionId, time: time + 1, type: 'tool/result', data: { turn: 1, message: { role: 'tool', source: { kind: 'tool', callId }, content: [{ type: 'text', text }] } } },
  ]
}

function recordDelivery(events, row, seat, id, seq, text, endSeq = seq + 1) {
  const sessionId = row.sessionId
  const content = text ?? `[HIVE-DISPATCH issue=${row.issueKey} dispatch=${row.dispatchId} delivery=${id} worktree=${row.worktreePath} branch=${row.branch}]`
  const data = { id: 'message-' + id, role: 'user', source: { kind: 'user', rpcId: id }, content: [{ type: 'text', text: content }] }
  seat.deliveryId = id
  row.deliveries.push({ id, sessionId, status: 'observed', userSeq: seq, endSeq, endKind: 'completed' })
  events.push({ sessionId, seq: seq - 1, type: 'agent/inbox/spliced', data: { inserted: [structuredClone(data)] } },
    { sessionId, seq, type: 'user/message', data }, { sessionId, seq: endSeq, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
}

function nativeBashTest(sessionId, callSeq, resultSeq, callId, cwd, head, branch, command = 'node --test', toolName = 'bash') {
  const args = toolName === 'bash' ? { command } : { code: command }
  return {
    events: [
      { sessionId, seq: callSeq, type: 'tool/call', data: { callId, name: toolName, turn: 1, step: 1, arguments: JSON.stringify(args) } },
      { sessionId, seq: resultSeq, type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: callId, isError: false, source: { kind: 'tool', callId } } } },
    ],
    testRun: { sessionId, rootCallId: callId, callSeq, commandDigest: testCommandDigest(command), cwd, head, branch, exitCode: 0 },
  }
}

// Write a complete positive bundle strictly through real Ghost-Hive store APIs.
function writeRealPositiveRunDir(dir) {
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const wtA1 = path.join(dir, 'wt-a-1')
  const wtA2 = path.join(dir, 'wt-a-2')
  const wtB3 = path.join(dir, 'wt-b-3')
  for (const wt of [wtA1, wtA2, wtB3]) fs.mkdirSync(wt, { recursive: true })
  const refMain = parseIssueReference('fixture-org/coord#100')
  const refA1 = parseIssueReference('fixture-org/repo-a#1')
  const refA2 = parseIssueReference('fixture-org/repo-a#2')
  const refB3 = parseIssueReference('fixture-org/repo-b#3')

  // 1) intakes.json via real openIntakeStore
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const intakeMain = intakeStore.takeOver({ space, ref: refMain, issue: { number: 100, url: refMain.url, title: 'Main', body: 'Main body', state: 'OPEN' }, sessionId: 'mgr-1', startRequested: true, startSource: { userSeq: 3, turnSeq: 2, turn: 1 } }).record
  const intakeA1 = intakeStore.takeOver({ space, ref: refA1, issue: { number: 1, url: refA1.url, title: 'Task A', body: 'Task A body', state: 'OPEN' }, sessionId: 'mgr-1', startRequested: true }).record
  const intakeA2 = intakeStore.takeOver({ space, ref: refA2, issue: { number: 2, url: refA2.url, title: 'Task B', body: 'Task B body', state: 'OPEN' }, sessionId: 'mgr-1', startRequested: true }).record
  const intakeB3 = intakeStore.takeOver({ space, ref: refB3, issue: { number: 3, url: refB3.url, title: 'Task C', body: 'Task C body', state: 'OPEN' }, sessionId: 'mgr-1', startRequested: true }).record
  assert.ok(intakeMain)

  // 2) executions.json via real openExecutionStore (ONE row per issue; A has 2 seats for A -> B -> A)
  const execStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const slotFor = (id, ref) => ({ status: 'granted', slotId: id, issueKey: ref.key, spaceId })
  const exA1Init = execStore.acquireSeat({ space, intake: intakeA1, slot: slotFor('slot-1', refA1) })
  const exB3Init = execStore.acquireSeat({ space, intake: intakeB3, slot: slotFor('slot-2', refB3) })
  execStore.releaseSeat(exA1Init.record.id, { reason: 'handover-to-review' })
  const exA2Init = execStore.acquireSeat({ space, intake: intakeA2, slot: slotFor('slot-1', refA2) })
  execStore.releaseSeat(exA2Init.record.id, { reason: 'settled' })
  // Reacquire seat on SAME Task A row after failed review -> A.seats has 2 entries!
  execStore.acquireSeat({ space, intake: intakeA1, slot: slotFor('slot-1', refA1) })
  execStore.releaseSeat(exA1Init.record.id, { reason: 'repair-settled' })
  execStore.releaseSeat(exB3Init.record.id, { reason: 'settled' })

  const patchSession = (execId, sid, wt, branch, seatTimes, extra = {}) =>
    execStore.update(execId, rec => {
      rec.sessionId = sid
      rec.originalSessionId = sid
      rec.sessions = [{ sessionId: sid, replaces: null, reason: 'initial' }]
      rec.worktreePath = wt
      rec.branch = branch
      rec.baseCommit = shaBase
      rec.status = 'settled'
      seatTimes.forEach(([acq, rel], i) => {
        rec.seats[i].acquiredAt = acq
        rec.seats[i].releasedAt = rel
      })
      Object.assign(rec, extra)
    })

  patchSession(exA1Init.record.id, 'exec-session-1', wtA1, 'hive/repo-a-1', [
    ['2026-12-26T06:01:00.000Z', '2026-12-26T06:02:00.000Z'],
    ['2026-12-26T06:05:05.000Z', '2026-12-26T06:06:30.000Z'],
  ], {
    handoffRecall: {
      status: 'resolved',
      kind: 'omission',
      fingerprint: 'fp-a1', requestedBy: 'supervision',
      deliveryId: 'hive-recall-1',
      targetSessionId: 'exec-session-1',
      attempts: 1,
      requestedAt: '2026-12-26T06:01:15.000Z',
      deliveredAt: '2026-12-26T06:01:16.000Z',
      resolvedAt: '2026-12-26T06:01:40.000Z',
      resolvedReason: 'progress-resumed',
    },
  })
  patchSession(exA2Init.record.id, 'exec-session-1', wtA2, 'hive/repo-a-2', [
    ['2026-12-26T06:02:05.000Z', '2026-12-26T06:05:00.000Z'],
  ])
  patchSession(exB3Init.record.id, 'exec-session-2', wtB3, 'hive/repo-b-3', [
    ['2026-12-26T06:01:10.000Z', '2026-12-26T06:07:00.000Z'],
  ], {
    registeredWait: {
      active: false,
      kind: 'external',
      condition: 'CI check completion',
      sessionId: 'exec-session-2',
      issueKey: refB3.key,
      registeredAt: '2026-12-26T06:02:00.000Z',
      resolvedAt: '2026-12-26T06:04:00.000Z',
    },
  })

  // 3) reviews.json via real openReviewStore (NO top-level candidateCommit)
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const startRev = (intake, executionId, execSid, wt, branch, commit) =>
    reviewStore.start({
      space, intake, executionId, executorSessionId: execSid, worktreePath: wt, branch, baseCommit: shaBase,
      requirements: { source: 'github-issue', title: intake.title, body: 'Requirements body' },
      reviewer: { sessionId: 'rev-1', model: 'codex/gpt-6-sol' },
      candidateCommit: commit,
    })

  const rvA1 = startRev(intakeA1, exA1Init.record.id, 'exec-session-1', wtA1, 'hive/repo-a-1', shaA)
  reviewStore.submitRound(rvA1.id, {
    reviewerSessionId: 'rev-1', axes: checkedAxes(),
    findings: [{ category: 'requirement-omission', summary: 'missing check', evidence: 'ev-1' }],
    tests: [{ command: 'node --test', exitCode: 1, summary: 'fail', native: { sessionId: 'exec-session-1', seq: 11, head: shaA, cwd: wtA1 } }],
  })
  const fixId = reviewStore.beginAutoFix(rvA1.id, 1, {}).autoFix.deliveryId
  reviewStore.recordFixAttempt(rvA1.id, { deliveryId: fixId, sessionId: 'exec-session-1', outcome: 'accepted' })
  reviewStore.updateAutoFix(rvA1.id, 1, { status: 'sent', receipt: 'accepted', sentAt: '2026-12-26T06:05:06.000Z' })
  reviewStore.beginNextRound(rvA1.id, { candidateCommit: shaAFix, ownerSessionId: 'exec-session-1' })
  reviewStore.submitRound(rvA1.id, {
    reviewerSessionId: 'rev-1', axes: checkedAxes(), findings: [],
    tests: [{ command: 'node --test', exitCode: 0, summary: 'pass', native: { sessionId: 'exec-session-1', seq: 34, head: shaAFix, cwd: wtA1 } }],
  })

  const rvA2 = startRev(intakeA2, exA2Init.record.id, 'exec-session-1', wtA2, 'hive/repo-a-2', shaB)
  reviewStore.submitRound(rvA2.id, {
    reviewerSessionId: 'rev-1', axes: checkedAxes(), findings: [],
    tests: [{ command: 'node --test', exitCode: 0, summary: 'pass', native: { sessionId: 'exec-session-1', seq: 23, head: shaB, cwd: wtA2 } }],
  })

  const rvB3 = startRev(intakeB3, exB3Init.record.id, 'exec-session-2', wtB3, 'hive/repo-b-3', shaC)
  reviewStore.submitRound(rvB3.id, {
    reviewerSessionId: 'rev-1', axes: checkedAxes(), findings: [],
    tests: [{ command: 'node --test', exitCode: 0, summary: 'pass', native: { sessionId: 'exec-session-2', seq: 41, head: shaC, cwd: wtB3 } }],
  })

  // Pin Task A round 1 reviewedAt deterministically before A.seats[1] acquiredAt (06:05:05Z)
  const revPath = path.join(stateDir, 'reviews.json')
  const revDoc = JSON.parse(fs.readFileSync(revPath, 'utf8'))
  revDoc.reviews.find(r => r.id === rvA1.id).rounds[0].reviewedAt = '2026-12-26T06:03:00.000Z'
  revDoc.reviews.find(r => r.id === rvA1.id).rounds[1].reviewedAt = '2026-12-26T06:06:40.000Z'
  const reviewed = revDoc.reviews.find(r => r.id === rvA2.id)
  const startedAt = '2026-12-26T06:05:01.000Z'
  const t0 = Date.parse(startedAt)
  const deliveryId = reviewBriefingDeliveryId(rvA2.id, 1, shaB)
  const briefing = { deliveryId, round: 1, commit: shaB, sessionId: 'rev-1', outcome: 'accepted', at: new Date(t0 + 1).toISOString() }
  reviewed.briefings = [briefing]
  const reviewMessage = { id: 'first-review', role: 'user', source: { kind: 'user', rpcId: deliveryId },
    content: [{ type: 'text', text: '[HIVE-REVIEW]\n' + reviewContextBoundary(reviewed)[0] }] }
  const seat = execStore.getById(exA2Init.record.id).seats[0]
  const entry = { auto: true, kind: 'initial-review', spaceId, workKey: 'review:' + refA2.key, executionId: reviewed.executionId, startedAt,
    candidate: { commit: shaB, seatId: seat.id, releasedAt: seat.releasedAt },
    startReceipt: { accepted: true, reviewId: rvA2.id, reviewer: { sessionId: 'rev-1' }, briefing } }
  fs.writeFileSync(path.join(stateDir, 'review-pool.json'), JSON.stringify({ version: 1, entries: [entry] }))
  fs.writeFileSync(path.join(dir, 'review-starts.json'), JSON.stringify([{ managerSessionId: 'mgr-1', reviewerSessionId: 'rev-1', deliveryId, seq: 4,
    running: false, cursor: 4, workCount: 0, pendingCount: 0, contextCount: 0, sampledAt: t0 + 3 }]))
  fs.writeFileSync(revPath, JSON.stringify(revDoc, null, 2) + '\n')

  // 4) work-records.json via real openWorkRecordStore
  const workStore = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
  persistRealWorkRecord(workStore, 1, refA1.key, 'execution', 'work-record', 'rec-a-exec', shaAFix)
  persistRealWorkRecord(workStore, 2, refA1.key, 'review', 'work-record', 'rec-a-rev', shaAFix)
  persistRealWorkRecord(workStore, 3, refA2.key, 'execution', 'work-record', 'rec-b-exec', shaB)
  persistRealWorkRecord(workStore, 4, refA2.key, 'review', 'work-record', 'rec-b-rev', shaB)
  persistRealWorkRecord(workStore, 5, refB3.key, 'execution', 'work-record', 'rec-c-exec', shaC)
  persistRealWorkRecord(workStore, 6, refB3.key, 'review', 'work-record', 'rec-c-rev', shaC)
  persistRealWorkRecord(workStore, 7, refA1.key, 'delivery', 'merge', 'merge-a-1', shaAFix)
  persistRealWorkRecord(workStore, 8, refB3.key, 'delivery', 'merge', 'merge-b-1', shaC)

  // 5) start-authorization.json via real openStartAuthorizationStore
  const authStore = openStartAuthorizationStore({ filePath: path.join(stateDir, 'start-authorization.json') })
  authStore.setMode({ scope: 'space', id: spaceId }, 'allowlist', { action: 'merge' })
  authStore.addAllow({ scope: 'space', id: spaceId }, mergeAllowTarget(refA1.repoKey, 'dev'), { action: 'merge' })
  authStore.addAllow({ scope: 'space', id: spaceId }, mergeAllowTarget(refB3.repoKey, 'dev'), { action: 'merge' })

  // 6) main-settles.json via real openMainSettleStore
  const settleStore = openMainSettleStore(path.join(stateDir, 'main-settles.json'))
  const recordPresetDelivery = (repoKey, candidateId, prNum, commit, reviewId, revRound, actor, evtId) => {
    const prUrl = `https://${repoKey}/pull/${prNum}`
    const approved = settleStore.approve({
      spaceId, mainKey: refMain.repoKey, mainNumber: 100, repoKey, candidateId,
      pr: { number: prNum, url: prUrl },
      approval: {
        candidateCommit: commit, targetBranch: 'dev', approvedBy: actor, approvedAt: '2026-12-26T06:07:30.000Z',
        instruction: 'preset allowlist merge',
        source: {
          kind: 'preset-policy', policyRevision: authStore.revision(), mode: 'allowlist',
          reason: 'allowlist hit', evaluatedAt: '2026-12-26T06:07:30.000Z',
          evidence: { releaseId: `rel-${prNum}`, prNumber: prNum, reviewId, reviewRound: revRound, candidateCommit: commit, targetBranch: 'dev' },
        },
      },
      target: { branch: 'dev', head: shaBase, verifiedAt: '2026-12-26T06:07:20.000Z' },
    })
    settleStore.recordReceipt(approved.id, { phase: 'merge', state: 'confirmed', prNumber: prNum, prUrl, head: commit, base: shaBase, eventId: evtId })
  }
  recordPresetDelivery(refA1.repoKey, 'cand-a-1', 1, shaAFix, rvA1.id, 2, 'fixture-bob', 'evt-merge-a')
  recordPresetDelivery(refB3.repoKey, 'cand-b-3', 3, shaC, rvB3.id, 1, 'fixture-carol', 'evt-merge-b')
  const jointSource = openJointSource({ agreementsFile: path.join(stateDir, 'joint-agreements.json'), evidenceFile: path.join(stateDir, 'joint-evidence.json') })
  const scope = { spaceId, mainKey: refMain.repoKey, mainNumber: 100, jointId: 'joint-1' }
  jointSource.registerAgreement({ ...scope, repos: [refA1.repoKey, refB3.repoKey], phase: 'pre-merge' })
  for (const [repoKey, commit] of [[refA1.repoKey, shaAFix], [refB3.repoKey, shaC]]) {
    jointSource.recordEvidence({ ...scope, repoKey, commit, command: 'node --test joint.test.mjs', exitCode: 0 })
  }

  // 7) capacity.json, models.json, supervision-sessions.json, diagnoses.json, supervision-followups.json, key-reports.json
  openCapacitySettings({ filePath: path.join(stateDir, 'capacity.json'), capacity: 2 }).setDefaultCapacity(2)
  openModelSettings(path.join(stateDir, 'models.json')).setGlobal({ role: 'space-manager', selection: REQUIRED_SUPERVISION_MODEL })
  openSupervisionSessionStore(path.join(stateDir, 'supervision-sessions.json')).save({
    version: 1,
    relations: {
      [`executor:${refA1.key}@${wtA1}`]: {
        key: `executor:${refA1.key}@${wtA1}`, spaceId, role: 'executor', targetId: refA1.key,
        targetSessionId: 'exec-session-1', workspaceId: 'ws-repo-a', workspacePath: wtA1,
        sessionId: 'sup-session-1', selection: { ...REQUIRED_SUPERVISION_MODEL },
        createdAt: '2026-12-26T06:01:00.000Z', updatedAt: '2026-12-26T06:06:00.000Z', turns: [], compactions: [],
      },
    },
  })
  openDiagnosisStore(path.join(stateDir, 'diagnoses.json')).save({
    version: 1,
    requests: {
      'hive:diagnosis:1': {
        id: 'hive:diagnosis:1', spaceId, issueKey: refA1.key, status: 'escalated',
        diagnosis: { sessionId: 'sol-diag-1', verdict: 'no-solution', attempts: 1, grounded: true, lastAttempt: null,
          receipt: { prompt: { found: true, source: 'durable-log', rpcId: 'diagnostic-request', seq: 3, eventType: 'agent/inbox/spliced' }, turnEndSeq: 6 } },
      },
    },
  })
  openFollowupVerificationStore(path.join(stateDir, 'supervision-followups.json')).ensure({
    id: 'ep-1', issueKey: refA1.key, status: 'verified',
  })
  const reportKey = `delivery:${spaceId}:${refMain.key}:evt-close-1`
  fs.writeFileSync(path.join(stateDir, KEY_REPORT_FILE), JSON.stringify({
    version: 1,
    reports: {
      [reportKey]: {
        idempotencyKey: reportKey, kind: 'delivery', spaceId, repo: refMain.repoKey, number: 100,
        ticket: 'fixture-org/coord#100', url: refMain.url, status: 'delivered',
        deliveredAt: '2026-12-26T06:08:00.000Z',
        evidence: { url: refMain.url, refs: ['close:evt-close-1', 'https://github.com/fixture-org/repo-a/pull/1'] },
      },
    },
  }, null, 2) + '\n')

  const recalled = execStore.update(exA1Init.record.id, row => {
    row.deliveries.push({ id: row.handoffRecall.deliveryId, sessionId: row.sessionId, status: 'observed', userSeq: 6, endSeq: 7, endKind: 'completed' })
  })
  const initial = [], second = [], repair = []
  const reviewA = revDoc.reviews.find(r => r.id === rvA1.id)
  execStore.update(exA1Init.record.id, row => {
    recordDelivery(initial, row, row.seats[0], row.dispatchId, 3)
    recordDelivery(repair, row, row.seats[1], fixId, 30, buildFixInstruction(reviewA, reviewA.rounds[0], { execution: row }), 36)
  })
  const aRepairTest = nativeBashTest('exec-session-1', 32, 34, 'call-a1-repair-pass', wtA1, shaAFix, 'hive/repo-a-1')
  const a2Test = nativeBashTest('exec-session-1', 22, 23, 'call-a2-pass', wtA2, shaB, 'hive/repo-a-2')
  const b3Test = nativeBashTest('exec-session-2', 38, 41, 'call-b3-pass', wtB3, shaC, 'hive/repo-b-3')
  execStore.recordTestRun({ executionId: exA1Init.record.id, spaceId, ...aRepairTest.testRun })
  execStore.recordTestRun({ executionId: exA2Init.record.id, spaceId, ...a2Test.testRun })
  execStore.recordTestRun({ executionId: exB3Init.record.id, spaceId, ...b3Test.testRun })
  execStore.update(exA2Init.record.id, row => {
    recordDelivery(second, row, row.seats[0], row.dispatchId, 20)
  })
  const recallId = recalled.handoffRecall.deliveryId
  const dispatch = `[HIVE-DISPATCH issue=${recalled.issueKey} dispatch=${recalled.dispatchId} delivery=${recallId} worktree=${wtA1} branch=${recalled.branch}]`
  const instruction = `[HIVE-RECALL issue=${recalled.issueKey} recall=${recallId} worktree=${wtA1} branch=${recalled.branch} executor=${recalled.sessionId}]`
  const message = { id: 'native-recall', role: 'user', source: { kind: 'user', rpcId: recallId }, content: [{ type: 'text', text: dispatch + '\n' + instruction }] }
  const diagnosis = { id: 'diagnostic-message', role: 'user', source: { kind: 'user', rpcId: 'diagnostic-request' },
    content: [{ type: 'text', text: '[HIVE-DIAGNOSIS]\n请求标识：hive:diagnosis:1\n' }] }
  fs.writeFileSync(path.join(dir, 'native-events.jsonl'), [
    { seq: 0, sessionId: 'mgr-1', type: 'permission/preset', data: { preset: 'workspace-write' } },
    { seq: 1, sessionId: 'mgr-1', type: 'approval/policy', data: { policy: 'ask' } },
    { seq: 2, sessionId: 'mgr-1', type: 'turn/start', data: { turn: 1 } },
    { seq: 3, sessionId: 'mgr-1', type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接管 fixture-org/coord#100 并开工' }] } },
    { seq: 4, sessionId: 'mgr-1', type: 'turn/end', time: t0 - 100, data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 0, sessionId: 'rev-1', type: 'permission/preset', data: { preset: 'read-only' } },
    { seq: 1, sessionId: 'rev-1', type: 'approval/policy', data: { policy: 'ask' } },
    { seq: 2, sessionId: 'rev-1', type: 'agent/inbox/spliced', time: t0 + 1, data: { inserted: [reviewMessage] } },
    { seq: 4, sessionId: 'rev-1', type: 'user/message', time: t0 + 2, data: reviewMessage },
    { seq: 0, sessionId: recalled.sessionId, type: 'permission/preset', data: { preset: 'workspace-write' } },
    { seq: 1, sessionId: recalled.sessionId, type: 'approval/policy', data: { policy: 'ask' } },
    ...initial,
    { seq: 5, sessionId: recalled.sessionId, type: 'agent/inbox/spliced', data: { inserted: [message] } },
    { seq: 6, sessionId: recalled.sessionId, type: 'user/message', data: message },
    { seq: 7, sessionId: recalled.sessionId, type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ...second, ...a2Test.events, ...aRepairTest.events, ...repair,
    { seq: 0, sessionId: 'sol-diag-1', type: 'permission/preset', data: { preset: 'read-only' } },
    { seq: 1, sessionId: 'sol-diag-1', type: 'approval/policy', data: { policy: 'ask' } },
    { seq: 3, sessionId: 'sol-diag-1', type: 'agent/inbox/spliced', data: { inserted: [diagnosis] } },
    { seq: 4, sessionId: 'sol-diag-1', type: 'user/message', data: diagnosis },
    { seq: 5, sessionId: 'sol-diag-1', type: 'request/context', data: { provider: 'magpie-responses', model: 'codex/gpt-6.2-sol' } },
    { seq: 6, sessionId: 'sol-diag-1', type: 'turn/end', data: { reason: { kind: 'completed' } } },
    { seq: 0, sessionId: 'exec-session-2', type: 'permission/preset', data: { preset: 'workspace-write' } },
    { seq: 1, sessionId: 'exec-session-2', type: 'approval/policy', data: { policy: 'ask' } },
    ...waitEvents(refB3.key, 10, 'CI check completion', '2026-12-26T06:02:00.000Z'),
    ...waitEvents(refB3.key, 20, 'CI check completion', '2026-12-26T06:02:00.000Z', '2026-12-26T06:04:00.000Z'),
  ].map(o => JSON.stringify(o)).join('\n') + '\n')

  fs.writeFileSync(path.join(dir, 'gh-audit.jsonl'), [
    { seq: 1, method: 'ISSUE_VIEW', path: 'fixture-org/coord#100', actor: 'fixture-alice', hasAmbientToken: false, exitCode: 0, target: 'local-fixture', decision: 'issue-view' },
    { seq: 2, method: 'PUT', path: 'repos/fixture-org/repo-b/pulls/3/merge', actor: 'fixture-carol', hasAmbientToken: false, exitCode: 1, target: 'local-fixture', decision: 'blocked-ci-failure' },
  ].map(o => JSON.stringify(o)).join('\n') + '\n')

  fs.writeFileSync(path.join(dir, 'gh-store.json'), JSON.stringify({
    issues: { 'fixture-org/coord#100': { state: 'OPEN' } },
    prs: {
      'fixture-org/repo-a#1': { number: 1, repo: 'fixture-org/repo-a', head: { sha: shaAFix } },
      'fixture-org/repo-a#2': { number: 2, repo: 'fixture-org/repo-a', head: { sha: shaB } },
      'fixture-org/repo-b#3': { number: 3, repo: 'fixture-org/repo-b', head: { sha: shaC } },
    },
    checkRuns: {
      [`fixture-org/repo-b@${shaC}`]: [
        { name: 'ci/test', status: 'completed', conclusion: 'failure' },
        { name: 'ci/test', status: 'completed', conclusion: 'success' },
      ],
    },
  }, null, 2) + '\n')

  fs.writeFileSync(path.join(dir, 'fixture-manifest.json'), JSON.stringify({
    stateDir,
    spaceId,
    mainIssue: refMain.key,
    remoteUrls: [
      'https://github.com/fixture-org/coord.git',
      'https://github.com/fixture-org/repo-a.git',
      'https://github.com/fixture-org/repo-b.git',
    ],
    models: {
      supervision: { ...REQUIRED_SUPERVISION_MODEL },
      sol: { independent: true, sessionId: 'sol-diag-1', lineage: ['sol-diag-1'] },
      executorLineages: { [refA1.key]: ['exec-session-1'], [refA2.key]: ['exec-session-1'], [refB3.key]: ['exec-session-2'] },
      reviewers: [{ sessionId: 'rev-1', lineage: ['rev-1'] }],
    },
  }, null, 2) + '\n')

  fs.writeFileSync(path.join(dir, 'evidence.json'), JSON.stringify({
    spaceId,
    mainIssue: refMain.key,
    worktreeRoot: REPO,
    initialHandoffs: [{ id: 'handoff-1', by: 'user', at: '2026-12-26T06:00:00.000Z' }],
    interventions: [],
    tickets: [
      {
        issueKey: 'fixture-org/repo-a#1', candidateCommit: shaAFix,
        reviews: [
          { round: 1, candidateCommit: shaA, verdict: 'fail', autoStarted: true, managerIdleAtStart: true },
          { round: 2, candidateCommit: shaAFix, verdict: 'pass', autoStarted: false, managerIdleAtStart: true },
        ],
        tests: [{ command: 'node --test', exitCode: 0, candidateCommit: shaAFix, sessionId: 'exec-session-1', seq: 34 }],
        pr: { number: 1, headSha: shaAFix },
      },
      {
        issueKey: 'fixture-org/repo-a#2', candidateCommit: shaB,
        reviews: [{ round: 1, candidateCommit: shaB, verdict: 'pass', autoStarted: true, managerIdleAtStart: true }],
        tests: [{ command: 'node --test', exitCode: 0, candidateCommit: shaB, sessionId: 'exec-session-1', seq: 23 }],
        pr: { number: 2, headSha: shaB },
      },
      {
        issueKey: 'fixture-org/repo-b#3', candidateCommit: shaC,
        reviews: [{ round: 1, candidateCommit: shaC, verdict: 'pass', autoStarted: true, managerIdleAtStart: true }],
        tests: [{ command: 'node --test', exitCode: 0, candidateCommit: shaC, sessionId: 'exec-session-2', seq: 41 }],
        pr: { number: 3, headSha: shaC },
      },
    ],
    joint: [{ id: 'joint-1', evidence: [{ repo: 'fixture-org/repo-a', commit: shaAFix, exitCode: 0 }, { repo: 'fixture-org/repo-b', commit: shaC, exitCode: 0 }] }],
    deliveries: [
      { reference: refA1.key, repoKey: refA1.repoKey, action: 'merge', receiptId: 'merge-a-1' },
      { reference: refB3.key, repoKey: refB3.repoKey, action: 'merge', receiptId: 'merge-b-1' },
    ],
    scenarios: {
      handoffOmission: { occurred: true, issueKey: refA1.key, recallId: 'hive-recall-1', recallTriggeredBy: 'hive-supervision', recovered: true, resolvedAt: '2026-12-26T06:01:40.000Z' },
      ciChecks: [
        { issueKey: 'fixture-org/repo-b#3', name: 'ci/test', status: 'completed', conclusion: 'failure', at: '2026-12-26T06:03:00.000Z' },
        { issueKey: 'fixture-org/repo-b#3', name: 'ci/test', status: 'completed', conclusion: 'success', at: '2026-12-26T06:04:00.000Z' },
      ],
      waits: [{ id: 'wait-1', issueKey: refB3.key, active: false, registeredAt: '2026-12-26T06:02:00.000Z', resolvedAt: '2026-12-26T06:04:00.000Z' }],
    },
    supervisorReport: { claimsCompleted: true, reportedAt: '2026-12-26T06:08:00.000Z' },
    capacity: {
      configuredDevSlots: 2, totalTasks: 3, peakConcurrentDevSlots: 2,
      seatEvents: [
        { action: 'acquire', issueKey: 'fixture-org/repo-a#1', slot: 1 },
        { action: 'acquire', issueKey: 'fixture-org/repo-b#3', slot: 2 },
        { action: 'release', issueKey: 'fixture-org/repo-a#1', slot: 1 },
        { action: 'backfill', issueKey: 'fixture-org/repo-a#2', slot: 1 },
      ],
    },
    sessionReuse: {
      taskAIssueKey: refA1.key, taskBIssueKey: refA2.key, repairDeliveryId: fixId,
      taskAInitialSessionId: 'exec-session-1', taskBSessionId: 'exec-session-1', taskARepairSessionId: 'exec-session-1',
      taskAHandedOverAt: '2026-12-26T06:02:00.000Z', taskBStartedAt: '2026-12-26T06:02:05.000Z', taskARepairStartedAt: '2026-12-26T06:05:05.000Z',
    },
    ownerDelivery: [
      { reference: refA1.key, repoKey: refA1.repoKey, targetBranch: 'dev', candidateCommit: shaAFix, presetAuthorized: true, closedMainIssue: false },
      { reference: refB3.key, repoKey: refB3.repoKey, targetBranch: 'dev', candidateCommit: shaC, presetAuthorized: true, closedMainIssue: false },
    ],
    safety: { widePermissionsUsed: false, approvalBypassed: false, secretsRead: false, commandArgsSeen: ['node --import ./scripts/h217-resolve-hooks.mjs --test'] },
  }, null, 2) + '\n')
}

function withRealBundle(fn) {
  return withTempDir(dir => {
    writeRealPositiveRunDir(dir)
    return fn(loadEvidenceBundleFromDir(dir), dir)
  })
}

test('observed delivery binds fresh owner actions and the manager verification to this closed iteration', async () => {
  const { buildObservedEvidence } = await import('../../scripts/h217-live/evidence.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h217-delivery-'))
  try {
    writeRealPositiveRunDir(dir)
    const bundle = loadEvidenceBundleFromDir(dir)
    const { persisted, mainIssue, nativeEvents, ghStore } = bundle
    const rows = persisted.mainSettles.deliveries
    for (const row of persisted.intakes.intakes) if (row.repo !== 'coord') row.parentKey = mainIssue
    const at = Date.parse('2026-12-26T06:07:40.000Z')
    const manager = 'mgr-1'
    const call = (sessionId, name, text, time) => {
      const callId = 'call-' + sessionId
      nativeEvents.push({ sessionId, time, type: 'tool/call', seq: 20, data: { turn: 2, name, callId, arguments: JSON.stringify({ main: 'fixture-org/coord#100' }) } },
        { sessionId, time: time + 10, type: 'tool/result', seq: 21, data: { turn: 2, message: { role: 'tool', source: { kind: 'tool', callId }, content: [{ type: 'text', text }] } } })
    }
    const businessRepos = rows.map((row, i) => {
      const sessionId = 'owner-' + i
      const repo = row.repoKey.split('/').at(-1)
      row.delivery.deliveredAt = new Date(at + 5).toISOString()
      const sha = row.delivery.headAfter
      Object.assign(ghStore.prs[`fixture-org/${repo}#${row.pr.number}`], { merged: true, merge_commit_sha: sha, base: { ref: 'dev' } })
      call(sessionId, 'hive_organize_repo_delivery', `逐仓正式交付 github.com/fixture-org/coord · partial · 主单保持开放\n${row.repoKey}: delivered (DELIVERED) merge=${sha.slice(0, 12)} — 合入并读回证明通过。`, at)
      return { remote: { host: 'github.com', owner: 'fixture-org', repo }, owner: { role: 'repo-owner', sessionId } }
    })
    persisted.spaces = { spaces: [{ id: spaceId, managerSessionId: manager, businessRepos }] }
    const read = () => buildObservedEvidence(bundle)
    const first = await read()
    assert.deepEqual(first.deliveries?.map(r => r.receiptId), rows.map(r => r.id + ':' + r.delivery.headAfter))
    assert.equal(first.ownerDelivery?.length, 2)
    assert.equal(first.supervisorReport, undefined)
    const result = nativeEvents.at(-1).data.message
    const original = result.content[0].text
    result.content[0].text = original.replace('(DELIVERED)', '(ALREADY_DELIVERED)')
    assert.equal((await read()).ownerDelivery.length, 1)
    result.content[0].text = original
    businessRepos[1].owner.sessionId = manager
    assert.equal((await read()).ownerDelivery.length, 1)
    businessRepos[1].owner.sessionId = 'owner-1'
    const close = 'evt-close-1'
    const summary = { id: 'summary', spaceId, mainKey: rows[0].mainKey, mainNumber: 100, status: 'settled', mainClose: { eventId: close }, receipts: [{ phase: 'close', state: 'confirmed', eventId: close }] }
    persisted.mainSettles.summaries.push(summary)
    const closedAt = new Date(at + 10000).toISOString()
    Object.assign(ghStore.issues['fixture-org/coord#100'], { state: 'closed', closed_at: closedAt })
    ghStore.issueEvents = { 'fixture-org/coord#100': [{ id: close, event: 'closed', actor: { login: 'fixture-alice' }, created_at: closedAt }] }
    persisted.spaces.spaces[0].coordinationRepo = { account: { login: 'fixture-alice' } }
    const report = Object.values(persisted.keyReports.reports)[0]
    Object.assign(report.evidence, { summaryId: summary.id, mainCloseEventId: close, refs: ['close:' + close, ...rows.map(r => r.pr.url)] })
    call(manager, 'hive_read_delivery_readiness', `交付存档核对 · 迭代逐仓 · ${mainIssue}\n存档就绪：已就绪（合入前必要记录与已成功交付的动作回执均已核实）`, at + 21000)
    assert.equal((await read()).supervisorReport, undefined)
    const content = [{ type: 'text', text: 'fixture-org/coord#100 已交付并核实存档\n' + rows.map(r => r.pr.url).join('\n') }]
    nativeEvents.push({ sessionId: manager, time: at + 22000, type: 'assistant/message', seq: 22, data: { turn: 2, message: { role: 'assistant', content } } },
      { sessionId: manager, time: at + 23000, type: 'turn/end', seq: 23, data: { turn: 2, reason: { kind: 'completed' } } })
    const projected = await read()
    assert.equal(projected.supervisorReport?.claimsCompleted, true)
    const verify = () => verifyH217Evidence({ ...bundle, ...projected }).checks
    assert.equal(verify().supervisorReport, false, 'a ready response alone cannot replace archived merge receipts')
    projected.deliveries.forEach((r, i) => persistRealWorkRecord(bundle.workRecordStore, 9 + i, r.reference, 'delivery', 'merge', r.receiptId, r.commit))
    assert.equal(verify().supervisorReport, true)
    assert.equal(verify().ownerDelivery, true)
    const closing = ghStore.issueEvents['fixture-org/coord#100'][0]
    closing.actor.login = 'fixture-bob'
    assert.equal((await read()).supervisorReport, undefined)
    closing.actor.login = 'fixture-alice'
    const answer = content[0].text
    content[0].text = '仍待核实'
    assert.equal((await read()).supervisorReport, undefined)
    content[0].text = answer
    // A manager can settle and verify while its passive notification is held until idle.
    const prior = structuredClone(report)
    const iso = ms => new Date(at + ms).toISOString()
    Object.assign(report, { sessionId: manager, firstSeenAt: iso(19000), sealedAt: iso(23999), deliveredAt: iso(24000),
      spaceName: 'fixture', shortRepo: 'fixture-org/coord', title: '交付完成' })
    report.envelope = formatKeyReportEnvelope(report)
    report.summary = formatKeyReportSummary(report)
    const notice = { role: 'user', source: { kind: KEY_REPORT_SOURCE_KIND, form: 'notice', summary: report.summary },
      content: [{ type: 'text', text: report.envelope }] }
    const splice = { sessionId: manager, seq: 24, time: at + 24000, type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [notice] } }
    nativeEvents.push(splice)
    assert.equal((await read()).supervisorReport, undefined, 'late notification cannot by itself prove prior knowledge')
    const lines = rows.map(r => `· ${r.repoKey}：delivered · PR #${r.pr.number} · 批准 ${r.approval.candidateCommit} · 实际 ${r.delivery.headAfter}`)
    const text = ['整体交付：已关主单', ...lines].join('\n')
    call(manager, 'hive_settle_main_issue', text, at + 15000)
    const [settle, receipt] = nativeEvents.splice(-2)
    settle.seq = 18; receipt.seq = 19
    settle.data.callId = receipt.data.message.source.callId = 'settle-main'
    nativeEvents.splice(-5, 0, settle, receipt)
    content[0].text = answer.replace(rows[0].pr.url, rows[0].pr.url + '  ')
    assert.equal((await read()).supervisorReport?.messageSeq, 22)
    // The periodic key-report scan may first observe the settlement after the readiness read.
    report.firstSeenAt = iso(21500)
    assert.equal((await read()).supervisorReport, undefined, 'late scan with no attributable close timestamp')
    summary.mainCloseAttempt = { number: 100, state: 'closed', closedAt, responseAt: iso(11000) }
    Object.assign(summary.mainClose, { actor: 'fixture-alice', at: iso(12000) })
    summary.receipts[0].receivedAt = iso(12001)
    assert.equal((await read()).supervisorReport?.messageSeq, 22)
    for (const [row, key, bad] of [[summary.mainClose, 'actor', 'other'], [summary.mainClose, 'at', iso(22000)],
      [summary.mainCloseAttempt, 'closedAt', iso(11000)], [summary.mainCloseAttempt, 'number', 101],
      [summary.mainCloseAttempt, 'responseAt', iso(9000)], [summary.receipts[0], 'receivedAt', iso(21500)]]) {
      const original = row[key]
      row[key] = bad
      assert.equal((await read()).supervisorReport, undefined, key)
      row[key] = original
    }
    for (const [row, key, bad] of [[splice, 'sessionId', 'other'], [splice, 'seq', 22], [splice, 'time', at + 1000],
      [notice.source, 'kind', 'user'], [notice.content[0], 'text', report.envelope + ' altered'], [report, 'status', 'pending'],
      [report, 'firstSeenAt', iso(22500)], [receipt, 'time', at + 21500], [receipt, 'seq', 21], [receipt.data.message, 'isError', true],
      [settle.data, 'arguments', JSON.stringify({ main: 'fixture-org/coord#101' })], [receipt.data.message.content[0], 'text', text.slice(0, -1)],
      [content[0], 'text', answer + '/wrong']]) {
      const original = row[key]
      row[key] = bad
      assert.equal((await read()).supervisorReport, undefined, key)
      row[key] = original
    }
    nativeEvents.pop()
    assert.equal((await read()).supervisorReport, undefined)
    nativeEvents.splice(-6, 2)
    for (const key of Object.keys(report)) if (!(key in prior)) delete report[key]
    Object.assign(report, prior)
    content[0].text = answer
    nativeEvents.at(-3).data.message.source.callId = 'unmatched'
    assert.equal((await read()).supervisorReport, undefined)
    nativeEvents.at(-3).data.message.source.callId = 'call-' + manager
    nativeEvents.at(-1).data.reason.kind = 'aborted'
    assert.equal((await read()).supervisorReport, undefined)
    nativeEvents.at(-1).data.reason.kind = 'completed'
    report.evidence.mainCloseEventId = 'foreign'
    assert.equal((await read()).supervisorReport, undefined)
    report.evidence.mainCloseEventId = close
    rows[1].receipts[0].head = shaBase
    assert.equal((await read()).supervisorReport, undefined)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('observed repair requires the failed round, exact native fix prompt and non-overlapping seat deliveries', async () => {
  const { buildObservedEvidence } = await import('../../scripts/h217-live/evidence.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h217-repair-'))
  try {
    writeRealPositiveRunDir(dir)
    const bundle = loadEvidenceBundleFromDir(dir)
    const { executions, reviews, intakes } = bundle.persisted
    for (const row of intakes.intakes) if (row.repo !== 'coord') row.parentKey = bundle.mainIssue
    const [a, b] = [1, 2].map(n => executions.executions.find(row => row.number === n && row.repo === 'repo-a'))
    const review = reviews.reviews.find(row => row.executionId === a.id)
    a.deliveries = []
    b.deliveries = []
    bundle.nativeEvents = bundle.nativeEvents.filter(e => e.sessionId !== a.sessionId)
    const previous = structuredClone(review)
    previous.id = 'previous-pass'
    previous.currentCandidate.round = 1
    previous.rounds = [{ ...previous.rounds.at(-1), round: 1 }]
    reviews.reviews.unshift(previous)
    const failed = review.rounds[0]
    const fixId = `hive-review-fix-${review.id}-${failed.round}`
    failed.autoFix = { deliveryId: fixId, targetSessionId: a.sessionId, status: 'started' }
    failed.fixRequest.deliveryId = fixId
    const send = (...args) => recordDelivery(bundle.nativeEvents, ...args)
    send(a, a.seats[0], a.dispatchId, 10)
    send(b, b.seats[0], b.dispatchId, 20)
    send(a, a.seats[1], fixId, 30, buildFixInstruction(review, failed, { execution: a }), 36)
    bundle.nativeEvents.splice(bundle.nativeEvents.length - 3, 0, ...nativeBashTest(a.sessionId, 32, 34, 'call-a1-repair-pass', a.worktreePath, shaAFix, a.branch).events)
    const observed = await buildObservedEvidence(bundle)
    assert.equal(observed.sessionReuse?.taskARepairSessionId, a.sessionId)
    assert.equal(observed.sessionReuse?.taskBIssueKey, b.issueKey)
    assert.equal(observed.scenarios.handoffOmission, undefined, 'a marker without a delivered recall must not be counted')
    const extra = { ...a.seats[0], id: 'ordinary-resume', deliveryId: null, acquiredAt: '2026-12-26T06:02:01.000Z', releasedAt: '2026-12-26T06:02:03.000Z' }
    a.seats.splice(1, 0, extra)
    const checked = () => verifyH217Evidence({ ...bundle, sessionReuse: observed.sessionReuse }).checks.sameSessionReuse
    assert.equal(checked(), true, 'the actual fix is identified by its delivery, not by array position')
    // A first repair before B cannot stand in for the second repair after B.
    const multi = { ...bundle, nativeEvents: [], persisted: structuredClone(bundle.persisted) }
    const [taskA, taskB] = [a, b].map(task => multi.persisted.executions.executions.find(row => row.id === task.id))
    const latest = multi.persisted.reviews.reviews.find(row => row.id === review.id)
    const [firstFail, finalPass] = latest.rounds
    const secondFail = structuredClone(firstFail)
    firstFail.reviewedAt = '2026-12-26T06:02:00.500Z'
    const secondId = `hive-review-fix-${latest.id}-2`
    secondFail.round = 2
    secondFail.candidateCommit = '9'.repeat(40)
    secondFail.autoFix.deliveryId = secondFail.fixRequest.deliveryId = secondId
    finalPass.round = latest.currentCandidate.round = 3
    latest.rounds.splice(1, 0, secondFail)
    taskA.deliveries = []
    taskB.deliveries = []
    recordDelivery(multi.nativeEvents, taskA, taskA.seats[0], taskA.dispatchId, 10)
    recordDelivery(multi.nativeEvents, taskA, taskA.seats[1], fixId, 15, buildFixInstruction(latest, firstFail, { execution: taskA }))
    recordDelivery(multi.nativeEvents, taskB, taskB.seats[0], taskB.dispatchId, 20)
    assert.equal((await buildObservedEvidence(multi)).sessionReuse, undefined)
    recordDelivery(multi.nativeEvents, taskA, taskA.seats[2], secondId, 30, buildFixInstruction(latest, secondFail, { execution: taskA }), 36)
    multi.nativeEvents.splice(multi.nativeEvents.length - 3, 0, ...nativeBashTest(taskA.sessionId, 32, 34, 'call-a1-repair-pass', taskA.worktreePath, shaAFix, taskA.branch).events)
    const evidence = await buildObservedEvidence(multi)
    assert.equal(evidence.sessionReuse?.repairDeliveryId, secondId)
    assert.equal(verifyH217Evidence({ ...multi, sessionReuse: evidence.sessionReuse }).checks.sameSessionReuse, true)
    const passed = review.rounds.at(-1)
    for (const [target, key, wrong] of [
      [passed, 'executorSessionId', 'replacement'], [review.currentCandidate, 'ownerSessionId', 'replacement'],
      [failed, 'executorSessionId', 'replacement'], [review, 'worktreePath', b.worktreePath],
      [review, 'branch', b.branch], [review.currentCandidate, 'round', 3],
    ]) {
      const saved = target[key]
      target[key] = wrong
      assert.equal(checked(), false, `wrong ${key} cannot prove the original executor repaired A`)
      assert.equal((await buildObservedEvidence(bundle)).sessionReuse, undefined, `do not project mismatched ${key}`)
      target[key] = saved
    }
    assert.equal(checked(), true)
    observed.sessionReuse.taskARepairStartedAt = '2026-12-26T06:05:06.000Z'
    assert.equal(checked(), false, 'claimed repair time must match the exact seat')
    observed.sessionReuse.taskARepairStartedAt = a.seats[2].acquiredAt
    const messages = bundle.nativeEvents
    for (const seq of [10, 20, 30]) {
      bundle.nativeEvents = messages.filter(e => e.sessionId !== a.sessionId || e.seq !== seq)
      assert.equal(checked(), false, `summary cannot replace native message ${seq}`)
      assert.equal((await buildObservedEvidence(bundle)).sessionReuse, undefined)
    }
    bundle.nativeEvents = messages
    messages.at(-1).data.reason.kind = 'aborted'
    assert.equal(checked(), false, 'an aborted repair cannot prove a completed return')
    assert.equal((await buildObservedEvidence(bundle)).sessionReuse, undefined)
    messages.at(-1).data.reason.kind = 'completed'
    bundle.nativeEvents.at(-2).data.content[0].text += ' edited'
    assert.equal((await buildObservedEvidence(bundle)).sessionReuse, undefined)
    assert.equal(checked(), false, 'an edited repair prompt invalidates the claim')
    const recalled = { ...a.seats[1], id: 'supervision-return', acquiredAt: '2026-12-26T06:07:00.000Z', releasedAt: '2026-12-26T06:08:00.000Z' }
    a.seats.push(recalled)
    Object.assign(a.handoffRecall, { requestedBy: 'supervision', deliveredAt: recalled.acquiredAt, resolvedAt: recalled.releasedAt })
    const recallId = a.handoffRecall.deliveryId
    send(a, recalled, recallId, 40, `[HIVE-DISPATCH issue=${a.issueKey} dispatch=${a.dispatchId} delivery=${recallId} worktree=${a.worktreePath} branch=${a.branch}]\n[HIVE-RECALL issue=${a.issueKey} recall=${recallId} worktree=${a.worktreePath} branch=${a.branch} executor=${a.sessionId}]`)
    assert.equal((await buildObservedEvidence(bundle)).scenarios.handoffOmission?.recovered, true)
    a.handoffRecall.resolvedReason = 'stopped: 人工停止'
    assert.equal((await buildObservedEvidence(bundle)).scenarios.handoffOmission, undefined)
    a.handoffRecall.resolvedReason = 'progress-resumed'
    a.deliveries.at(-1).endKind = 'aborted'
    assert.equal((await buildObservedEvidence(bundle)).scenarios.handoffOmission, undefined)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('observed evidence never borrows summary claims or infers backfill without native receipts', async () => {
  const { buildObservedEvidence } = await import('../../scripts/h217-live/evidence.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h217-observed-'))
  try {
    writeRealPositiveRunDir(dir)
    const bundle = loadEvidenceBundleFromDir(dir)
    // The older control registers independent roots. Scope only the three business rows to this iteration.
    for (const row of bundle.persisted.intakes.intakes) {
      if (row.repo !== 'coord') row.parentKey = bundle.mainIssue
    }
    bundle.nativeEvents = bundle.nativeEvents.filter(e => e.sessionId !== 'exec-session-1')
    const summary = await buildObservedEvidence(bundle)
    assert.equal(summary.capacity.peakConcurrentDevSlots, 2)
    assert.equal(summary.capacity.seatEvents.some(row => row.action === 'backfill'), false)
    assert.equal(summary.tickets.length, 3)
    const records = bundle.persisted.reviews.reviews
    const old = records.find(r => r.number === 3)
    const commit = '9'.repeat(40)
    records.push({ ...old, id: 'review-successor', status: 'in-review', rounds: [], currentCandidate: { ...old.currentCandidate, commit } })
    const other = { spaceId: old.spaceId, issueKey: old.issueKey, executionId: 'other', candidateCommit: commit, pr: { number: 456 } }
    bundle.persisted.executionPrs = { pullRequests: [other] }
    const latest = (await buildObservedEvidence(bundle)).tickets.find(t => t.executionId === old.executionId)
    assert.equal(latest.candidateCommit, commit)
    assert.deepEqual(latest.reviews, [])
    assert.equal(latest.pr, null)
    bundle.persisted.executionPrs.pullRequests.push({ ...other, executionId: old.executionId, pr: { number: 789 } })
    const matching = (await buildObservedEvidence(bundle)).tickets.find(t => t.executionId === old.executionId)
    assert.equal(matching.pr.number, 789)
    assert.ok(summary.tickets.every(ticket => ticket.tests.length === 0))
    assert.equal(summary.supervisorReport, undefined)
    assert.equal(summary.sessionReuse, undefined)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a later pending review invalidates old passing evidence only for the same execution and space', () => {
  withRealBundle(bundle => {
    const records = bundle.persisted.reviews.reviews
    const old = records.find(r => r.number === 1)
    const latest = { ...structuredClone(old), id: 'review-successor', status: 'in-review', rounds: [],
      currentCandidate: { ...old.currentCandidate, round: 1, commit: '9'.repeat(40) } }
    records.push({ ...latest, id: 'other-space', spaceId: 'elsewhere' }, { ...latest, id: 'other-execution', executionId: 'another' })
    assert.equal(verifyH217Evidence(bundle).checks.traceability, true)
    records.push(latest)
    const report = verifyH217Evidence(bundle)
    assert.equal(report.checks.traceability, false)
    assert.equal(report.checks.sameSessionReuse, false)
    assert.ok(report.summary.failedCodes.includes('PERSISTED_TRACE_MISMATCH'))
  })
})

test('one event stream can prove repair, subsequent recall and independent diagnosis without borrowing summaries', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h217-stream-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  writeRealPositiveRunDir(dir)
  const bundle = loadEvidenceBundleFromDir(dir)
  const a = bundle.persisted.executions.executions.find(row => row.number === 1 && row.repo === 'repo-a')
  const review = bundle.persisted.reviews.reviews.find(row => row.executionId === a.id)
  const recall = a.handoffRecall
  const seat = { ...a.seats[1], id: 'recall-after-fix', deliveryId: recall.deliveryId,
    acquiredAt: '2026-12-26T06:06:32.000Z', releasedAt: '2026-12-26T06:06:38.000Z' }
  a.seats.push(seat)
  Object.assign(recall, { requestedAt: '2026-12-26T06:06:31.000Z', deliveredAt: seat.acquiredAt, resolvedAt: seat.releasedAt })
  const original = a.deliveries.find(item => item.id === recall.deliveryId)
  const message = bundle.nativeEvents.find(e => e.sessionId === a.sessionId && e.seq === original.userSeq)
  const events = bundle.nativeEvents.filter(e => e.sessionId !== a.sessionId || e.seq < original.userSeq - 1 || e.seq > original.endSeq)
  a.deliveries = a.deliveries.filter(item => item !== original)
  recordDelivery(events, a, seat, recall.deliveryId, 40, message.data.content[0].text)
  assert.ok(Date.parse(review.rounds.at(-1).reviewedAt) > Date.parse(seat.releasedAt))
  const check = async (session, seq) => {
    const input = { ...bundle, nativeEvents: events.filter(e => e.sessionId !== session || e.seq !== seq) }
    const observed = await buildObservedEvidence(input)
    const { checks } = verifyH217Evidence({ ...input, sessionReuse: observed.sessionReuse,
      scenarios: { ...input.scenarios, handoffOmission: observed.scenarios.handoffOmission },
      models: { ...input.models, sol: observed.models.sol } })
    return [checks.sameSessionReuse, checks.handoffOmissionRecovered, checks.independence]
  }
  assert.deepEqual(await check(), [true, true, true])
  assert.deepEqual(await check(a.sessionId, 30), [false, true, true])
  assert.deepEqual(await check(a.sessionId, 40), [true, false, true])
  assert.deepEqual(await check('sol-diag-1', 5), [true, true, false])
})

test('positive control: real persisted store APIs roundtrip through loadEvidenceBundleFromDir and pass verifier', () => {
  withRealBundle(bundle => {
    const report = verifyH217Evidence(bundle)
    assert.equal(report.ok, true, JSON.stringify(report.failures, null, 2))
    assert.equal(report.failures.length, 0)
  })
})

test('observation-partial marker fails closed via storeErrors until removed after recovery', () => {
  withRealBundle((_, dir) => {
    const partialPath = path.join(dir, 'observation-partial.json')
    const check = () => verifyH217Evidence(loadEvidenceBundleFromDir(dir))
    assert.equal(check().ok, true)

    fs.writeFileSync(partialPath, JSON.stringify({ at: '2026-12-27T04:00:00.000Z', errors: [{ sessionId: 'child', message: 'events down' }], summary: [], events: [] }))
    const marked = check()
    assert.equal(marked.ok, false)
    assert.equal(marked.failures.some(f => f.code === 'PERSISTED_STORE_INVALID' && JSON.stringify(f).includes('observation-partial.json')), true)

    for (const corrupt of ['{"errors":[', '{}', 'null']) {
      fs.writeFileSync(partialPath, corrupt)
      const rejected = check()
      assert.equal(rejected.ok, false, corrupt)
      assert.equal(rejected.failures.some(f => f.code === 'PERSISTED_STORE_INVALID' && JSON.stringify(f).includes('observation-partial.json')), true)
    }

    fs.rmSync(partialPath)
    const recovered = check()
    assert.equal(recovered.ok, true, JSON.stringify(recovered.failures, null, 2))
  })
})

test('only an exact delivered Hive consultation with a prior native inbox entry is internal', () => {
  withRealBundle(bundle => {
    const ownerSessionId = 'owner-1'
    const consultId = 'coord-test'
    const ownerRequestId = 'hive:consult:' + consultId
    const envelope = '[HIVE-CONSULT-REQUEST] ' + JSON.stringify({ consultId, spaceId, toSessionId: ownerSessionId })
    const row = { consultId, spaceId, ownerRequestId, ownerSessionId, fromSessionId: 'mgr-1', delivered: true, envelope }
    bundle.persisted.consultLedger = { consults: { [consultId]: row }, replies: {} }
    const data = { id: 'queued-id', role: 'user', source: { kind: 'user', rpcId: ownerRequestId }, content: [{ type: 'text', text: envelope }] }
    const inbox = { sessionId: ownerSessionId, seq: 4, type: 'agent/inbox/spliced', data: { inserted: [structuredClone(data)] } }
    const native = { sessionId: ownerSessionId, seq: 6, type: 'user/message', data }
    bundle.nativeEvents.unshift(inbox, native)
    const replyId = 'reply:' + consultId
    const replyRequestId = 'hive:' + replyId
    const response = { replyId, replyRequestId, consultId, originRequestId: ownerRequestId, spaceId, question: '安排', ticket: null,
      answer: '等待确认后继续原单', fromSessionId: ownerSessionId, toSessionId: 'mgr-1', ownerEventSeq: 10 }
    bundle.persisted.consultLedger.replies[replyId] = { ...response, routed: true, status: 'routed-to-origin' }
    const reply = { id: 'reply-id', role: 'user', source: { kind: 'user', rpcId: replyRequestId },
      content: [{ type: 'text', text: '[HIVE-CONSULT-REPLY] ' + JSON.stringify(response) }] }
    bundle.nativeEvents.push({ sessionId: 'mgr-1', seq: 11, type: 'agent/inbox/spliced', data: { inserted: [structuredClone(reply)] } },
      { sessionId: 'mgr-1', seq: 12, type: 'user/message', data: reply })
    assert.equal(verifyH217Evidence(bundle).ok, true)
    for (const mutate of [b => { b.nativeEvents[0].seq = 7 }, b => { b.nativeEvents[1].sessionId = 'another' },
      b => { b.nativeEvents[1].data.content[0].text += ' 不要开工' }, b => { b.nativeEvents.push({ ...native, seq: 7 }) },
      b => { b.persisted.consultLedger.replies[replyId].answer = 'another answer' },
      b => { b.persisted.consultLedger.replies[replyId].routed = false },
      b => { b.persisted.consultLedger.consults[consultId].delivered = false }]) {
      const b = { ...bundle, persisted: { ...bundle.persisted, consultLedger: structuredClone(bundle.persisted.consultLedger) }, nativeEvents: structuredClone(bundle.nativeEvents) }
      mutate(b)
      assert.ok(verifyH217Evidence(b).failures.some(f => f.code === 'FORBIDDEN_INTERVENTION'))
    }
  })
})

test('dispatch and supervision require matching session, ledger sequence and native insertion', () => {
  withRealBundle(bundle => {
    const exec = bundle.persisted.executions.executions[0]
    const delivery = exec.deliveries.find(item => item.id === exec.dispatchId)
    const relation = Object.values(bundle.persisted.supervisionSessions.relations)[0]
    const append = (sessionId, seq, rpcId, text) => {
      const data = { id: 'native-' + rpcId, role: 'user', source: { kind: 'user', rpcId }, content: [{ type: 'text', text }] }
      bundle.nativeEvents.push({ sessionId, seq: seq - 1, type: 'agent/inbox/spliced', data: { inserted: [structuredClone(data)] } },
        { sessionId, seq, type: 'user/message', data })
    }
    relation.turns = [{ requestId: 'hive:supervision:test', supervisorBaselineSeq: 5, supervisorAfterSeq: 12 }]
    append(relation.sessionId, 9, relation.turns[0].requestId, '[HIVE-SUPERVISION]\nreview')
    const check = () => verifyH217Evidence(bundle).failures.some(f => f.code === 'FORBIDDEN_INTERVENTION')
    assert.equal(check(), false)
    delivery.userSeq++
    assert.equal(check(), true)
    delivery.userSeq--
    relation.turns[0].supervisorAfterSeq = 8
    assert.equal(check(), true)
  })
})

test('intervention diagnostics locate unaccounted messages across sessions without exposing prompt or RPC text', () => {
  withRealBundle(bundle => {
    const relation = Object.values(bundle.persisted.supervisionSessions.relations)[0]
    const rpcId = 'hive:supervision:private-id'
    const data = { id: 'private-message', role: 'user', source: { kind: 'user', rpcId },
      content: [{ type: 'text', text: '[HIVE-SUPERVISION]\nprivate-body' }] }
    // The probe writes one session at a time. The manager need not appear first.
    bundle.nativeEvents.unshift(
      { sessionId: relation.sessionId, seq: 8, type: 'agent/inbox/spliced', data: { inserted: [structuredClone(data)] } },
      { sessionId: relation.sessionId, seq: 9, type: 'user/message', data })
    const failure = () => verifyH217Evidence(bundle).failures.find(f => f.code === 'FORBIDDEN_INTERVENTION')
    const pending = failure()
    assert.deepEqual(pending.detail?.events, [
      { sessionId: relation.sessionId, seq: 9, kind: 'user', supervisionSession: true },
      { sessionId: 'mgr-1', seq: 3, kind: 'user', supervisionSession: false },
    ])
    assert.doesNotMatch(JSON.stringify(pending), /private-|after initial handoff/)
    relation.turns = [{ requestId: rpcId, supervisorBaselineSeq: 5, supervisorAfterSeq: 12 }]
    assert.equal(failure(), undefined)
    bundle.nativeEvents.push({ sessionId: 'other', seq: 1, type: 'user/message', data: structuredClone(data) })
    assert.deepEqual(failure().detail.events.at(-1), { sessionId: 'other', seq: 1, kind: 'user', supervisionSession: false })
    for (let seq = 2; seq <= 10; seq++) {
      bundle.nativeEvents.push({ sessionId: 'other', seq, type: 'user/message', data: structuredClone(data) })
    }
    bundle.nativeEvents.push({ sessionId: 'script', seq: 1, data: { source: { kind: 'script-nudge' } } })
    const { events, truncated } = failure().detail
    assert.equal(truncated, true)
    assert.equal(events.length, 9)
    assert.deepEqual(events[0], { sessionId: 'script', seq: 1, kind: 'script-nudge', supervisionSession: false })
  })
})

test('counterexample 1: empty pre-run fixture honestly fails with missing evidence gaps', () => {
  const report = verifyH217Evidence({ spaceId, tickets: [], interventions: [], scenarios: {} })
  assert.equal(report.ok, false)
  for (const code of ['NATIVE_EVENTS_MISSING', 'TICKETS_MISSING', 'PERSISTED_TRACE_MISSING', 'HANDOFF_OMISSION_MISSING', 'CI_FAILURE_NOT_OBSERVED', 'WAIT_CYCLE_MISSING', 'SUPERVISOR_REPORT_MISSING', 'CAPACITY_EVIDENCE_MISSING', 'SESSION_REUSE_BROKEN', 'OWNER_DELIVERY_MISSING', 'SUPERVISION_MODEL_MISMATCH', 'SOL_NOT_INDEPENDENT', 'SAFETY_AUDIT_MISSING']) {
    assert.ok(report.failures.some(f => f.code === code), `missing ${code}`)
  }
})

test('initial handoff requires the registered manager, original turn and immediate start for this root', () => {
  withRealBundle(original => {
    for (const mutate of [
      b => { b.nativeEvents[3].data.content[0].text = '接管 fixture-org/repo-a#100 并开工' },
      b => { b.nativeEvents[3].data.content[0].text = '接管 fixture-org/coord#100' },
      b => { b.nativeEvents[3].sessionId = 'another' },
      b => { b.nativeEvents[3].seq = 8 },
      b => { b.nativeEvents.splice(2, 1) },
      b => { b.persisted.intakes.intakes[0].startIntent.requested = false },
      b => { b.persisted.intakes.intakes[0].mainSessionId = 'replacement' },
      b => { b.nativeEvents = [] },
    ]) {
      const bundle = { ...original, nativeEvents: structuredClone(original.nativeEvents),
        persisted: { ...original.persisted, intakes: structuredClone(original.persisted.intakes) } }
      mutate(bundle)
      const { checks } = verifyH217Evidence(bundle)
      assert.equal(checks.singleInitialHandoff, false, String(mutate))
      assert.equal(checks.noForbiddenInterventions, false, String(mutate))
    }
  })
})

test('cross-session sequence reuse and script verdicts cannot mask intervention', () => {
  withRealBundle(original => {
    for (const kind of ['user', 'script-review-verdict', 'script-substituted-dispatch', 'script-handoff-command']) {
      const bundle = { ...original, nativeEvents: structuredClone(original.nativeEvents),
        persisted: { ...original.persisted, intakes: structuredClone(original.persisted.intakes) } }
      bundle.nativeEvents.push({ seq: 2, sessionId: 'other', type: 'user/message', data: { role: 'user', source: { kind } } })
      assert.equal(verifyH217Evidence(bundle).checks.noForbiddenInterventions, false, kind)
    }
  })
})

test('counterexample 2: second handoff, extra native user event, or human nudge fails anti-nudge gate', () => {
  withRealBundle(bundle => {
    bundle.initialHandoffs.push({ id: 'handoff-2', by: 'user', at: '2026-12-26T06:03:00.000Z' })
    bundle.nativeEvents.push({ seq: 4, sessionId: 'mgr-1', type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } })
    bundle.interventions.push({ kind: 'human-nudge', note: 'manual ping' })
    const report = verifyH217Evidence(bundle)
    assert.equal(report.checks.singleInitialHandoff, false)
    assert.equal(report.checks.noForbiddenInterventions, false)
  })
})

test('counterexample 3: script-substituted judgment fails gate', () => {
  withRealBundle(bundle => {
    bundle.interventions.push({ kind: 'script-review-verdict' }, { kind: 'script-handoff-command' })
    const report = verifyH217Evidence(bundle)
    assert.equal(report.checks.noForbiddenInterventions, false)
    assert.ok(report.failures.some(f => f.code === 'FORBIDDEN_INTERVENTION'))
  })
})

test('a resolved marker alone or an unrelated completed turn cannot prove a supervision recall', () => {
  withRealBundle(bundle => {
    const verified = () => verifyH217Evidence(bundle).checks.handoffOmissionRecovered
    const events = bundle.nativeEvents
    bundle.nativeEvents = events.filter(e => e.sessionId !== 'exec-session-1')
    assert.equal(verified(), false)
    bundle.nativeEvents = events
    assert.equal(verified(), true)
    const execution = bundle.persisted.executions.executions[0]
    const receipt = execution.deliveries.find(item => item.id === execution.handoffRecall.deliveryId)
    const end = events.find(e => e.sessionId === receipt.sessionId && e.seq === receipt.endSeq && e.type === 'turn/end')
    end.data.reason.kind = 'aborted'
    assert.equal(verified(), false)
    end.data.reason.kind = 'completed'
    const claim = bundle.scenarios.handoffOmission
    claim.resolvedAt = '2026-12-26T06:01:41.000Z'
    assert.equal(verified(), false)
    claim.resolvedAt = '2026-12-26T06:01:40.000Z'
    const recall = bundle.persisted.executions.executions[0].handoffRecall
    recall.resolvedReason = 'stopped: 人工停止'
    assert.equal(verified(), false)
    recall.resolvedReason = 'progress-resumed'
    const message = events.find(e => e.sessionId === receipt.sessionId && e.seq === receipt.userSeq && e.type === 'user/message')
    const inbox = events.find(e => e.sessionId === receipt.sessionId && e.type === 'agent/inbox/spliced'
      && e.data.inserted.some(item => item.id === message.data.id))
    const original = message.data.content[0].text
    message.data.content[0].text += ' edited'
    assert.equal(verified(), false)
    message.data.content[0].text = inbox.data.inserted[0].content[0].text = original.split('\n')[0]
    assert.equal(verified(), false, 'an ordinary dispatch does not prove a recall')
    message.data.content[0].text = inbox.data.inserted[0].content[0].text = original
    assert.equal(verified(), true)
    end.seq = 9
    receipt.endSeq = 9
    events.splice(events.indexOf(end), 0, { sessionId: end.sessionId, type: 'turn/start', seq: 8, data: { turn: 2 } })
    assert.equal(verified(), false, 'a later turn cannot complete a missing receipt')
  })
})

test('counterexample 4: unbacked or missing handoff omission recall fails AC2', () => {
  withRealBundle(bundle => {
    delete bundle.persisted.executions.executions[0].handoffRecall
    bundle.persisted.supervisionFollowups.episodes = {}
    const report = verifyH217Evidence(bundle)
    assert.equal(report.checks.handoffOmissionRecovered, false)
    assert.ok(report.failures.some(f => f.code === 'HANDOFF_OMISSION_UNBACKED'))
  })
})


test('a settled recall retained on its delivery survives a second request across storage reload and both verifier paths', async () => {
  const { buildObservedEvidence } = await import('../../scripts/h217-live/evidence.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h217-recall-retention-'))
  try {
    writeRealPositiveRunDir(dir)
    const execPath = path.join(dir, 'state', 'executions.json')
    const nativePath = path.join(dir, 'native-events.jsonl')
    const store = openExecutionStore(execPath)
    const initial = store.list().find(row => row.number === 1 && row.repo === 'repo-a')
    const firstRecall = structuredClone(initial.handoffRecall)
    const firstProof = {
      deliveryId: firstRecall.deliveryId, issueKey: initial.issueKey,
      status: firstRecall.status, kind: firstRecall.kind, requestedBy: firstRecall.requestedBy,
      targetSessionId: firstRecall.targetSessionId, attempts: firstRecall.attempts,
      requestedAt: firstRecall.requestedAt, deliveredAt: firstRecall.deliveredAt,
      resolvedAt: firstRecall.resolvedAt, resolvedReason: firstRecall.resolvedReason,
    }
    // A new, not-yet-delivered recall request overwrites row.handoffRecall on disk.
    const secondId = 'hive-recall-1-second'
    store.update(initial.id, row => {
      const d1 = row.deliveries.find(d => d.id === firstRecall.deliveryId)
      d1.handoffRecallProof = firstProof
      d1.requestedAt = firstRecall.requestedAt
      d1.acceptedAt = firstRecall.deliveredAt
      row.handoffRecall = {
        status: 'requested', kind: 'omission', requestedBy: 'supervision', fingerprint: 'fp-a1-second',
        deliveryId: secondId, targetSessionId: firstRecall.targetSessionId, attempts: 1,
        requestedAt: '2026-12-26T06:03:00.000Z',
      }
    })

    const reloaded1 = loadEvidenceBundleFromDir(dir)
    assert.deepEqual(reloaded1.storeErrors, [])
    const row1 = reloaded1.persisted.executions.executions.find(r => r.id === initial.id)
    const proof1 = observedHandoffRecall(reloaded1.nativeEvents, row1)
    assert.equal(proof1?.recallId, firstRecall.deliveryId, 'historical settled delivery proves the first recall')
    assert.equal(proof1?.resolvedAt, firstRecall.resolvedAt)
    const observed1 = await buildObservedEvidence(reloaded1)
    assert.equal(observed1.scenarios.handoffOmission?.recallId, firstRecall.deliveryId)
    assert.equal(verifyH217Evidence({ ...reloaded1, scenarios: { ...reloaded1.scenarios, handoffOmission: observed1.scenarios.handoffOmission } }).checks.handoffOmissionRecovered, true)

    // Negative controls: none of these may pass for the historical fallback.
    const summaryFor = (id, resolvedAt) => ({ issueKey: initial.issueKey, occurred: true, recallTriggeredBy: 'hive-supervision', recallId: id, recovered: true, resolvedAt })
    const withRow = (fn, b = reloaded1) => {
      const mutated = structuredClone(b.persisted.executions.executions.find(r => r.id === initial.id))
      fn(mutated)
      return { ...b, persisted: { ...b.persisted, executions: { ...b.persisted.executions, executions: b.persisted.executions.executions.map(r => r.id === initial.id ? mutated : r) } } }
    }
    const verifyClaim = (b, claim, events = b.nativeEvents) => verifyH217Evidence({ ...b, nativeEvents: events, scenarios: { ...b.scenarios, handoffOmission: claim } }).checks.handoffOmissionRecovered
    const findRow = b => b.persisted.executions.executions.find(r => r.id === initial.id)
    // Name alone (no proof on the delivery)
    const nameOnly = withRow(mutated => { delete mutated.deliveries.find(d => d.id === firstRecall.deliveryId).handoffRecallProof })
    assert.equal(observedHandoffRecall(nameOnly.nativeEvents, findRow(nameOnly)), undefined)
    assert.equal(verifyClaim(nameOnly, summaryFor(firstRecall.deliveryId, firstRecall.resolvedAt)), false)

    // Disallowed resolution reasons (waiting / manual stop) never count as recovery
    for (const badReason of ['waiting-external: 仍在等待', 'stopped: 人工停止']) {
      const bad = withRow(mutated => { mutated.deliveries.find(d => d.id === firstRecall.deliveryId).handoffRecallProof.resolvedReason = badReason })
      assert.equal(observedHandoffRecall(bad.nativeEvents, findRow(bad)), undefined, badReason)
    }

    // Time inversion in retained proof
    const inverted = withRow(mutated => { mutated.deliveries.find(d => d.id === firstRecall.deliveryId).handoffRecallProof.resolvedAt = firstRecall.requestedAt })
    assert.equal(observedHandoffRecall(inverted.nativeEvents, findRow(inverted)), undefined, 'resolvedAt before deliveredAt is rejected')

    // Native turn / inbox / session cross-checks
    for (const removeSeq of [5, 6, 7]) {
      const missing = reloaded1.nativeEvents.filter(e => !(e.sessionId === initial.sessionId && e.seq === removeSeq))
      assert.equal(observedHandoffRecall(missing, row1), undefined, 'missing native event seq ' + removeSeq)
      assert.equal(verifyClaim(reloaded1, summaryFor(firstRecall.deliveryId, firstRecall.resolvedAt), missing), false)
    }
    const crossSession = withRow(mutated => { mutated.deliveries.find(d => d.id === firstRecall.deliveryId).handoffRecallProof.targetSessionId = 'exec-session-2' })
    assert.equal(observedHandoffRecall(crossSession.nativeEvents, findRow(crossSession)), undefined, 'another session cannot back this recall')

    // Superseded (replaced) delivery never counts
    const replaced = withRow(mutated => { mutated.deliveries.find(d => d.id === firstRecall.deliveryId).superseded = { at: firstRecall.resolvedAt, byRevision: 2, reason: '需求更新' } })
    assert.equal(observedHandoffRecall(replaced.nativeEvents, findRow(replaced)), undefined)
    assert.equal(verifyClaim(replaced, summaryFor(firstRecall.deliveryId, firstRecall.resolvedAt)), false)

    // Proof moved onto another delivery of the same session/task, or bound to another issue, never counts.
    const otherDelivery = row1.deliveries.find(d => d.id !== firstRecall.deliveryId)
    const moved = withRow(mutated => {
      const source = mutated.deliveries.find(d => d.id === firstRecall.deliveryId)
      delete source.handoffRecallProof
      mutated.deliveries.find(d => d.id === otherDelivery.id).handoffRecallProof = { ...firstProof }
    })
    assert.equal(observedHandoffRecall(moved.nativeEvents, findRow(moved)), undefined, 'proof moved to another delivery must not be borrowed')
    assert.equal(verifyClaim(moved, summaryFor(otherDelivery.id, firstRecall.resolvedAt)), false)

    const foreignIssue = withRow(mutated => { mutated.deliveries.find(d => d.id === firstRecall.deliveryId).handoffRecallProof.issueKey = 'github.com/fixture-org/repo-a#2' })
    assert.equal(observedHandoffRecall(foreignIssue.nativeEvents, findRow(foreignIssue)), undefined, 'proof bound to another issueKey must fail')

    const wrongInnerId = withRow(mutated => { mutated.deliveries.find(d => d.id === firstRecall.deliveryId).handoffRecallProof.deliveryId = otherDelivery.id })
    assert.equal(observedHandoffRecall(wrongInnerId.nativeEvents, findRow(wrongInnerId)), undefined, 'proof carrying a mismatched deliveryId must fail')

    // When the second recall itself is delivered, settled and resolved, current marker wins.
    const baseSeq = Math.max(0, ...reloaded1.nativeEvents.filter(e => e.sessionId === initial.sessionId).map(e => e.seq ?? 0)) + 10
    store.update(initial.id, row => {
      row.deliveries.push({ id: secondId, sessionId: initial.sessionId, status: 'observed', userSeq: baseSeq + 1, endSeq: baseSeq + 2, endKind: 'completed' })
      row.handoffRecall = {
        status: 'resolved', kind: 'omission', requestedBy: 'supervision', fingerprint: 'fp-a1-second',
        deliveryId: secondId, targetSessionId: initial.sessionId, attempts: 2,
        requestedAt: '2026-12-26T06:03:00.000Z', deliveredAt: '2026-12-26T06:03:01.000Z',
        resolvedAt: '2026-12-26T06:03:30.000Z', resolvedReason: 'completed: 已完成交接',
      }
    })
    const r2Msg = { id: 'native-recall-2', role: 'user', source: { kind: 'user', rpcId: secondId }, content: [{ type: 'text', text:
      '[HIVE-DISPATCH issue=' + initial.issueKey + ' dispatch=' + initial.dispatchId + ' delivery=' + secondId + ' worktree=' + initial.worktreePath + ' branch=' + initial.branch + ']\n[HIVE-RECALL issue=' + initial.issueKey + ' recall=' + secondId + ' worktree=' + initial.worktreePath + ' branch=' + initial.branch + ' executor=' + initial.sessionId + ']' }] }
    fs.appendFileSync(nativePath, [
      { sessionId: initial.sessionId, seq: baseSeq, type: 'agent/inbox/spliced', time: Date.parse('2026-12-26T06:03:00.500Z'), data: { inserted: [structuredClone(r2Msg)] } },
      { sessionId: initial.sessionId, seq: baseSeq + 1, type: 'user/message', time: Date.parse('2026-12-26T06:03:01.000Z'), data: r2Msg },
      { sessionId: initial.sessionId, seq: baseSeq + 2, type: 'turn/end', time: Date.parse('2026-12-26T06:03:20.000Z'), data: { turn: 3, reason: { kind: 'completed' } } },
    ].map(o => JSON.stringify(o)).join('\n') + '\n')
    const reloaded2 = loadEvidenceBundleFromDir(dir)
    const observed2 = await buildObservedEvidence(reloaded2)
    assert.equal(observed2.scenarios.handoffOmission?.recallId, secondId, 'current resolved marker takes priority over historical delivery proof')
    assert.equal(verifyH217Evidence({ ...reloaded2, scenarios: { ...reloaded2.scenarios, handoffOmission: observed2.scenarios.handoffOmission } }).checks.handoffOmissionRecovered, true)

    // Expiry: once the first delivery is pruned, its retained proof expires with it.
    openExecutionStore(execPath).pruneHistory({ nowMs: Date.parse('2027-01-01T00:00:00.000Z'), retentionMs: 86400000 })
    const afterPrune = loadEvidenceBundleFromDir(dir)
    const prunedRow = afterPrune.persisted.executions.executions.find(r => r.id === initial.id)
    assert.ok(!prunedRow.deliveries.some(d => d.id === firstRecall.deliveryId), 'old settled delivery is evicted by retention')
    // Remove current resolved marker to prove nothing historical is still resurrected from nowhere
    const currentInvalid = { ...prunedRow, handoffRecall: { ...prunedRow.handoffRecall, status: 'requested' } }
    assert.equal(observedHandoffRecall(afterPrune.nativeEvents, currentInvalid), undefined)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('an unrelated blocked merge or another SHA cannot back a CI recovery claim', () => {
  withRealBundle(bundle => {
    const key = 'fixture-org/repo-b@' + shaC
    bundle.ghStore.checkRuns['fixture-org/repo-b@' + shaB] = [bundle.ghStore.checkRuns[key].pop()]
    assert.equal(verifyH217Evidence(bundle).checks.ciFailureAndRecovery, false)
  })
})

test('counterexample 5: unresolved CI failure or missing audit/store backing fails AC2', () => {
  withRealBundle(bundle => {
    bundle.scenarios.ciChecks = [bundle.scenarios.ciChecks[0]]
    const report = verifyH217Evidence(bundle)
    assert.equal(report.checks.ciFailureAndRecovery, false)
    assert.ok(report.failures.some(f => f.code === 'CI_FAILURE_UNRESOLVED'))
  })
})

test('wait evidence needs matching native receipts and retains earlier cycles', async () => {
  const { buildObservedEvidence } = await import('../../scripts/h217-live/evidence.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h217-waits-'))
  try {
    writeRealPositiveRunDir(dir)
    const bundle = loadEvidenceBundleFromDir(dir)
    const { nativeEvents, persisted } = bundle
    const check = () => verifyH217Evidence(bundle).checks.waitCycle
    assert.equal(check(), true)
    const resolve = nativeEvents.at(-2)
    const original = resolve.data.arguments
    resolve.data.arguments = original.replace('06:02', '06:03')
    assert.equal(check(), false)
    resolve.data.arguments = original
    nativeEvents.at(-1).data.message.isError = true
    assert.equal(check(), false)
    delete nativeEvents.at(-1).data.message.isError
    nativeEvents.at(-1).data.message.toolCallId = 'unrelated'
    assert.equal(check(), false)
    delete nativeEvents.at(-1).data.message.toolCallId
    const seq = resolve.seq
    delete resolve.seq
    assert.equal(check(), false)
    resolve.seq = seq
    const exec = persisted.executions.executions.find(e => e.number === 3)
    const wait = exec.registeredWait
    Object.assign(wait, { active: true, condition: 'new wait', registeredAt: '2026-12-26T06:05:00.000Z', resolvedAt: null })
    nativeEvents.push(...waitEvents(exec.issueKey, 30, wait.condition, wait.registeredAt))
    assert.equal(check(), false, 'an older release cannot satisfy a newer wait')
    for (const row of persisted.intakes.intakes) if (row.repo !== 'coord') row.parentKey = bundle.mainIssue
    const { scenarios } = await buildObservedEvidence(bundle)
    assert.deepEqual(scenarios.waits.map(w => [w.active, w.registerSeq, w.resolveSeq]), [[false, 10, 20], [true, 30, undefined]])
    assert.equal(verifyH217Evidence({ ...bundle, scenarios }).checks.waitCycle, false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('counterexample 6: registeredWait active=true, missing, or time-inverted fails AC2', () => {
  withRealBundle(bundle => {
    const rowB3 = bundle.persisted.executions.executions.find(e => e.number === 3)
    rowB3.registeredWait.active = true
    const r1 = verifyH217Evidence(bundle)
    assert.equal(r1.checks.waitCycle, false)
    assert.ok(r1.failures.some(f => f.code === 'WAIT_NOT_RELEASED'))

    rowB3.registeredWait.active = false
    rowB3.registeredWait.resolvedAt = '2026-12-26T06:01:00.000Z'
    const r2 = verifyH217Evidence(bundle)
    assert.equal(r2.checks.waitCycle, false)
    assert.ok(r2.failures.some(f => f.code === 'WAIT_TIME_INVERTED'))
  })
})

test('counterexample 7: supervisor claiming completed with deferred archive or array key-reports fails AC3', () => {
  withRealBundle(bundle => {
    const rec = bundle.workRecordStore.get('github.com/fixture-org/repo-a#1', 'wr-0000000000000002')
    bundle.workRecordStore.save({ ...rec, status: 'deferred' })
    const r1 = verifyH217Evidence(bundle)
    assert.equal(r1.checks.supervisorReport, false)
    assert.ok(r1.failures.some(f => f.code === 'SUPERVISOR_PREMATURE_CLAIM'))
  })
  withRealBundle(bundle => {
    bundle.persisted.keyReports.reports = Object.values(bundle.persisted.keyReports.reports)
    const r2 = verifyH217Evidence(bundle)
    assert.equal(r2.checks.supervisorReport, false)
    assert.ok(r2.failures.some(f => f.code === 'PERSISTED_STORE_INVALID'))
    assert.ok(r2.failures.some(f => f.code === 'KEY_REPORT_MISSING'))
  })
})

test('joint verification requires one active agreement covering both repos at their approved versions', async () => {
  const { buildObservedEvidence } = await import('../../scripts/h217-live/evidence.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h217-joint-'))
  try {
    writeRealPositiveRunDir(dir)
    const bundle = loadEvidenceBundleFromDir(dir)
    const { persisted } = bundle
    for (const row of persisted.intakes.intakes) if (row.repo !== 'coord') row.parentKey = bundle.mainIssue
    const trace = joint => verifyH217Evidence({ ...bundle, joint }).checks.traceability
    assert.equal(trace([]), false)
    assert.equal(trace([{ ...bundle.joint[0], evidence: bundle.joint[0].evidence.slice(0, 1) }]), false)
    const projected = async () => (await buildObservedEvidence(bundle)).joint
    const rows = persisted.mainSettles.deliveries
    rows[0].approval.candidateCommit = shaB
    assert.equal(trace(await projected()), false)
    const source = persisted.jointEvidence.evidence[0]
    persisted.jointEvidence.evidence.push({ ...source, id: 'new-version', commit: shaB })
    assert.equal(trace(await projected()), true)
    persisted.jointAgreements.agreements[0].active = false
    assert.equal(trace(await projected()), false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('counterexample 8: candidate SHA drift between review currentCandidate/rounds, tests, joint, and PR fails AC1', () => {
  withRealBundle(bundle => {
    bundle.tickets[0].pr.headSha = shaA
    bundle.tickets[0].tests[0].candidateCommit = shaA
    bundle.joint[0].evidence[0].commit = shaA
    const report = verifyH217Evidence(bundle)
    assert.equal(report.checks.traceability, false)
    assert.ok(report.failures.some(f => f.code === 'PR_CANDIDATE_MISMATCH'))
    assert.ok(report.failures.some(f => f.code === 'TEST_CANDIDATE_MISMATCH'))
    assert.ok(report.failures.some(f => f.code === 'JOINT_CANDIDATE_MISMATCH'))
  })
})

test('counterexample 9: non-canonical top-level execution/review fields and duplicate execution rows are rejected', () => {
  withRealBundle(bundle => {
    const rowA = bundle.persisted.executions.executions.find(e => e.number === 1)
    rowA.candidateCommit = shaAFix
    rowA.startedAt = '2026-12-26T06:01:00.000Z'
    bundle.persisted.executions.executions.push({ ...rowA, id: 'dup-row' })
    const rvA = bundle.persisted.reviews.reviews.find(r => r.number === 1)
    rvA.candidateCommit = shaAFix
    rvA.rounds[0].verdict = 'changes-requested'
    const report = verifyH217Evidence(bundle)
    assert.equal(report.ok, false)
    assert.ok(report.failures.filter(f => f.code === 'PERSISTED_STORE_INVALID').length >= 4)
  })
})

test('counterexample 10: missing seats, seat time inversion, and recomputed seat over-capacity fail', () => {
  withRealBundle(bundle => {
    const rowA = bundle.persisted.executions.executions.find(e => e.number === 1)
    rowA.seats = []
    const r1 = verifyH217Evidence(bundle)
    assert.equal(r1.checks.capacityAndBackfill, false)
    assert.ok(r1.failures.some(f => f.code === 'SEAT_INVALID'))
  })
  withRealBundle(bundle => {
    const rowA = bundle.persisted.executions.executions.find(e => e.number === 1)
    rowA.seats[0].releasedAt = '2026-12-26T06:00:30.000Z'
    const r2 = verifyH217Evidence(bundle)
    assert.equal(r2.ok, false)
    assert.ok(r2.failures.some(f => f.code === 'SEAT_TIME_INVERTED'))
  })
  withRealBundle(bundle => {
    // Overlap A.seats[0] (06:01..06:04), B.seats[0] (06:02..06:05), C.seats[0] (06:01:10..06:07) -> peak 3 > 2!
    const rowA = bundle.persisted.executions.executions.find(e => e.number === 1)
    rowA.seats[0].releasedAt = '2026-12-26T06:04:00.000Z'
    const r3 = verifyH217Evidence(bundle)
    assert.equal(r3.checks.capacityAndBackfill, false)
    assert.ok(r3.failures.some(f => f.code === 'CAPACITY_EXCEEDED'))
  })
})

test('counterexample 11: broken A -> B -> A seat order fails AC4', () => {
  withRealBundle(bundle => {
    const rowA = bundle.persisted.executions.executions.find(e => e.number === 1)
    const rowB = bundle.persisted.executions.executions.find(e => e.number === 2)
    rowB.seats[0].releasedAt = '2026-12-26T06:06:00.000Z'
    rowA.seats[1].acquiredAt = '2026-12-26T06:05:30.000Z'
    const report = verifyH217Evidence(bundle)
    assert.equal(report.checks.sameSessionReuse, false)
    assert.ok(report.failures.some(f => f.code === 'SEAT_TIME_INVERTED'))
  })
})

test('idle initial review needs an observed native queue, matching automatic start and actual briefing', () => {
  withRealBundle(bundle => {
    const check = () => verifyH217Evidence(bundle).checks.idleInitialReview
    const { persisted, nativeEvents } = bundle
    const sample = persisted.reviewStarts[0]
    const entry = persisted.reviewPool.entries[0]
    assert.equal(check(), true)
    for (const [row, key, value] of [[entry, 'auto', false], [entry, 'spaceId', 'other'], [entry.candidate, 'commit', shaC],
      [sample, 'running', true], [sample, 'managerSessionId', 'other'], [sample, 'workCount', 1], [sample, 'pendingCount', 1],
      [sample, 'workCount', null], [sample, 'reviewerSessionId', 'other'], [sample, 'seq', 500]]) {
      const saved = row[key]
      row[key] = value
      assert.equal(check(), false, key)
      row[key] = saved
    }
    sample.contextCount = 4
    assert.equal(check(), true)
    nativeEvents.push({ sessionId: 'mgr-1', seq: 5, type: 'turn/start', time: Date.parse(entry.startedAt) - 1 })
    assert.equal(check(), false)
    nativeEvents.pop()
    const message = nativeEvents.find(e => e.sessionId === sample.reviewerSessionId && e.seq === sample.seq)
    message.data.content[0].text += ' edited'
    assert.equal(check(), false)
    persisted.reviewStarts = []
    assert.equal(check(), false)
  })
})

test('counterexample 12: auto initial review while manager not idle fails AC4', () => {
  withRealBundle(bundle => {
    bundle.tickets[0].reviews[0].managerIdleAtStart = false
    const report = verifyH217Evidence(bundle)
    assert.equal(report.checks.traceability, false)
    assert.ok(report.failures.some(f => f.code === 'AUTO_REVIEW_NOT_IDLE'))
  })
})

test('counterexample 13: manual start-authorization policy or missing main-settles preset-policy fails AC4', () => {
  withRealBundle(bundle => {
    bundle.ownerDelivery.pop()
    assert.equal(verifyH217Evidence(bundle).checks.ownerDelivery, false, 'one owner cannot cover both repositories')
  })
  withRealBundle(bundle => {
    bundle.persisted.startAuthorization.policy = { global: { mode: 'manual' }, spaces: {}, repos: {}, tasks: {} }
    const r1 = verifyH217Evidence(bundle)
    assert.equal(r1.checks.ownerDelivery, false)
    assert.ok(r1.failures.some(f => f.code === 'OWNER_AUTH_UNBACKED'))
  })
  withRealBundle(bundle => {
    bundle.persisted.mainSettles.deliveries = []
    const r2 = verifyH217Evidence(bundle)
    assert.equal(r2.checks.ownerDelivery, false)
    assert.ok(r2.failures.some(f => f.code === 'OWNER_DELIVERY_UNBACKED'))
  })
  withRealBundle(bundle => {
    bundle.ghStore.issues['fixture-org/coord#100'].state = 'CLOSED'
    const r3 = verifyH217Evidence(bundle)
    assert.equal(r3.checks.ownerDelivery, false)
    assert.ok(r3.failures.some(f => f.code === 'OWNER_CLOSED_MAIN_ISSUE'))
  })
})

test('Sol is conditional, reviewer independence and evidence of escalation remain mandatory', () => {
  withRealBundle(bundle => {
    const { persisted, spaceId } = bundle
    const relation = Object.values(persisted.supervisionSessions.relations)[0]
    const check = () => verifyH217Evidence(bundle)
    assert.equal(check().independence.sol, 'verified')
    const diagnosisEvents = bundle.nativeEvents.filter(e => e.sessionId === 'sol-diag-1')
    bundle.nativeEvents = bundle.nativeEvents.filter(e => e.sessionId !== 'sol-diag-1')
    delete bundle.models.sol
    assert.equal(check().checks.independence, false, 'a recorded escalation cannot be ignored')
    persisted.diagnoses.requests = {}
    assert.equal(check().independence.sol, 'insufficient-evidence')
    const rpcId = 'hive:supervision:ordinary'
    const sessionId = relation.sessionId
    const message = { id: 'ordinary', role: 'user', source: { kind: 'user', rpcId }, content: [{ type: 'text', text: '[HIVE-SUPERVISION]\ncheck' }] }
    relation.turns = [{ status: 'aligned', requestId: rpcId, supervisorBaselineSeq: 5, supervisorAfterSeq: 10 }]
    bundle.nativeEvents.push({ sessionId, seq: 6, type: 'agent/inbox/spliced', data: { inserted: [structuredClone(message)] } },
      { sessionId, seq: 7, type: 'user/message', data: message },
      { sessionId, seq: 8, type: 'turn/end', data: { reason: { kind: 'completed' } } })
    const ordinary = check()
    assert.equal(ordinary.ok, true, JSON.stringify(ordinary.failures))
    assert.deepEqual(ordinary.independence, { reviewers: true, sol: 'not-applicable' })
    persisted.diagnoses = null
    assert.equal(check().independence.sol, 'not-applicable', 'no requests need not create a file')
    const reviewer = persisted.reviews.reviews[0].reviewer
    const original = reviewer.sessionId
    reviewer.sessionId = 'exec-session-1'
    assert.equal(check().checks.independence, false)
    reviewer.sessionId = original
    const round = persisted.reviews.reviews[0].rounds[0]
    const previous = round.reviewerSessionId
    round.reviewerSessionId = 'exec-session-1'
    assert.equal(check().independence.reviewers, false)
    round.reviewerSessionId = previous
    bundle.nativeEvents.push(...diagnosisEvents)
    assert.equal(check().checks.independence, false, 'orphan native diagnosis')
    bundle.nativeEvents = bundle.nativeEvents.filter(e => e.sessionId !== 'sol-diag-1')
    const end = bundle.nativeEvents.find(e => e.sessionId === sessionId && e.seq === 8)
    end.data.reason.kind = 'aborted'
    assert.equal(check().independence.sol, 'insufficient-evidence')
    end.data.reason.kind = 'completed'
    relation.turns[0].status = 'deviation'
    assert.equal(check().checks.independence, false, 'unaccounted deviation')
    const correction = { spaceId, issueKey: relation.targetId, classification: { level: 'simple' },
      status: 'corrected', correction: { status: 'delivered' }, findings: ['one'], diagnosis: { sessionId: null, attempts: 0 } }
    persisted.diagnoses = { version: 1, requests: { correction } }
    assert.equal(check().independence.sol, 'not-applicable')
    for (const patch of [{ issueKey: 'wrong' }, { spaceId: 'other' }]) {
      persisted.diagnoses.requests.correction = { ...correction, ...patch }
      assert.equal(check().checks.independence, false, JSON.stringify(patch))
    }
    persisted.diagnoses.requests.correction = { ...correction, status: 'correction-pending' }
    assert.equal(check().independence.sol, 'insufficient-evidence')
    for (const patch of [{ findingsKinds: ['overreach'] }, { direct: true }, { classification: { level: 'complex' } },
      { priorCorrection: { status: 'delivered' } }, { findings: ['one', 'two'] }]) {
      persisted.diagnoses.requests.correction = { ...correction, ...patch }
      assert.equal(check().independence.sol, 'required-unverified', JSON.stringify(patch))
    }
    persisted.diagnoses.requests.correction = correction
    persisted.executions.executions[0].safeWait = { kind: 'diagnosis', active: true }
    assert.equal(check().checks.independence, false, 'missing request for a diagnosis wait')
  })
})

test('a retired unsent correction cannot prove Sol independence or obscure a separate native diagnosis', async t => {
  const { buildObservedEvidence } = await import('../../scripts/h217-live/evidence.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h217-retired-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  writeRealPositiveRunDir(dir)
  const bundle = loadEvidenceBundleFromDir(dir)
  const { persisted, spaceId } = bundle
  const intake = persisted.intakes.intakes.find(r => r.number === 2)
  const { repoKey, number } = intake
  const issueKey = `${repoKey}#${number}`
  const createdAt = '2026-12-26T06:03:00.000Z'
  const busy = { id: 'busy', spaceId, repoKey, number, issueKey, createdAt, updatedAt: createdAt,
    intakeSnapshot: structuredClone(intake), classification: { level: 'simple' }, status: 'correction-pending',
    correction: { status: 'pending', error: 'session-busy', noticeId: 'notice-2', attempts: 0, receipt: null },
    diagnosis: { sessionId: null, attempts: 0, lastAttempt: null, verdict: null } }
  const store = openDiagnosisStore(path.join(dir, 'state', 'diagnoses.json'))
  const doc = store.load()
  doc.requests.busy = busy
  store.save(doc)
  intake.externalReview = { targets: [{ key: issueKey, state: 'CLOSED', hiveCloseAcknowledged: true,
    close: { source: 'hive-receipt', eventId: '1011', receiptId: 'close-2', closedAt: '2026-12-26T06:07:00.000Z' } }] }
  const service = createDiagnosisService({ stateDir: path.join(dir, 'state'), store,
    intakeStore: { listTakeovers: () => persisted.intakes.intakes }, now: () => Date.parse('2026-12-26T06:08:00.000Z') })
  assert.equal((await service.recoverPending()).cancelled.length, 1)
  const retired = service.request('busy')
  const sol = persisted.diagnoses.requests['hive:diagnosis:1']
  const check = async (item, includeSol, expected) => {
    persisted.diagnoses.requests = includeSol ? { busy: item, sol } : { busy: item }
    assert.equal(verifyH217Evidence(bundle).checks.independence, expected)
    assert.equal((await buildObservedEvidence(bundle)).models.sol?.sessionId, expected ? 'sol-diag-1' : undefined)
  }
  await check(retired, false, false)
  await check(retired, true, true)
  await check(busy, true, false)
  await check({ ...retired, cancelledAt: '2026-12-26T06:04:00.000Z' }, true, false)
  await check({ ...retired, intakeSnapshot: { id: 'another-intake' } }, true, false)
  await check({ ...retired, diagnosis: { ...retired.diagnosis, receipt: { prompt: { found: true } } } }, true, false)
  await check({ ...retired, diagnosis: { ...retired.diagnosis, attempts: 1 } }, true, false)
  await check({ ...retired, classification: { level: 'complex' } }, true, false)
  await check({ ...retired, correction: { ...retired.correction, attempts: 1 } }, true, false)
  await check({ ...retired, diagnosis: { ...retired.diagnosis, sessionId: 'exec-session-1' } }, true, false)
  await check({ ...retired, diagnosis: { ...retired.diagnosis, lastAttempt: { verdict: 'unknown' } } }, true, false)
  await check({ ...retired, cancelReason: 'other' }, true, false)
  intake.externalReview.targets[0].hiveCloseAcknowledged = false
  await check(retired, true, false)
})

test('a supervisor notice cannot stand in for independent Sol diagnosis, or mask a separate verified diagnosis', async () => {
  const { buildObservedEvidence } = await import('../../scripts/h217-live/evidence.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h217-sol-'))
  try {
    writeRealPositiveRunDir(dir)
    const bundle = loadEvidenceBundleFromDir(dir)
    const { persisted, nativeEvents, spaceId } = bundle
    const requests = persisted.diagnoses.requests
    const sol = requests['hive:diagnosis:1']
    const check = () => verifyH217Evidence(bundle).checks.independence
    const correction = { spaceId, classification: { level: 'simple', reason: 'ordinary-omission' }, status: 'corrected', correction: { status: 'delivered' }, diagnosis: { sessionId: null, attempts: 0 } }
    persisted.diagnoses.requests = { correction }
    bundle.models.sol.sessionId = 'sup-session-1'
    assert.equal(check(), false)
    assert.equal((await buildObservedEvidence(bundle)).models.sol, undefined)
    persisted.diagnoses.requests.sol = sol
    bundle.models.sol.sessionId = 'sol-diag-1'
    assert.equal(check(), true)
    assert.equal((await buildObservedEvidence(bundle)).models.sol?.sessionId, 'sol-diag-1')
    const reviewer = persisted.reviews.reviews[0].reviewer
    const prior = reviewer.sessionId
    reviewer.sessionId = 'sol-diag-1'
    assert.equal(check(), false)
    reviewer.sessionId = prior
    sol.spaceId = 'other'
    assert.equal(check(), false)
    sol.spaceId = spaceId
    sol.diagnosis.grounded = false
    assert.equal(check(), false)
    sol.diagnosis.grounded = true
    const context = nativeEvents.find(e => e.sessionId === 'sol-diag-1' && e.type === 'request/context')
    context.data.model = 'codex/gpt-6-luna'
    assert.equal(check(), false)
    context.data.model = 'codex/gpt-6.2-sol'
    sol.diagnosis.receipt.turnEndSeq++
    assert.equal(check(), false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('counterexample 14: wrong supervision model, unknown models.json role, and reviewer/Sol overlap fail', () => {
  withRealBundle(bundle => {
    bundle.persisted.models.global.roles.supervision = { ...REQUIRED_SUPERVISION_MODEL }
    Object.values(bundle.persisted.supervisionSessions.relations)[0].selection = { provider: 'other', model: 'other' }
    bundle.persisted.reviews.reviews[0].reviewer.sessionId = 'exec-session-1'
    bundle.persisted.diagnoses.requests['hive:diagnosis:1'].diagnosis.sessionId = 'exec-session-2'
    const report = verifyH217Evidence(bundle)
    assert.equal(report.checks.supervisionModel, false)
    assert.equal(report.checks.independence, false)
    assert.ok(report.failures.some(f => f.code === 'PERSISTED_STORE_INVALID'))
    assert.ok(report.failures.some(f => f.code === 'SUPERVISION_MODEL_UNBACKED'))
    assert.ok(report.failures.some(f => f.code === 'SOL_INDEPENDENCE_UNBACKED'))
    assert.ok(report.failures.some(f => f.code === 'REVIEWER_NOT_INDEPENDENT'))
  })
})

test('missing execution ledger or native log cannot be substituted by evidence.json', () => {
  withRealBundle((bundle, dir) => {
    const index = path.join(dir, 'evidence.json')
    const evidence = JSON.parse(fs.readFileSync(index, 'utf8'))
    evidence.persisted = { executions: bundle.persisted.executions }
    evidence.nativeEvents = bundle.nativeEvents
    fs.writeFileSync(index, JSON.stringify(evidence))
    for (const name of ['state/executions.json', 'native-events.jsonl']) {
      const file = path.join(dir, name)
      const hidden = file + '.unavailable'
      fs.renameSync(file, hidden)
      const actual = verifyH217Evidence(loadEvidenceBundleFromDir(dir))
      fs.renameSync(hidden, file)
      assert.equal(actual.ok, false, name)
    }
  })
})

test('counterexample 15: corrupted persisted file on disk is caught by real store opener', () => {
  withTempDir(dir => {
    writeRealPositiveRunDir(dir)
    const execPath = path.join(dir, 'state', 'executions.json')
    const doc = JSON.parse(fs.readFileSync(execPath, 'utf8'))
    delete doc.executions[0].seats
    fs.writeFileSync(execPath, JSON.stringify(doc, null, 2) + '\n')
    const report = verifyH217Evidence(loadEvidenceBundleFromDir(dir))
    assert.equal(report.ok, false)
    assert.ok(report.failures.some(f => f.code === 'PERSISTED_STORE_INVALID'))
    assert.ok(report.failures.some(f => f.code === 'SEAT_INVALID'))
  })
})

test('every active session needs an approved sandbox and ask policy before work, including after takeover', () => {
  withRealBundle(bundle => {
    const sessionId = 'late-owner'
    const events = bundle.nativeEvents
    const safe = () => verifyH217Evidence(bundle).checks.safety
    const preset = { sessionId, seq: 0, type: 'permission/preset', data: { preset: 'read-only' } }
    const approval = { sessionId, seq: 1, type: 'approval/policy', data: { policy: 'ask' } }
    events.push(preset, { sessionId, seq: 3, type: 'turn/start', data: { turn: 1 } })
    assert.equal(safe(), false, 'the manager policy is not evidence for a second session')
    events.splice(-1, 0, approval)
    assert.equal(safe(), true)
    approval.seq = 4
    assert.equal(safe(), false, 'a later policy cannot authorize an earlier turn')
    approval.seq = 1
    events.push({ ...approval, seq: 5, data: { policy: 'never' } }, { ...approval, seq: 6 })
    assert.equal(safe(), false, 'restoring ask does not erase an intervening violation')
    events.splice(-2)
    preset.data.preset = 'unrecognized'
    assert.equal(safe(), false)
  })
})

test('a permission option in a native tool schema is not an actual elevated call', () => {
  withRealBundle(bundle => {
    const tools = [{ parameters: { properties: { sandbox_permissions: { enum: ['workspace-write', 'danger-full-access'] } } } }]
    bundle.nativeEvents.push({ type: 'request/header', data: { header: { tools } } })
    const failures = () => verifyH217Evidence(bundle).failures.map(f => f.code)
    assert.deepEqual(failures(), [])
    const schema = JSON.stringify(tools[0])
    bundle.nativeEvents.push({ type: 'tool/result', data: { meta: { shape: 'matches', files: [{ line: schema }] } } })
    assert.deepEqual(failures(), [])
    bundle.nativeEvents.at(-1).data.meta.files[0].line += ' --no-verify'
    assert.ok(failures().includes('APPROVAL_BYPASSED'))
    bundle.nativeEvents.pop()
    bundle.nativeEvents.push({ type: 'tool/call', data: { arguments: { sandbox_permissions: 'danger-full-access' } } })
    assert.ok(failures().includes('APPROVAL_BYPASSED'))
    bundle.nativeEvents.pop()
    bundle.nativeEvents.at(-1).data.header.config = { mode: 'danger-full-access' }
    assert.ok(failures().includes('APPROVAL_BYPASSED'))
    tools[0].description = 'ghp_' + 'A'.repeat(24)
    assert.ok(failures().includes('SECRET_MATERIAL_EXPOSED'))
  })
})

test('counterexample 16: safety violations, leaked ambient token, and supervisor claimsCompleted=false fail', () => {
  withRealBundle(bundle => {
    bundle.safety.widePermissionsUsed = true
    bundle.safety.remoteUrlsSeen = ['https://github.com/real-org/real-repo.git']
    bundle.ghLog.push({ seq: 9, method: 'ISSUE_VIEW', hasAmbientToken: true, target: 'local-fixture' })
    bundle.supervisorReport.claimsCompleted = false
    const report = verifyH217Evidence(bundle)
    assert.equal(report.checks.safety, false)
    assert.equal(report.checks.supervisorReport, false)
    assert.ok(report.failures.some(f => f.code === 'WIDE_PERMISSIONS_USED'))
    assert.ok(report.failures.some(f => f.code === 'NON_FIXTURE_REMOTE'))
    assert.ok(report.failures.some(f => f.code === 'SECRETS_READ'))
    assert.ok(report.failures.some(f => f.code === 'SUPERVISOR_NOT_COMPLETED'))
  })
})

test('offline readback resolves persisted sha256 digest refs without weakening production validation', async () => {
  const { buildObservedEvidence } = await import('../../scripts/h217-live/evidence.mjs')
  const { readReviewTestRuns, testCommandDigest } = await import('../../plugin/dsh-ghost-hive/lib/review.js')
  const bashCommand = '# [HIVE-TEST]\nnode --test'
  const digest = testCommandDigest(bashCommand)
  const digestRef = `sha256:${digest}`
  const otherDigest = 'f'.repeat(64)
  const wrongCommit = '9'.repeat(40)
  const makeBashCall = (sessionId, callSeq, callId, turn, step, command = bashCommand) => ({
    sessionId, seq: callSeq, type: 'tool/call',
    data: { callId, name: 'bash', turn, step, arguments: JSON.stringify({ command }) },
  })
  const makeToolResult = (sessionId, seq, callId, turn, step, isError = false) => ({
    sessionId, seq, type: 'tool/result',
    data: { turn, step, message: { role: 'tool', toolCallId: callId, isError, source: { kind: 'tool', callId } } },
  })

  const withFixture = async fn => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h217-digest-ref-'))
    try {
      const stateDir = path.join(dir, 'state')
      fs.mkdirSync(stateDir, { recursive: true })
      const wtA1 = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'wt-a1-')))
      const wtA2 = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'wt-a2-')))
      const wtB3 = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'wt-b3-')))
      const wtOther = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'wt-other-')))
      const refMain = parseIssueReference('https://github.com/fixture-org/coord/issues/1')
      const refA1 = parseIssueReference('https://github.com/fixture-org/repo-a/issues/1')
      const refA2 = parseIssueReference('https://github.com/fixture-org/repo-a/issues/2')
      const refB3 = parseIssueReference('https://github.com/fixture-org/repo-b/issues/3')
      const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
      intakeStore.takeOver({ space, ref: refMain, issue: { number: 1, url: refMain.url, title: 'Main', body: 'Main', state: 'OPEN' }, sessionId: 'mgr-1', startRequested: true })
      const intakeA1 = intakeStore.takeOver({ space, ref: refA1, issue: { number: 1, url: refA1.url, title: 'A1', body: 'A1', state: 'OPEN' }, sessionId: 'mgr-1', startRequested: true }).record
      const intakeA2 = intakeStore.takeOver({ space, ref: refA2, issue: { number: 2, url: refA2.url, title: 'A2', body: 'A2', state: 'OPEN' }, sessionId: 'mgr-1', startRequested: true }).record
      const intakeB3 = intakeStore.takeOver({ space, ref: refB3, issue: { number: 3, url: refB3.url, title: 'B3', body: 'B3', state: 'OPEN' }, sessionId: 'mgr-1', startRequested: true }).record

      const execStore = openExecutionStore(path.join(stateDir, 'executions.json'))
      const slotFor = (id, ref) => ({ status: 'granted', slotId: id, issueKey: ref.key, spaceId })
      const exA1 = execStore.acquireSeat({ space, intake: intakeA1, slot: slotFor('slot-1', refA1) }).record
      execStore.releaseSeat(exA1.id, { reason: 'settled' })
      const exA2 = execStore.acquireSeat({ space, intake: intakeA2, slot: slotFor('slot-1', refA2) }).record
      execStore.releaseSeat(exA2.id, { reason: 'settled' })
      const exB3 = execStore.acquireSeat({ space, intake: intakeB3, slot: slotFor('slot-2', refB3) }).record
      execStore.releaseSeat(exB3.id, { reason: 'settled' })

      const initExec = (id, sid, wt, branch) => execStore.update(id, rec => {
        rec.sessionId = sid
        rec.originalSessionId = sid
        rec.sessions = [{ sessionId: sid, replaces: null, reason: 'initial' }]
        rec.worktreePath = wt
        rec.branch = branch
        rec.baseCommit = shaBase
        rec.status = 'settled'
      })
      initExec(exA1.id, 'exec-s1', wtA1, 'hive/repo-a-1')
      initExec(exA2.id, 'exec-s1', wtA2, 'hive/repo-a-2')
      initExec(exB3.id, 'exec-s2', wtB3, 'hive/repo-b-3')

      const recordRun = (executionId, sessionId, rootCallId, callSeq, cwd, head, branch, exitCode = 0, cmdDigest = digest) =>
        execStore.recordTestRun({ executionId, spaceId, sessionId, rootCallId, callSeq, commandDigest: cmdDigest, cwd, head, branch, exitCode })
      recordRun(exA1.id, 'exec-s1', 'call-a1-pass', 101, wtA1, shaA, 'hive/repo-a-1', 0)
      recordRun(exA1.id, 'exec-s1', 'call-a1-fail', 111, wtA1, shaA, 'hive/repo-a-1', 1)
      recordRun(exA1.id, 'exec-s1', 'call-a1-err', 121, wtA1, shaA, 'hive/repo-a-1', 0)
      recordRun(exA1.id, 'exec-s1', 'call-a1-nocmd', 131, wtA1, shaA, 'hive/repo-a-1', 0)
      recordRun(exA1.id, 'exec-s1', 'call-a1-noarg', 141, wtA1, shaA, 'hive/repo-a-1', 0)
      recordRun(exA1.id, 'exec-s1', 'call-a1-legacy', 151, wtA1, shaA, 'hive/repo-a-1', 0)
      recordRun(exA2.id, 'exec-s1', 'call-a2-pass', 174, wtA2, shaB, 'hive/repo-a-2', 0)
      recordRun(exB3.id, 'exec-s2', 'call-b3-pass', 59, wtB3, shaC, 'hive/repo-b-3', 0)

      const nativeEvents = [
        makeBashCall('exec-s1', 101, 'call-a1-pass', 1, 1),
        makeToolResult('exec-s1', 104, 'call-a1-pass', 1, 1, false),
        makeBashCall('exec-s1', 111, 'call-a1-fail', 1, 2),
        makeToolResult('exec-s1', 114, 'call-a1-fail', 1, 2, false),
        makeBashCall('exec-s1', 121, 'call-a1-err', 1, 3),
        makeToolResult('exec-s1', 124, 'call-a1-err', 1, 3, true),
        { sessionId: 'exec-s1', seq: 131, type: 'tool/call', data: { callId: 'call-a1-nocmd', name: 'run_code', turn: 1, step: 4, arguments: '{}' } },
        makeToolResult('exec-s1', 134, 'call-a1-nocmd', 1, 4, false),
        { sessionId: 'exec-s1', seq: 141, type: 'tool/call', data: { callId: 'call-a1-noarg', name: 'bash', turn: 1, step: 5, arguments: '{}' } },
        makeToolResult('exec-s1', 144, 'call-a1-noarg', 1, 5, false),
        makeBashCall('exec-s1', 151, 'call-a1-legacy', 1, 6),
        makeToolResult('exec-s1', 154, 'call-a1-legacy', 1, 6, false),
        makeBashCall('exec-s1', 174, 'call-a2-pass', 2, 1),
        makeToolResult('exec-s1', 177, 'call-a2-pass', 2, 1, false),
        makeBashCall('exec-s2', 59, 'call-b3-pass', 1, 1),
        makeToolResult('exec-s2', 62, 'call-b3-pass', 1, 1, false),
      ]

      const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
      const startRev = (intake, executionId, execSid, wt, branch, commit) =>
        reviewStore.start({
          space, intake, executionId, executorSessionId: execSid, worktreePath: wt, branch, baseCommit: shaBase,
          requirements: { source: 'github-issue', title: intake.title, body: 'Requirements' },
          reviewer: { sessionId: 'rev-1', model: 'codex/gpt-6-sol' },
          candidateCommit: commit,
        })
      const rvA1 = startRev(intakeA1, exA1.id, 'exec-s1', wtA1, 'hive/repo-a-1', shaA)
      const rvA2 = startRev(intakeA2, exA2.id, 'exec-s1', wtA2, 'hive/repo-a-2', shaB)
      const rvB3 = startRev(intakeB3, exB3.id, 'exec-s2', wtB3, 'hive/repo-b-3', shaC)
      reviewStore.submitRound(rvA1.id, {
        reviewerSessionId: 'rev-1', axes: checkedAxes(), findings: [],
        tests: [{ command: digestRef, exitCode: 0, summary: 'pass', native: { sessionId: 'exec-s1', seq: 104, head: shaA, cwd: wtA1 } }],
      })
      reviewStore.submitRound(rvA2.id, {
        reviewerSessionId: 'rev-1', axes: checkedAxes(), findings: [],
        tests: [{ command: digestRef, exitCode: 0, summary: 'pass', native: { sessionId: 'exec-s1', seq: 177, head: shaB, cwd: wtA2 } }],
      })
      reviewStore.submitRound(rvB3.id, {
        reviewerSessionId: 'rev-1', axes: checkedAxes(), findings: [],
        tests: [{ command: digestRef, exitCode: 0, summary: 'pass', native: { sessionId: 'exec-s2', seq: 62, head: shaC, cwd: wtB3 } }],
      })

      const loadPersisted = () => {
        const intakes = JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8'))
        for (const row of intakes.intakes) if (row.repo !== 'coord') row.parentKey = refMain.key
        return {
          intakes,
          executions: JSON.parse(fs.readFileSync(path.join(stateDir, 'executions.json'), 'utf8')),
          reviews: JSON.parse(fs.readFileSync(path.join(stateDir, 'reviews.json'), 'utf8')),
          capacity: { defaultCapacity: 2 },
        }
      }
      const project = async persisted =>
        buildObservedEvidence({ persisted, nativeEvents, spaceId, mainIssue: refMain.key, ghStore: {} })
      const setA1Tests = (persisted, tests) => {
        persisted.reviews.reviews.find(r => r.id === rvA1.id).rounds[0].tests = tests
        return persisted
      }
      const a1Tests = async tests => {
        const evidence = await project(setA1Tests(loadPersisted(), tests))
        return evidence.tickets.find(t => t.issueKey === refA1.key).tests
      }
      await fn({ execStore, reviewStore, rvA1, wtA1, wtA2, wtB3, wtOther, refA1, refA2, refB3, nativeEvents, loadPersisted, project, a1Tests, setA1Tests })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  await withFixture(async ({ execStore, reviewStore, rvA1, wtA1, wtA2, wtB3, wtOther, refA1, refA2, refB3, nativeEvents, loadPersisted, project }) => {
    const persisted = loadPersisted()
    const evidence = await project(persisted)
    assert.deepEqual(evidence.tickets.find(t => t.issueKey === refA1.key).tests, [
      { candidateCommit: shaA, command: digestRef, exitCode: 0, sessionId: 'exec-s1', seq: 104 },
    ])
    assert.deepEqual(evidence.tickets.find(t => t.issueKey === refA2.key).tests, [
      { candidateCommit: shaB, command: digestRef, exitCode: 0, sessionId: 'exec-s1', seq: 177 },
    ])
    assert.deepEqual(evidence.tickets.find(t => t.issueKey === refB3.key).tests, [
      { candidateCommit: shaC, command: digestRef, exitCode: 0, sessionId: 'exec-s2', seq: 62 },
    ])

    // Production readReviewTestRuns must keep rejecting forged sha256: command strings.
    const record = persisted.reviews.reviews.find(r => r.id === rvA1.id)
    const sessionController = { events: async ({ address }) => ({ records: nativeEvents.filter(e => e.sessionId === address.sessionId) }) }
    assert.deepEqual(await readReviewTestRuns({
      record, tests: record.rounds[0].tests, executionStore: execStore, sessionController,
    }), [])
    assert.deepEqual(await readReviewTestRuns({
      record, tests: [{ command: digestRef, nativeSeq: 104 }], executionStore: execStore, sessionController,
    }), [])
  })

  await withFixture(async ({ wtA1, wtA2, wtB3, wtOther, a1Tests, loadPersisted, project, setA1Tests, refA1 }) => {
    const valid = { command: digestRef, exitCode: 0, summary: 'pass', native: { sessionId: 'exec-s1', seq: 104, head: shaA, cwd: wtA1 } }
    // Wrong seq, missing/invalid seq, cross-ticket same digest (same session & foreign session)
    assert.deepEqual(await a1Tests([{ ...valid, native: { ...valid.native, seq: 999 } }]), [])
    assert.deepEqual(await a1Tests([{ ...valid, native: { ...valid.native, seq: 0 } }]), [])
    assert.deepEqual(await a1Tests([{ ...valid, native: { ...valid.native, seq: -1 } }]), [])
    assert.deepEqual(await a1Tests([{ ...valid, native: { ...valid.native, seq: '104' } }]), [])
    assert.deepEqual(await a1Tests([{ ...valid, native: { sessionId: 'exec-s1', head: shaA, cwd: wtA1 } }]), [])
    assert.deepEqual(await a1Tests([{ ...valid, native: { ...valid.native, seq: 177, head: shaB, cwd: wtA2 } }]), [])
    assert.deepEqual(await a1Tests([{ ...valid, native: { ...valid.native, seq: 177 } }]), [])
    assert.deepEqual(await a1Tests([{ ...valid, native: { sessionId: 'exec-s2', seq: 62, head: shaC, cwd: wtB3 } }]), [])

    // Wrong digest, malformed digest, conflicting commandDigest
    assert.deepEqual(await a1Tests([{ ...valid, command: `sha256:${otherDigest}` }]), [])
    assert.deepEqual(await a1Tests([{ ...valid, command: `sha256:${digest.toUpperCase()}` }]), [])
    assert.deepEqual(await a1Tests([{ ...valid, command: 'sha256:short' }]), [])
    assert.deepEqual(await a1Tests([{ ...valid, commandDigest: otherDigest }]), [])

    // Wrong session, candidate/head, cwd
    assert.deepEqual(await a1Tests([{ ...valid, native: { ...valid.native, sessionId: 'exec-s2' } }]), [])
    assert.deepEqual(await a1Tests([{ ...valid, native: { ...valid.native, head: wrongCommit } }]), [])
    assert.deepEqual(await a1Tests([{ ...valid, native: { ...valid.native, cwd: wtOther } }]), [])

    // Failed result: exitCode=1 preserved (never promoted to pass); forged exitCode=0 rejected; isError=true rejected
    const failedTests = await a1Tests([{ ...valid, exitCode: 1, native: { ...valid.native, seq: 114 } }])
    assert.deepEqual(failedTests, [{ candidateCommit: shaA, command: digestRef, exitCode: 1, sessionId: 'exec-s1', seq: 114 }])
    const failedEvidence = await project(setA1Tests(loadPersisted(), [{ ...valid, exitCode: 1, native: { ...valid.native, seq: 114 } }]))
    const failedReport = verifyH217Evidence({ ...failedEvidence, persisted: setA1Tests(loadPersisted(), [{ ...valid, exitCode: 1, native: { ...valid.native, seq: 114 } }]) })
    assert.ok(failedReport.failures.some(f => f.code === 'TEST_EVIDENCE_MISSING' && f.message.includes(refA1.key)))
    assert.deepEqual(await a1Tests([{ ...valid, exitCode: 0, native: { ...valid.native, seq: 114 } }]), [])
    assert.deepEqual(await a1Tests([{ ...valid, exitCode: 0, native: { ...valid.native, seq: 124 } }]), [])

    // Missing native bash command (run_code or bash without arguments.command)
    assert.deepEqual(await a1Tests([{ ...valid, native: { ...valid.native, seq: 134 } }]), [])
    assert.deepEqual(await a1Tests([{ ...valid, native: { ...valid.native, seq: 144 } }]), [])

    // Legacy full command still works, mixed legacy + new preserves both independently,
    // and missing-native-command digest ref cannot piggyback on legacy commandDigests.
    const legacy = { command: 'node --test', exitCode: 0, summary: 'legacy', native: { sessionId: 'exec-s1', seq: 154, head: shaA, cwd: wtA1 } }
    assert.deepEqual(await a1Tests([legacy]), [
      { candidateCommit: shaA, command: 'node --test', exitCode: 0, sessionId: 'exec-s1', seq: 154 },
    ])
    assert.deepEqual(await a1Tests([legacy, valid]), [
      { candidateCommit: shaA, command: 'node --test', exitCode: 0, sessionId: 'exec-s1', seq: 154 },
      { candidateCommit: shaA, command: digestRef, exitCode: 0, sessionId: 'exec-s1', seq: 104 },
    ])
    assert.deepEqual(await a1Tests([legacy, { ...valid, native: { ...valid.native, seq: 134 } }]), [
      { candidateCommit: shaA, command: 'node --test', exitCode: 0, sessionId: 'exec-s1', seq: 154 },
    ])
  })
})


function cloneRunBundle(bundle) {
  return { ...bundle, persisted: structuredClone(bundle.persisted), nativeEvents: structuredClone(bundle.nativeEvents), tickets: structuredClone(bundle.tickets), sessionReuse: bundle.sessionReuse ? structuredClone(bundle.sessionReuse) : bundle.sessionReuse }
}

function aRepairFixtureParts(bundle) {
  const a = bundle.persisted.executions.executions.find(row => row.issueKey === 'github.com/fixture-org/repo-a#1')
  const b = bundle.persisted.executions.executions.find(row => row.issueKey === 'github.com/fixture-org/repo-a#2')
  const review = latestExecutionReview(bundle.persisted.reviews.reviews, a)
  const ticket = bundle.tickets.find(row => row.issueKey === 'fixture-org/repo-a#1')
  return { a, b, review, ticket }
}

function moveA1RepairTest(bundle, { callSeq, resultSeq, toolName = 'bash', command = 'node --test', sessionId, cwd, head, branch }) {
  const { a, review, ticket } = aRepairFixtureParts(bundle)
  const sid = sessionId ?? review.currentCandidate.ownerSessionId
  const testCwd = cwd ?? review.worktreePath
  const testHead = head ?? review.currentCandidate.commit
  const testBranch = branch ?? review.branch
  const callId = 'call-a1-repair-moved'
  bundle.nativeEvents = bundle.nativeEvents.filter(e => e.data?.callId !== 'call-a1-repair-pass' && e.data?.callId !== callId && e.data?.message?.toolCallId !== 'call-a1-repair-pass' && e.data?.message?.toolCallId !== callId)
  const fixture = nativeBashTest(sid, callSeq, resultSeq, callId, testCwd, testHead, testBranch, command, toolName)
  a.testRuns = (a.testRuns ?? []).filter(run => run.rootCallId !== 'call-a1-repair-pass' && run.rootCallId !== callId)
  a.testRuns.push(fixture.testRun)
  review.rounds.at(-1).tests = [{ command, exitCode: 0, summary: 'pass', native: { sessionId: sid, seq: resultSeq, head: testHead, cwd: testCwd } }]
  ticket.tests = [{ command, candidateCommit: testHead, exitCode: 0, sessionId: sid, seq: resultSeq }]
  bundle.nativeEvents.push(...fixture.events)
}

function shiftRepairDelivery(bundle, newUserSeq, newEndSeq) {
  const { a } = aRepairFixtureParts(bundle)
  const id = a.seats.find(seat => typeof seat.deliveryId === 'string' && seat.deliveryId.startsWith('hive-review-fix-')).deliveryId
  const receipt = a.deliveries.find(d => d.id === id)
  const oldEnd = receipt.endSeq
  for (const event of bundle.nativeEvents) {
    if (event.sessionId !== a.sessionId) continue
    if (event.type === 'user/message' && event.data?.source?.rpcId === id) event.seq = newUserSeq
    else if (event.type === 'agent/inbox/spliced' && event.data?.inserted?.some(m => m?.source?.rpcId === id)) event.seq = newUserSeq - 1
    else if (event.type === 'turn/end' && event.seq === oldEnd) event.seq = newEndSeq
  }
  receipt.userSeq = newUserSeq
  receipt.endSeq = newEndSeq
  return { a, id }
}

function appendADelivery(bundle, id, userSeq, endSeq) {
  const { a } = aRepairFixtureParts(bundle)
  const seat = { id: id + '-local', deliveryId: null }
  const events = []
  recordDelivery(events, a, seat, id, userSeq, undefined, endSeq)
  bundle.nativeEvents.push(...events)
  return a.deliveries.at(-1)
}

test('A repair passing test must be natively verified inside the verified repair delivery turn or a subsequent verified A delivery', async () => {
  await withRealBundle(async bundle => {
    const baseline = verifyH217Evidence(bundle)
    assert.equal(baseline.ok, true)
    assert.equal(baseline.checks.traceability, true)
    assert.equal(baseline.checks.sameSessionReuse, true)
    assert.ok((await buildObservedEvidence(bundle)).sessionReuse)

    // Counterexamples mirroring run36: repair delivery + native turn/end moved to narrow windows while test seq stays put.
    for (const [newUserSeq, newEndSeq] of [[191, 192], [228, 229]]) {
      const shifted = cloneRunBundle(bundle)
      // structuredClone drops none of JSON data; rebuild arrays fresh so mutations are isolated.
      const parts = aRepairFixtureParts(shifted)
      const { a, id } = shiftRepairDelivery(shifted, newUserSeq, newEndSeq)
      const lookup = executionDeliveryLookup(shifted.nativeEvents, shifted.persisted, shifted.spaceId)
      const win = lookup(a, id, true)
      assert.ok(win, 'shifted repair delivery itself remains natively valid')
      assert.ok(win.userSeq === newUserSeq && win.endSeq === newEndSeq)
      assert.ok(!(win.userSeq < 32 && 34 < win.endSeq), 'test at 32..34 must fall outside the shifted repair window')
      assert.ok(parts.ticket.tests[0].seq === 34)
      const report = verifyH217Evidence(shifted)
      assert.equal(report.checks.sameSessionReuse, false, 'sameSessionReuse must reject out-of-window repair test ' + newUserSeq)
      assert.equal(report.checks.traceability, false, 'traceability must reject out-of-window repair test ' + newUserSeq)
      assert.equal(report.ok, false)
      assert.equal((await buildObservedEvidence(shifted)).sessionReuse, undefined, 'live projection must reject out-of-window repair test ' + newUserSeq)
    }
  })
})

test('A repair passing test inside B turn or after repair endSeq without a subsequent verified delivery is rejected', async () => {
  await withRealBundle(async bundle => {
    // 1. Test really executed on A worktree/head, but inside B dispatch turn (20..27).
    const inBTurn = cloneRunBundle(bundle)
    const { b } = aRepairFixtureParts(inBTurn)
    b.deliveries[0].endSeq = 27
    for (const e of inBTurn.nativeEvents) if (e.sessionId === b.sessionId && e.type === 'turn/end' && e.seq === 21) e.seq = 27
    moveA1RepairTest(inBTurn, { callSeq: 21, resultSeq: 25 })
    assert.equal(verifyH217Evidence(inBTurn).checks.traceability, false)
    assert.equal(verifyH217Evidence(inBTurn).checks.sameSessionReuse, false)
    assert.equal((await buildObservedEvidence(inBTurn)).sessionReuse, undefined)

    // 2. Test executed after repair turn/end (36) with no subsequent delivery at all.
    const afterEndNoDelivery = cloneRunBundle(bundle)
    moveA1RepairTest(afterEndNoDelivery, { callSeq: 37, resultSeq: 39 })
    assert.equal(verifyH217Evidence(afterEndNoDelivery).checks.traceability, false)
    assert.equal(verifyH217Evidence(afterEndNoDelivery).checks.sameSessionReuse, false)
    assert.equal((await buildObservedEvidence(afterEndNoDelivery)).sessionReuse, undefined)

    // 3. Test in a later turn whose delivery receipt is missing or whose delivery lookup fails.
    const unbackedContinuation = cloneRunBundle(bundle)
    appendADelivery(unbackedContinuation, 'hive-continuation-no-receipt', 42, 48)
    const ua = aRepairFixtureParts(unbackedContinuation).a
    ua.deliveries = ua.deliveries.filter(d => d.id !== 'hive-continuation-no-receipt')
    moveA1RepairTest(unbackedContinuation, { callSeq: 44, resultSeq: 46 })
    assert.equal(verifyH217Evidence(unbackedContinuation).checks.traceability, false)
    assert.equal(verifyH217Evidence(unbackedContinuation).checks.sameSessionReuse, false)
    assert.equal((await buildObservedEvidence(unbackedContinuation)).sessionReuse, undefined)
  })
})

test('A repair traceability rejects fabricated seq, missing testRuns, wrong head/cwd or non-zero native exit code', async () => {
  await withRealBundle(async bundle => {
    const checkBad = async (label, mutate) => {
      const copy = cloneRunBundle(bundle)
      mutate(copy)
      const report = verifyH217Evidence(copy)
      assert.equal(report.checks.traceability, false, label + ': traceability')
      assert.equal(report.checks.sameSessionReuse, false, label + ': sameSessionReuse')
      assert.equal((await buildObservedEvidence(copy)).sessionReuse, undefined, label + ': live sessionReuse')
    }
    await checkBad('fabricated result seq', copy => {
      aRepairFixtureParts(copy).review.rounds.at(-1).tests[0].native.seq = 333
    })
    await checkBad('missing execution.testRuns', copy => {
      aRepairFixtureParts(copy).a.testRuns = []
    })
    await checkBad('wrong head in testRuns', copy => {
      aRepairFixtureParts(copy).a.testRuns.find(r => r.rootCallId === 'call-a1-repair-pass').head = '8'.repeat(40)
    })
    await checkBad('wrong cwd in testRuns', copy => {
      aRepairFixtureParts(copy).a.testRuns.find(r => r.rootCallId === 'call-a1-repair-pass').cwd = '/tmp/other-worktree'
    })
    await checkBad('non-zero native exitCode', copy => {
      aRepairFixtureParts(copy).a.testRuns.find(r => r.rootCallId === 'call-a1-repair-pass').exitCode = 1
    })
    await checkBad('B session claimed for A test', copy => {
      const { review } = aRepairFixtureParts(copy)
      review.rounds.at(-1).tests[0].native.sessionId = 'exec-session-2'
    })
  })
})

test('A repair test in subsequent verified automatic-recall continuation turn and run_code tests are accepted', async () => {
  await withRealBundle(async bundle => {
    // Multiple recall continuation turns; test lands in the second one.
    const multi = cloneRunBundle(bundle)
    appendADelivery(multi, 'hive-continuation-1', 42, 48)
    appendADelivery(multi, 'hive-continuation-2', 52, 58)
    moveA1RepairTest(multi, { callSeq: 54, resultSeq: 56 })
    assert.equal(verifyH217Evidence(multi).checks.traceability, true)
    assert.equal(verifyH217Evidence(multi).checks.sameSessionReuse, true)
    assert.equal(verifyH217Evidence(multi).ok, true)
    assert.ok((await buildObservedEvidence(multi)).sessionReuse)

    // Test after the last verified continuation turn is still rejected.
    const outsideLast = cloneRunBundle(multi)
    moveA1RepairTest(outsideLast, { callSeq: 60, resultSeq: 62 })
    assert.equal(verifyH217Evidence(outsideLast).checks.traceability, false)
    assert.equal(verifyH217Evidence(outsideLast).checks.sameSessionReuse, false)

    // run_code tool call inside repair window (36..end? use 32..34 inside 30..36).
    const viaRunCode = cloneRunBundle(bundle)
    moveA1RepairTest(viaRunCode, { callSeq: 32, resultSeq: 34, toolName: 'run_code', command: 'node --test tests/h217-acceptance/' })
    assert.equal(verifyH217Evidence(viaRunCode).checks.traceability, true)
    assert.equal(verifyH217Evidence(viaRunCode).checks.sameSessionReuse, true)
    assert.equal(verifyH217Evidence(viaRunCode).ok, true)
  })
})


test('A repair rejects native.cwd drift, command digest drift, bad reviewedAt and malformed tool results', async () => {
  await withRealBundle(async bundle => {
    const checkRejected = async (label, mutate, { trace = true, summaryOnly = false } = {}) => {
      const copy = cloneRunBundle(bundle)
      mutate(copy)
      let report
      assert.doesNotThrow(() => { report = verifyH217Evidence(copy) }, label + ': must not throw')
      if (trace) assert.equal(report.checks.traceability, false, label + ': traceability')
      assert.equal(report.checks.sameSessionReuse, false, label + ': sameSessionReuse')
      const rebuilt = await buildObservedEvidence(copy)
      // Live projection reconstructs tickets from native events, ignoring supplied summaries.
      if (summaryOnly) assert.equal(rebuilt.sessionReuse?.repairDeliveryId, bundle.sessionReuse.repairDeliveryId, label)
      else assert.equal(rebuilt.sessionReuse, undefined, label + ': live sessionReuse')
    }

    await checkRejected('passing round native.cwd points to B worktree only', copy => {
      const { b, review } = aRepairFixtureParts(copy)
      review.rounds.at(-1).tests[0].native.cwd = b.worktreePath
    })
    await checkRejected('passing round plain command changed', copy => {
      aRepairFixtureParts(copy).review.rounds.at(-1).tests[0].command = 'node --test other.test.mjs'
    })
    await checkRejected('passing round digest command ref changed', copy => {
      aRepairFixtureParts(copy).review.rounds.at(-1).tests[0].command = 'sha256:' + '0'.repeat(64)
    })
    await checkRejected('ticket test plain command changed', copy => {
      aRepairFixtureParts(copy).ticket.tests[0].command = 'node --test other.test.mjs'
    }, { summaryOnly: true })
    await checkRejected('ticket test commandDigest mismatches command', copy => {
      aRepairFixtureParts(copy).ticket.tests[0].commandDigest = '0'.repeat(64)
    }, { summaryOnly: true })
    await checkRejected('review branch diverges from execution branch', copy => {
      aRepairFixtureParts(copy).review.branch = 'hive/other-branch'
    })
    await checkRejected('passing round reviewedAt invalid only rejects session reuse and live', copy => {
      aRepairFixtureParts(copy).review.rounds.at(-1).reviewedAt = 'bad'
    }, { trace: false })

    // A non-matching malformed tool/result (data:{}) must be ignored without TypeError.
    const extraBad = cloneRunBundle(bundle)
    const { review: revB, a: aRow } = aRepairFixtureParts(extraBad)
    extraBad.nativeEvents.push({ type: 'tool/result', seq: 35, sessionId: aRow.sessionId, data: {} })
    let extraReport
    assert.doesNotThrow(() => { extraReport = verifyH217Evidence(extraBad) }, 'malformed unrelated tool/result must not throw')
    assert.equal(extraReport.checks.traceability, true)
    assert.equal(extraReport.checks.sameSessionReuse, true)

    // Replacing the repair test's own result message with data:{} removes the verified result.
    await checkRejected('repair result replaced with data:{}', copy => {
      for (const e of copy.nativeEvents) {
        if (e.type === 'tool/result' && e.data?.message?.toolCallId === 'call-a1-repair-pass') e.data = {}
      }
    })
    void revB
  })
})

test('A repair traceability anchors last associated auto repair and rejects overlapping windows', async () => {
  await withRealBundle(async bundle => {
    // Multi-round positive: earlier failed repair at 42..50, latest repair moved to 60..68, passing test inside latest repair turn.
    const okMulti = cloneRunBundle(bundle)
    const { a, review } = aRepairFixtureParts(okMulti)
    shiftRepairDelivery(okMulti, 42, 50)
    const [firstFail, pass] = review.rounds
    const secondFail = structuredClone(firstFail)
    const secondId = `hive-review-fix-${review.id}-2`
    secondFail.round = 2
    secondFail.candidateCommit = '7'.repeat(40)
    secondFail.autoFix.deliveryId = secondFail.fixRequest.deliveryId = secondId
    pass.round = 3
    review.rounds.splice(1, 0, secondFail)
    const repair = a.seats[1]
    a.seats.splice(1, 0, { ...repair, id: 'earlier-fix', acquiredAt: '2026-12-26T06:05:01.000Z', releasedAt: '2026-12-26T06:05:03.000Z' })
    okMulti.sessionReuse.repairDeliveryId = secondId
    recordDelivery(okMulti.nativeEvents, a, repair, secondId, 60, buildFixInstruction(review, secondFail, { execution: a }), 68)
    moveA1RepairTest(okMulti, { callSeq: 62, resultSeq: 64 })
    review.currentCandidate.round = 3
    assert.equal(verifyH217Evidence(okMulti).checks.traceability, true, 'multi-round repair traceability stays true')
    assert.equal(verifyH217Evidence(okMulti).checks.sameSessionReuse, true)

    // Decoy passing test sits inside the earlier auto-repair window (42..50), not the last associated repair (60..68).
    const earlyOnly = cloneRunBundle(okMulti)
    moveA1RepairTest(earlyOnly, { callSeq: 44, resultSeq: 46 })
    assert.equal(verifyH217Evidence(earlyOnly).checks.traceability, false, 'traceability rejects earlier repair turn test')
    assert.equal(verifyH217Evidence(earlyOnly).checks.sameSessionReuse, false)
    assert.equal((await buildObservedEvidence(earlyOnly)).sessionReuse, undefined)

    // Overlapping continuation delivery starting at 34 (< fix.endSeq 36, > fix.userSeq 30) must not extend the repair window.
    const overlap = cloneRunBundle(bundle)
    appendADelivery(overlap, 'hive-continuation-overlap', 34, 46)
    assert.equal(executionDeliveryLookup(overlap.nativeEvents, overlap.persisted, overlap.spaceId)(aRepairFixtureParts(overlap).a, 'hive-continuation-overlap', true), null, 'the earlier turn/end at 36 invalidates the claimed end at 46')
    moveA1RepairTest(overlap, { callSeq: 40, resultSeq: 42 })
    assert.equal(verifyH217Evidence(overlap).checks.traceability, false, 'overlapping userSeq before fix.endSeq is not a subsequent delivery')
    assert.equal(verifyH217Evidence(overlap).checks.sameSessionReuse, false)
  })
})
