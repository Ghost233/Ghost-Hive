import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openCiStore } from '../../plugin/dsh-ghost-hive/lib/ci/store.js'
import { createCiFollowUpService, buildCiInvestigationPrompt, normalizeObservedChecks } from '../../plugin/dsh-ghost-hive/lib/ci/follow-up.js'
import { classifyResume, planResume } from '../../plugin/dsh-ghost-hive/lib/resume-guidance.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'

const REPO = 'github.com/acme-org/service-alpha'
const OLD = '1'.repeat(40)
const CUR = '2'.repeat(40)
const NUMBER = 155

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-ci-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
function setup(t, options = {}) {
  const dir = tempDir(t)
  const store = openCiStore(path.join(dir, 'ci-follow-up.json'))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  let clock = 0
  const now = () => new Date(Date.UTC(2026, 11, 25, 1, 0, clock++)).toISOString()
  const service = createCiFollowUpService({ store, executionStore, now, ...options })
  return { dir, store, executionStore, service }
}
const intake = { repoKey: REPO, number: NUMBER, spaceId: 'space-a', spaceName: '工作', title: 'CI 跟进', issueState: 'OPEN', startIntent: { requested: true }, queue: { ready: true }, bodyExcerpt: '## 验收标准\n- [ ] 当前候选 CI 失败时实际排查' }
function register(service, overrides = {}) {
  return service.registerCandidate({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, requiredChecks: ['build', 'test'], ...overrides })
}
function check(name, status, extra = {}) {
  return { name, status, ...extra }
}
function addExecution(store, { sessionId = 'session-current', deliveryId = null, status = 'accepted' } = {}) {
  const { record } = store.acquireSeat({ space: { id: 'space-a', name: '工作' }, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: 'space-a', issueKey: REPO + '#' + NUMBER } })
  store.update(record.id, next => {
    next.worktreePath = '/tmp/ci-worktree'
    next.branch = 'issue/155'
    next.sessionId = sessionId
    next.originalSessionId = sessionId
    next.sessions = [{ sessionId, replaces: null, reason: 'initial', workspaceId: 'ws-1' }]
    next.deliveries.push({ id: deliveryId ?? 'round-1', sessionId, requestedAt: '2026-12-25T01:00:00.000Z', acceptedAt: '2026-12-25T01:00:01.000Z', userSeq: 1, turn: 1, endSeq: 3, endKind: null, status, error: null })
    next.seats.at(-1).deliveryId = deliveryId ?? 'round-1'
  })
  return store.getByIssue(REPO, NUMBER)
}
function decisionOf(evidence, intakeOverride = intake) {
  return planResume({ record: { issueKey: REPO + '#' + NUMBER, worktreePath: '/tmp/ci-worktree', branch: 'issue/155', seats: [{ status: 'released', deliveryId: 'round-1' }], deliveries: [{ id: 'round-1', sessionId: 'session-current', status: 'observed', endKind: 'completed' }], resume: { attempts: 0 } }, intake: intakeOverride, evidence: { headCommit: CUR, commitProgress: 'same', ci: evidence } })
}

test('stale old-commit success, current failure, rerun success release only the matching wait', async (t) => {
  let ticks = 0
  const { service, store } = setup(t, { requestTick: async () => { ticks++ } })
  register(service)
  const stale = service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: OLD, checks: [check('build', 'success', { runId: 1 })] })
  assert.equal(stale.ignored, true)
  assert.equal(stale.reason, 'stale-candidate')
  assert.deepEqual(stale.activeWaits, undefined)
  assert.deepEqual(store.get(REPO + '#' + NUMBER).waits && Object.values(store.get(REPO + '#' + NUMBER).waits).map(w => w.state), ['active', 'active'])
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(ticks, 0)

  const failed = service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure', { runId: 2, attempt: 1 })] })
  assert.equal(failed.needsModel, true)
  assert.equal(failed.wake.state, 'pending')
  assert.deepEqual(failed.wake.failedChecks, ['build'])
  assert.equal(decisionOf(failed.watch && service.evidenceFor(REPO, NUMBER)).action, 'resume')

  const rerun = service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'success', { runId: 3, attempt: 2 })] })
  assert.equal(rerun.needsModel, false)
  assert.equal(rerun.wake.state, 'cancelled')
  assert.deepEqual(rerun.activeWaits, ['test'])
  const ev = service.evidenceFor(REPO, NUMBER)
  assert.equal(ev.state, 'waiting')
  assert.match(ev.reason, /test/)
  assert.equal(decisionOf(ev).action, 'skip')
  assert.equal(decisionOf(ev).state, 'waiting-ci')

  // Late old-commit success can never release the current candidate's remaining wait.
  const late = service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: OLD, checks: [check('test', 'success', { runId: 1 })] })
  assert.equal(late.ignored, true)
  assert.deepEqual(late.watch ? late.watch && Object.values(late.watch.waits).filter(w => w.state === 'active').map(w => w.checkName) : [late.reason], ['test'])
  assert.equal(service.evidenceFor(REPO, NUMBER).state, 'waiting')
  await service.flush()
  assert.equal(ticks, 1)
})

test('unrelated checks and checks without an active wait never wake a model', (t) => {
  let ticks = 0
  const { service } = setup(t, { requestTick: async () => { ticks++ } })
  assert.equal(service.observe({ repoKey: REPO, number: NUMBER, candidateSha: CUR, checks: [check('build', 'failure')] }).ignored, true)
  register(service)
  const unrelated = service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('lint', 'failure')] })
  assert.equal(unrelated.needsModel, false)
  assert.deepEqual(unrelated.ignoredChecks, ['lint'])
  assert.deepEqual(unrelated.updated, [])
  // Another PR is not this candidate.
  assert.equal(service.observe({ repoKey: REPO, number: NUMBER, prNumber: 99, candidateSha: CUR, checks: [check('build', 'failure')] }).ignored, true)
  // Entry claiming another commit is unrelated to the current candidate.
  const foreign = service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure', { headSha: OLD })] })
  assert.equal(foreign.needsModel, false)
  assert.deepEqual(foreign.ignoredChecks, ['build'])
  assert.equal(ticks, 0)
})

test('a failure whose wait was already released by rerun success is ignored as stale generation', async (t) => {
  let ticks = 0
  const { service } = setup(t, { requestTick: async () => { ticks++ } })
  register(service, { requiredChecks: ['build'] })
  service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure')] })
  await service.flush()
  assert.equal(ticks, 1)
  // Failure arrives while pending but before any dispatch; rerun success cancels it.
  const success = service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'success')] })
  assert.equal(success.needsModel, false)
  assert.equal(success.wake.state, 'cancelled')
  const late = service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure')] })
  assert.equal(late.needsModel, false)
  assert.equal(service.evidenceFor(REPO, NUMBER).state, 'none')
  assert.equal(decisionOf(service.evidenceFor(REPO, NUMBER)).action, 'skip')
})

test('existing blockers remain effective while CI failure is pending and the wake survives for later', (t) => {
  const { service } = setup(t)
  register(service, { requiredChecks: ['build'] })
  service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure')] })
  const evidence = service.evidenceFor(REPO, NUMBER)
  const record = { issueKey: REPO + '#' + NUMBER, worktreePath: '/tmp/ci-worktree', branch: 'issue/155', seats: [{ status: 'released', deliveryId: 'round-1' }], deliveries: [{ id: 'round-1', sessionId: 'session-current', status: 'observed', endKind: 'completed' }], resume: { attempts: 0 } }
  const base = { headCommit: CUR, commitProgress: 'advanced', body: intake.bodyExcerpt }
  const held = planResume({ record: { ...record, manualGate: { active: true, reason: 'stopped' } }, intake, evidence: { ...base, ci: evidence } })
  assert.equal(held.action, 'skip')
  assert.equal(held.state, 'stopped')
  const waiting = planResume({ record, intake, evidence: { ...base, pendingInput: ['用户答复'], ci: evidence } })
  assert.equal(waiting.action, 'skip')
  assert.equal(waiting.state, 'waiting-decision')
  const unreadable = classifyResume({ record, intake, evidence: { headCommit: CUR, commitProgress: 'unknown', ci: evidence } })
  assert.equal(unreadable.state, 'resumable')
  // The blocker lifts; same pending failure now yields a stable investigation key/prompt.
  const ready = planResume({ record, intake, evidence: { ...base, ci: evidence } })
  assert.equal(ready.action, 'resume')
  assert.equal(ready.deliveryId, evidence.deliveryId)
  assert.match(ready.instruction, /\[HIVE-CI-FOLLOWUP issue=github\.com\/acme-org\/service-alpha#155/)
  assert.match(ready.instruction, /hive_query_issue_progress.*service-alpha#155.*PR.*候选.*时间/)
  assert.match(ready.instruction, /外部依赖.*仍阻塞.*hive_register_wait.*condition.*登记/)
  assert.match(ready.instruction, /可自行修复.*已恢复.*不要.*登记/)
  assert.match(ready.instruction, /核实.*hive_register_wait.*resolveRegisteredAt/)
  assert.match(ready.instruction, /未观测.*过期.*不得/)
  assert.match(ready.instruction, /build/)
  assert.match(ready.instruction, /实际排查/)
})

test('only an accepted receipt for the current effective executor closes the wake; duplicates cannot redispatch', (t) => {
  const { service, executionStore } = setup(t)
  register(service, { requiredChecks: ['build'] })
  service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure')] })
  const ev = service.evidenceFor(REPO, NUMBER)
  const decision = { ci: ev, deliveryId: ev.deliveryId }
  const record = addExecution(executionStore, { sessionId: 'session-current', deliveryId: 'round-1' })
  const rejected = { id: ev.deliveryId, sessionId: 'session-old', status: 'accepted' }
  assert.equal(service.noteResumeDelivered({ intake, record, delivery: rejected, decision }), false)
  assert.equal(service.noteResumeDelivered({ intake, record, delivery: { id: ev.deliveryId, sessionId: 'session-current', status: 'rejected' }, decision }), false)
  assert.equal(service.noteResumeDelivered({ intake, record: { ...record, id: 'other-execution' }, delivery: { id: ev.deliveryId, sessionId: 'session-current', status: 'accepted' }, decision }), false)
  assert.equal(service.evidenceFor(REPO, NUMBER).state, 'investigate', 'wake still pending after bogus receipts')
  // Real delivery must be recorded on the same current execution record.
  executionStore.update(record.id, next => {
    next.deliveries.push({ id: ev.deliveryId, sessionId: 'session-current', requestedAt: '2026-12-25T01:05:00.000Z', acceptedAt: '2026-12-25T01:05:01.000Z', userSeq: 7, turn: 3, endSeq: null, endKind: null, status: 'accepted', error: null })
  })
  const current = executionStore.getByIssue(REPO, NUMBER)
  const accepted = { id: ev.deliveryId, sessionId: 'session-current', status: 'accepted' }
  assert.equal(service.noteResumeDelivered({ intake, record: current, delivery: accepted, decision }), true)
  assert.equal(service.evidenceFor(REPO, NUMBER).state, 'waiting')
  assert.equal(service.noteResumeDelivered({ intake, record: current, delivery: accepted, decision }), false, 'duplicate receipt does not resettle')
  assert.equal(service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure', { runId: 2, attempt: 2 })] }).needsModel, false)
  // A new attempt starts pending then genuinely fails again: fresh generation, fresh key.
  service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'pending', { runId: 2, attempt: 2 })] })
  const again = service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure', { runId: 2, attempt: 2 })] })
  assert.equal(again.needsModel, true)
  assert.notEqual(again.wake.wakeKey, ev.wakeKey)
  assert.match(again.wake.wakeKey, /:2$/)
})

test('concurrent observations of the same failure coalesce into one scheduled tick', async (t) => {
  let releaseTick
  let ticks = 0
  const gate = new Promise(resolve => { releaseTick = resolve })
  const service = createCiFollowUpService({
    store: openCiStore(path.join(tempDir(t), 'ci.json')),
    requestTick: async () => { ticks++; await gate; return { granted: [] } },
  })
  register(service, { requiredChecks: ['build'] })
  const input = { repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure')] }
  const first = service.observe(input)
  const second = service.observe(input)
  assert.equal(first.needsModel, true)
  assert.equal(second.needsModel, true, 'same pending failure remains model work until dispatched')
  assert.equal(ticks, 0, 'scheduling is deferred')
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(ticks, 1)
  releaseTick()
  await service.flush()
  assert.equal(ticks, 1)
  // Once the tick settled, a later identical observation may schedule a retry only
  // if the wake is STILL pending (e.g. capacity was full); here it was not dispatched
  // by this bare service, so the pending wake legitimately stays queued.
  assert.equal(service.evidenceFor(REPO, NUMBER).state, 'investigate')
})

test('refresh read failures and recovery only process effective observations, without duplicate dispatch', async (t) => {
  let mode = 'error'
  let ticks = 0
  const responses = {
    error: () => { throw new Error('GitHub unavailable') },
    recovered: () => [check('build', 'success', { runId: 1 }), check('test', 'success', { runId: 1 }), check('build', 'failure', { runId: 2, attempt: 1, candidateSha: CUR })],
    duplicate: () => [check('build', 'failure', { runId: 2, attempt: 1, candidateSha: CUR }), check('test', 'success', { runId: 1 })],
  }
  const { service } = setup(t, { requestTick: async () => { ticks++ }, readChecks: async ({ candidateSha }) => {
    const items = mode === 'error' ? responses.error() : responses[mode]()
    return items.map(item => ({ ...item, candidateSha: item.candidateSha === undefined ? OLD : item.candidateSha }))
  } })
  register(service)
  const failed = await service.refresh({ repoKey: REPO, number: NUMBER })
  assert.match(failed.error, /unavailable/)
  assert.equal(failed.needsModel, false)
  assert.equal(ticks, 0)
  assert.equal(service.evidenceFor(REPO, NUMBER).state, 'waiting', 'unreadable checks leave original waits untouched')
  assert.ok(service.store.get(REPO + '#' + NUMBER).history.some(entry => entry.kind === 'read-failed'))

  mode = 'recovered'
  const recovered = await service.refresh({ repoKey: REPO, number: NUMBER })
  assert.equal(recovered.needsModel, true)
  assert.deepEqual(recovered.updated.map(item => item.name), ['build'])
  assert.ok(recovered.ignoredChecks.includes('test'), 'old-commit success cannot release current wait')
  assert.deepEqual(recovered.activeWaits, ['build', 'test'])
  const ev = service.evidenceFor(REPO, NUMBER)
  assert.equal(ev.state, 'investigate')
  await service.flush()
  assert.equal(ticks, 1)
  // A recovery replay returns the same stale old-commit success and same failure;
  // no new wake/key is minted while the first wake is already dispatched below.
  const decision = { ci: ev, deliveryId: ev.deliveryId }
  // Record a matching native accepted delivery on a real execution store.
  const dir = tempDir(t)
  const execStore = openExecutionStore(path.join(dir, 'executions.json'))
  const record = addExecution(execStore, { sessionId: 'session-current', deliveryId: 'round-1' })
  execStore.update(record.id, next => { next.deliveries.push({ id: ev.deliveryId, sessionId: 'session-current', requestedAt: 'x', acceptedAt: 'y', userSeq: 9, turn: 4, endSeq: null, endKind: null, status: 'accepted', error: null }) })
  const cur = execStore.getByIssue(REPO, NUMBER)
  const svc2 = createCiFollowUpService({ store: service.store, executionStore: execStore, requestTick: async () => { ticks++ } })
  assert.equal(svc2.noteResumeDelivered({ intake, record: cur, delivery: { id: ev.deliveryId, sessionId: 'session-current', status: 'accepted' }, decision }), true)
  mode = 'duplicate'
  const dup = await service.refresh({ repoKey: REPO, number: NUMBER })
  assert.equal(dup.needsModel, false)
  assert.deepEqual(dup.updated, [])
  assert.equal(dup.wake.state, 'dispatched')
  assert.equal(service.store.get(REPO + '#' + NUMBER).history.filter(entry => entry.kind === 'wake-pending').length, 1)
  assert.equal(ticks, 1, 'duplicate replay did not schedule another model dispatch')
})

test('a new run identity that fails directly after a dispatched round wakes again; identical replay stays idle', async (t) => {
  let ticks = 0
  const { service, executionStore } = setup(t, { requestTick: async () => { ticks++ } })
  register(service, { requiredChecks: ['build'] })
  const first = service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure', { runId: 10, attempt: 1 })] })
  assert.equal(first.needsModel, true)
  assert.equal(first.watch.checks.build.generation, 1)
  await service.flush()
  const ev = service.evidenceFor(REPO, NUMBER)
  const decision = { ci: ev, deliveryId: ev.deliveryId }
  const record = addExecution(executionStore, { sessionId: 'session-current', deliveryId: 'round-1' })
  executionStore.update(record.id, next => { next.deliveries.push({ id: ev.deliveryId, sessionId: 'session-current', requestedAt: 'x', acceptedAt: 'y', userSeq: 5, turn: 2, endSeq: null, endKind: null, status: 'accepted', error: null }) })
  const current = executionStore.getByIssue(REPO, NUMBER)
  assert.equal(service.noteResumeDelivered({ intake, record: current, delivery: { id: ev.deliveryId, sessionId: 'session-current', status: 'accepted' }, decision }), true)
  // Same identity replay is idempotent, even though the round already finished.
  const replay = service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure', { runId: 10, attempt: 1 })] })
  assert.equal(replay.needsModel, false)
  assert.equal(replay.watch.checks.build.generation, 1)
  // A rerun fails directly (without an observed pending between attempts).
  const again = service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure', { runId: 11, attempt: 2 })] })
  assert.equal(again.watch.checks.build.generation, 2)
  assert.equal(again.needsModel, true)
  assert.equal(again.wake.state, 'pending')
  assert.notEqual(again.wake.wakeKey, first.wake.wakeKey)
  assert.match(again.wake.wakeKey, /:2$/)
  const retryEvidence = service.evidenceFor(REPO, NUMBER)
  assert.equal(retryEvidence.state, 'investigate')
  assert.notEqual(retryEvidence.deliveryId, ev.deliveryId)
  await service.flush()
  assert.equal(ticks, 2)
})

test('a worktree HEAD or latest PR candidate that moved makes the watched candidate stale: waits and failures cannot wake', async (t) => {
  const head = { value: CUR }
  let ticks = 0
  const { service, executionStore } = setup(t, { requestTick: async () => { ticks++ }, headCommitOf: () => head.value })
  const record = addExecution(executionStore, { sessionId: 'session-current', deliveryId: 'round-1' })
  register(service, { requiredChecks: ['build', 'test'] })
  const failed = service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure', { runId: 10, attempt: 1 })] })
  assert.equal(failed.needsModel, true)
  assert.equal(service.evidenceFor(REPO, NUMBER, record).state, 'investigate')
  await service.flush()
  assert.equal(ticks, 1)

  const moved = '3'.repeat(40)
  head.value = moved
  const oldFailure = service.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure', { runId: 11, attempt: 2 })] })
  assert.equal(oldFailure.ignored, true)
  assert.equal(oldFailure.reason, 'stale-current-head')
  assert.equal(oldFailure.needsModel, false)
  const stale = service.evidenceFor(REPO, NUMBER, record)
  assert.equal(stale.state, 'stale')
  assert.equal(stale.stale, true)
  assert.equal(stale.candidateSha, CUR)
  assert.equal(stale.currentHead, moved)
  const classification = classifyResume({ record: { ...record, resume: { headCommit: moved, checkedCount: 0 } }, intake, evidence: { headCommit: moved, commitProgress: 'same', ci: stale } })
  assert.notEqual(classification.state, 'resumable')
  const planned = planResume({ record: { ...record, resume: { headCommit: moved, checkedCount: 0 } }, intake, evidence: { headCommit: moved, commitProgress: 'same', ci: stale } })
  assert.equal(planned.action, 'skip')
  await service.flush()
  assert.equal(ticks, 1, 'stale old-candidate failure scheduled no new investigation')

  // Even if worktree HEAD is unknown, a newer created execution PR candidate makes the watch stale.
  const prService = createCiFollowUpService({
    store: setup(t).store,
    executionPrStore: { list: () => [{ repoKey: REPO, number: NUMBER, status: 'created', candidateCommit: moved, createdAt: '2026-12-25T01:00:00Z', updatedAt: '2026-12-25T01:01:00Z' }] },
    headCommitOf: () => null,
  })
  register(prService, { requiredChecks: ['build'] })
  prService.observe({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, checks: [check('build', 'failure')] })
  const byPr = prService.evidenceFor(REPO, NUMBER)
  assert.equal(byPr.state, 'stale')
  assert.equal(byPr.latestPrCandidateSha, moved)
})

test('normalization accepts GitHub check shapes and rejects malformed observations', () => {
  const checks = normalizeObservedChecks([
    { name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', id: 9 },
    { context: 'ci/test', state: 'FAILURE' },
    { name: 'pending', status: 'IN_PROGRESS' },
  ])
  assert.equal(checks[0].status, 'success')
  assert.equal(checks[1].status, 'failure')
  assert.equal(checks[2].status, 'pending')
  assert.throws(() => normalizeObservedChecks('nope'), /检查结果必须是数组/)
  assert.throws(() => normalizeObservedChecks([{ name: 'x', status: 'mystery' }]), /检查状态无法识别/)
})
