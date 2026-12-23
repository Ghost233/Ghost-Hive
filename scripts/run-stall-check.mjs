#!/usr/bin/env node
// T51 isolated demonstration: unproductive repeats are corrected first, then
// analysed independently, and only a confirmed verdict stops automatic advance.
// It runs real file-backed stores in a throwaway workspace, never the network or
// a real GitHub remote, and writes reviewable JSON input/result evidence.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openSupervisorStore, assessStall, buildStallCorrection, stallFindings, stopAutomaticAdvance } from '../plugin/dsh-ghost-hive/lib/supervisor.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore } from '../plugin/dsh-ghost-hive/lib/review-store.js'

function arg(name) {
  const index = process.argv.indexOf('--' + name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const outDir = path.resolve(arg('out') ?? 'docs/evidence/stall')
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-stall-demo-'))
const stateDir = path.join(workspace, 'state')
fs.mkdirSync(stateDir, { recursive: true })

const REPO = 'github.com/acme-org/service'
const ISSUE = REPO + '#22'
const SESSION = 'session-stall-demo'
const AT = '2026-12-21T10:00:00.000Z'
const delivery = n => ({ id: 'd' + n, sessionId: SESSION, requestedAt: AT, acceptedAt: AT, userSeq: n, turn: n, endSeq: n, endKind: 'error', status: 'observed', error: null })

function executionDocument(deliveries) {
  return {
    version: 1,
    executions: [{
      id: 'execution-stall-1', spaceId: 'space-1', repoKey: REPO, number: 22, issueKey: ISSUE,
      dispatchId: 'dispatch-stall-1', status: 'settled',
      seats: [{ id: 'seat-stall-1', slotId: 'slot-1', status: 'held', acquiredAt: AT, deliveryId: deliveries.at(-1)?.id ?? null, releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, resources: [], evidence: null }],
      sessions: [{ sessionId: SESSION, openedAt: AT, reason: 'initial', replaces: null, verifiedAt: AT, workspaceId: 'ws-1' }],
      sessionId: SESSION, originalSessionId: SESSION,
      deliveries,
      compaction: { count: 0, lastSummarySeq: null, lastEndSeq: null, lastAt: null, lastError: null },
      lastError: null, createdAt: AT, updatedAt: AT,
    }],
  }
}

const executionsFile = path.join(stateDir, 'executions.json')
fs.writeFileSync(executionsFile, JSON.stringify(executionDocument([delivery(1), delivery(2)]), null, 2))
const executionStore = openExecutionStore(executionsFile)
const store = openSupervisorStore(path.join(stateDir, 'supervision.json'))
store.ensure(ISSUE, { enabled: true })

const steps = []
function assess(label, review = null) {
  const record = executionStore.getByIssue(REPO, 22)
  const entry = store.get(ISSUE)
  const assessment = assessStall({ record, entry, events: [], review, now: Date.parse(AT) })
  const correction = buildStallCorrection({ assessment, issueKey: ISSUE })
  store.recordStall(ISSUE, assessment)
  if (correction) store.markStallCorrection(ISSUE, { at: AT, message: correction })
  const step = { label, assessment, correction, stallFindings: stallFindings(assessment).map(finding => finding.kind), review: review ? { status: review.status, issueKey: review.issueKey } : null }
  steps.push(step)
  return step
}

// 1. Two settled rounds without a completed end and no new events: correct first.
const correction = assess('two-unproductive-rounds')
assert(correction.assessment.stage === 'correct', 'first stage must be a correction')

// 2. Two more rounds: ask the owner or an independent executor to analyse.
executionStore.update('execution-stall-1', next => { next.deliveries.push(delivery(3), delivery(4)); next.seats.at(-1).deliveryId = 'd4' })
const analysis = assess('four-unproductive-rounds')
assert(analysis.assessment.stage === 'analyze', 'second stage must request independent analysis')
assert(analysis.correction === null, 'no correction is injected once analysis is requested')

// 3. The owner analyses and confirms with concrete evidence.
const beforeConfirm = executionStore.getByIssue(REPO, 22)
store.confirmStallAnalysis(ISSUE, { verdict: 'confirmed', by: 'owner-session', evidence: ['四轮结束都无完成收尾', '自上次检查后没有新的原生事件'], at: AT, executorSessionId: SESSION })
const confirmed = assess('confirmed-analysis')
assert(confirmed.assessment.stage === 'stopped', 'a confirmed analysis stops auto-advance')

// 4. Stop automatic re-send; the running seat/session is untouched.
const stop = stopAutomaticAdvance({ executionStore, record: beforeConfirm, at: AT, by: 'owner-session' })
const afterStop = executionStore.getByIssue(REPO, 22)
assert(stop.stopped === true && stop.killed === false, 'stop blocks re-send without killing')
assert(afterStop.seats.at(-1).status === 'held' && afterStop.sessionId === SESSION, 'running round untouched')

// 5. During an independent review the same repeats produce no second instruction set.
const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
const review = reviewStore.start({ space: { id: 'space-1' }, intake: { repoKey: REPO, number: 22 }, executionId: 'execution-stall-1', executorSessionId: SESSION, worktreePath: workspace, branch: 'issue/22-demo', baseCommit: 'abcdef1', requirements: { source: 'demo', title: 'demo', body: '验收：演示复审隔离。' }, reviewer: { sessionId: 'reviewer-1' }, candidateCommit: 'abcdef2' })
const isolated = assess('active-review-isolation', reviewStore.getLatestByIssue(REPO, 22))
assert(isolated.assessment.stage === 'report-only', 'an active review isolates the issue')
assert(isolated.correction === null, 'no correction during review')

// 6. A held round that keeps producing events is a normal long run, not a stall.
const longRun = assessStall({ record: executionStore.getByIssue(REPO, 22), entry: { eventSeq: 0 }, events: [{ seq: 1, type: 'tool/result' }], now: Date.parse(AT) + 24 * 60 * 60 * 1000 })
steps.push({ label: 'normal-long-run-with-events', assessment: longRun })
assert(longRun.stage === 'none' && longRun.durationUsed === false, 'duration never creates a stall')

const evidence = {
  title: 'T51 停滞纠偏与复审隔离（隔离演示）',
  generatedAt: AT,
  workspace,
  inputs: {
    issueKey: ISSUE,
    executorSessionId: SESSION,
    executionBefore: executionDocument([delivery(1), delivery(2)]).executions[0],
    reviewRegistration: { executorSessionId: SESSION, reviewerSessionId: 'reviewer-1', candidateCommit: 'abcdef2' },
    events: [],
    note: '重复轮次为受控输入；判定、存储、停止自动推进和复审隔离都走真实模块。',
  },
  steps,
  stop: { result: stop, executionBefore: beforeConfirm, executionAfter: afterStop },
}

fs.mkdirSync(outDir, { recursive: true })
fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
fs.writeFileSync(path.join(outDir, 'inputs.json'), JSON.stringify(evidence.inputs, null, 2) + '\n')
fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify({ steps, stop: evidence.stop }, null, 2) + '\n')
fs.rmSync(workspace, { recursive: true, force: true })
console.log(JSON.stringify({ ok: true, outDir, stages: steps.map(step => step.label + '=' + step.assessment.stage), stopped: stop.stopped, killed: stop.killed }, null, 2))

function assert(condition, message) {
  if (!condition) throw new Error('T51 demo failed: ' + message)
}