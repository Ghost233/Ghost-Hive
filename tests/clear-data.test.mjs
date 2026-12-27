import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { createClearDataHandler, registerClearDataCommand, CONFIRM_CLEAR_LABEL, CANCEL_CLEAR_LABEL } from '../plugin/dsh-ghost-hive/lib/clear-data.js'
import { createCoalesceService } from '../plugin/dsh-ghost-hive/lib/coalesce/service.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openLifecycleGate } from '../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { openWorkRecordStore } from '../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { openManagedPollStore } from '../plugin/dsh-ghost-hive/lib/poll/store.js'
import { openPrFollowupStore } from '../plugin/dsh-ghost-hive/lib/pr-followup/store.js'
import { openAutomationStore } from '../plugin/dsh-ghost-hive/lib/automation/store.js'
import { openCiStore } from '../plugin/dsh-ghost-hive/lib/ci/store.js'
import { openExecutorFollowUpStore } from '../plugin/dsh-ghost-hive/lib/ci/executor-followup.js'
import { createReminderService } from '../plugin/dsh-ghost-hive/lib/reminders.js'
import { createConsultService } from '../plugin/dsh-ghost-hive/lib/consult.js'
import { openReviewPool } from '../plugin/dsh-ghost-hive/lib/scheduler.js'
import { createExchangeService } from '../plugin/dsh-ghost-hive/lib/exchange.js'
import { openManagerHandoverStore } from '../plugin/dsh-ghost-hive/lib/manager/handover-store.js'
import { openOwnerHandoverStore } from '../plugin/dsh-ghost-hive/lib/owner/handover-store.js'
import { openOwnerArrangementStore } from '../plugin/dsh-ghost-hive/lib/owner/arrangement-store.js'
import { createOwnerArrangement } from '../plugin/dsh-ghost-hive/lib/owner/arrangement.js'

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-clear-'))
  const stateDir = path.join(root, 'hive-state')
  const externalDir = path.join(root, 'external-memory')
  fs.mkdirSync(externalDir, { recursive: true })
  fs.writeFileSync(path.join(externalDir, 'note.md'), 'keep external memory')
  fs.mkdirSync(path.join(stateDir, 'cache'), { recursive: true })
  fs.writeFileSync(path.join(stateDir, 'cache', 'other-app.json'), '{"keep":true}')
  const cacheDir = path.join(stateDir, 'hive-cache')
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.writeFileSync(path.join(cacheDir, '.dsh-ghost-hive-owner.json'), JSON.stringify({ owner: 'dsh-ghost-hive' }) + '\n')
  fs.writeFileSync(path.join(cacheDir, 'summary.json'), '{}')
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = store.createSpace({ name: 'Alpha' })
  const answer = { value: undefined }
  const calls = []
  const userQuestions = {
    ask: async request => {
      calls.push(request)
      if (answer.value instanceof Error) throw answer.value
      return { answers: [{ id: request.questions[0].id, selected: answer.value ? [answer.value] : [] }] }
    },
  }
  const workRecordStore = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
  const workKey = 'wr-' + 'a'.repeat(16)
  workRecordStore.save({ workKey, issueKey: 'github.com/acme/example#1', ref: { key: 'github.com/acme/example#1', repoKey: 'github.com/acme/example' }, status: 'verified', markdown: 'comment\n<!-- ghost-hive-work-record v1 issue=github.com/acme/example#1 key=' + workKey + ' content=' + 'b'.repeat(64) + ' -->', gap: null, receipt: null, candidate: null })
  const pollStore = openManagedPollStore(path.join(stateDir, 'managed-poll.json'))
  pollStore.commitTarget({ issueKey: 'github.com/acme/example#1', spaceId: space.id, initializedAt: '2026-12-25T00:00:00Z', lastCheckedAt: '2026-12-25T00:01:00Z', lastSuccessAt: '2026-12-25T00:01:00Z', lastError: null, seenComments: { '100': { status: 'baseline' } }, lastCommentId: '100', lastFactFingerprint: 'facts-before', lastReviewFingerprint: 'review-before', lastDecision: 'continue' }, [{ id: 'github.com/acme/example#1/comment/101', issueKey: 'github.com/acme/example#1', kind: 'comment', at: '2026-12-25T00:01:00Z', summary: '待确认' }])
  const ciStore = openCiStore(path.join(stateDir, 'ci-follow-up.json'))
  ciStore.put('github.com/acme/example#1', { issueKey: 'github.com/acme/example#1', repoKey: 'github.com/acme/example', number: 1, spaceId: space.id, prNumber: 42, candidateSha: 'a'.repeat(40), requiredChecks: ['build'], checks: {}, waits: {}, wake: null, lastInvestigated: null, nextWaitSeq: 1, nextWakeSeq: 1, createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z', history: [] })
  const followUpStore = openExecutorFollowUpStore(path.join(stateDir, 'follow-ups.json'))
  followUpStore.put({ id: 'followup-1-1', issueKey: 'github.com/acme/example#1', repoKey: 'github.com/acme/example', number: 1, spaceId: space.id, executionId: 'execution-1', sessionId: 'session-1', status: 'scheduled', dueAt: '2026-12-25T00:05:00Z', deliveryIdBase: 'hive-followup-1-abc', history: [] })
  const automationStore = openAutomationStore(path.join(stateDir, 'automation.json'))
  automationStore.upsertRule({ id: 'clear-rule', spaceId: space.id, target: { sessionId: 'sess-clear' } })
  const prFollowupStore = openPrFollowupStore(path.join(stateDir, 'pr-followup.json'))
  prFollowupStore.mutate(next => {
    next.watches['github.com/acme/example/pull/7'] = { key: 'github.com/acme/example/pull/7', prNumber: 7, lastCheckedAt: '2026-12-25T00:01:00Z' }
    next.events['github.com/acme/example/pull/7|review|601'] = { key: 'github.com/acme/example/pull/7|review|601', prKey: 'github.com/acme/example/pull/7', status: 'notified' }
    next.handoffs['github.com/acme/example/pull/7|merge|' + 'c'.repeat(40)] = { key: 'github.com/acme/example/pull/7|merge|' + 'c'.repeat(40), prKey: 'github.com/acme/example/pull/7', candidateCommit: 'a'.repeat(40), mergeCommitSha: 'c'.repeat(40), targetFlow: 'integration-settle', state: 'pending-verification' }
  })
  let runtimeResets = 0
  const pollService = { resetRuntime() { runtimeResets += 1 } }
  const handler = createClearDataHandler({ store, stateDir, userQuestions, workRecordStore, pollStore, prFollowupStore, ciStore, followUpStore, automationStore, pollService })
  return { root, stateDir, externalDir, store, space, workRecordStore, pollStore, prFollowupStore, ciStore, followUpStore, automationStore, answer, calls, userQuestions, handler, resetCount: () => runtimeResets }
}

test('/hive-clear-data rejects paths or extra arguments without asking or clearing', async () => {
  const env = setup()
  for (const rawInput of [' /tmp/other', ' --force', ' confirm']) {
    const result = await env.handler({ rawInput, agent: { id: 'agent-1' }, signal: new AbortController().signal })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /不支持路径或参数/)
  }
  assert.equal(env.calls.length, 0)
  assert.equal(env.store.listSpaces().length, 1)
  fs.rmSync(env.root, { recursive: true, force: true })
})

test('/hive-clear-data only clears Hive data and cache after exact human confirmation', async () => {
  const env = setup()
  for (const choice of [undefined, CANCEL_CLEAR_LABEL, '确认', '随便删']) {
    env.answer.value = choice
    const result = await env.handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
    assert.equal(result.kind, 'success')
    assert.match(result.text, /已取消清除/)
    assert.equal(env.store.listSpaces().length, 1)
    assert.equal(fs.existsSync(path.join(env.stateDir, 'hive-cache', 'summary.json')), true)
  }
  const cancelled = new Error('cancelled')
  cancelled.code = 'ASK_CANCELLED'
  env.answer.value = cancelled
  const dismissed = await env.handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
  assert.equal(dismissed.kind, 'success')
  assert.match(dismissed.text, /已取消清除/)
  assert.equal(env.resetCount(), 0, '取消清除不重置轮询内存状态')

  env.answer.value = CONFIRM_CLEAR_LABEL
  const confirmed = await env.handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
  assert.equal(confirmed.kind, 'success')
  assert.match(confirmed.text, /已清除 Hive 本机数据/)
  assert.deepEqual(env.store.listSpaces(), [])
  assert.deepEqual(env.workRecordStore.list(), [], '工作记录台账随 Hive 数据一起清除')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.stateDir, 'work-records.json'), 'utf8')).records, [])
  assert.deepEqual(env.pollStore.snapshot(), { version: 1, targets: {}, changes: [] }, '后台轮询游标与变更台账随 Hive 数据一起清除')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.stateDir, 'managed-poll.json'), 'utf8')), { version: 1, targets: {}, changes: [] })
  assert.deepEqual(env.prFollowupStore.snapshot(), { version: 1, watches: {}, events: {}, handoffs: {} }, 'PR 跟进游标、已通知事件与合入转交随 Hive 数据一起清除')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.stateDir, 'pr-followup.json'), 'utf8')), { version: 1, watches: {}, events: {}, handoffs: {} })
  assert.deepEqual(env.automationStore.snapshot(), { version: 1, rules: {}, deliveries: {}, activation: null }, '自动化规则与投递台账随 Hive 数据一起清除')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.stateDir, 'automation.json'), 'utf8')), { version: 1, rules: {}, deliveries: {}, activation: null })
  assert.deepEqual(env.ciStore.list(), [], 'CI 等待与排查回执台账随 Hive 数据一起清除')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.stateDir, 'ci-follow-up.json'), 'utf8')), { version: 1, watches: {} })
  assert.deepEqual(env.followUpStore.list(), [], '执行者一次性跟进台账随 Hive 数据一起清除')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.stateDir, 'follow-ups.json'), 'utf8')), { version: 1, nextSeq: 1, records: {} })
  assert.equal(confirmed.text.includes('一次性跟进台账'), true)
  assert.equal(fs.existsSync(path.join(env.stateDir, 'hive-cache')), false)
  assert.equal(fs.existsSync(path.join(env.stateDir, 'spaces.json')), true)
  assert.equal(fs.readFileSync(path.join(env.externalDir, 'note.md'), 'utf8'), 'keep external memory')
  assert.equal(env.resetCount(), 1, '确认清除后同步重置轮询运行时游标')
  assert.equal(env.calls[0].questions[0].detail.includes('DSH 原生会话'), true)
  fs.rmSync(env.root, { recursive: true, force: true })
})
test('cancelling or aborting at day 31 never writes to disk even when history crossed 30 days', async () => {
  const env = setup()
  let clock = Date.now()
  const file = path.join(env.stateDir, 'spaces.json')
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  fs.writeFileSync(file, JSON.stringify({ ...doc, history: [{ id: 'evt-29d', kind: 'progress', createdAt: new Date(clock - 29 * 86400000).toISOString() }] }, null, 2) + '\n')
  const store = openHiveStore(file, { now: () => new Date(clock) })
  clock += 2 * 86400000
  const handler = createClearDataHandler({ store, stateDir: env.stateDir, userQuestions: env.userQuestions })
  const before = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

  env.answer.value = CANCEL_CLEAR_LABEL
  await handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
  const aborted = new Error('aborted'); aborted.code = 'ASK_ABORTED'
  env.answer.value = aborted
  await handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
  env.answer.value = undefined
  await handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })

  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), before)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).history.length, 1)
  fs.rmSync(env.root, { recursive: true, force: true })
})

test('explicit clear only removes a verifiably Hive-owned cache directory', async () => {
  // Unowned hive-cache directory is preserved.
  const unowned = setup()
  fs.rmSync(path.join(unowned.stateDir, 'hive-cache'), { recursive: true })
  fs.mkdirSync(path.join(unowned.stateDir, 'hive-cache'))
  fs.writeFileSync(path.join(unowned.stateDir, 'hive-cache', 'other.json'), '{}')
  unowned.answer.value = CONFIRM_CLEAR_LABEL
  const unownedResult = await unowned.handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
  assert.equal(unownedResult.kind, 'success')
  assert.equal(fs.existsSync(path.join(unowned.stateDir, 'hive-cache', 'other.json')), true)
  assert.equal(fs.existsSync(path.join(unowned.stateDir, 'cache', 'other-app.json')), true)
  assert.deepEqual(unowned.store.listSpaces(), [])
  fs.rmSync(unowned.root, { recursive: true, force: true })

  // Symlinked cache root pointing to external memory is never followed or removed.
  const linked = setup()
  fs.rmSync(path.join(linked.stateDir, 'hive-cache'), { recursive: true })
  fs.symlinkSync(linked.externalDir, path.join(linked.stateDir, 'hive-cache'))
  linked.answer.value = CONFIRM_CLEAR_LABEL
  await linked.handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
  assert.equal(fs.lstatSync(path.join(linked.stateDir, 'hive-cache')).isSymbolicLink(), true)
  assert.equal(fs.readFileSync(path.join(linked.externalDir, 'note.md'), 'utf8'), 'keep external memory')
  fs.rmSync(linked.root, { recursive: true, force: true })
})

test('cache deletion failure leaves the Hive store intact and can be safely retried', async () => {
  const env = setup()
  let fail = true
  const store = env.store
  const handler = createClearDataHandler({
    store,
    stateDir: env.stateDir,
    userQuestions: env.userQuestions,
    rmSync: (target, opts) => {
      if (fail) { const err = new Error('EACCES: permission denied'); err.code = 'EACCES'; throw err }
      return fs.rmSync(target, opts)
    },
  })
  env.answer.value = CONFIRM_CLEAR_LABEL
  const failed = await handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
  assert.equal(failed.kind, 'error')
  assert.match(failed.text, /缓存清除失败/)
  assert.equal(store.listSpaces().length, 1)

  fail = false
  const retried = await handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
  assert.equal(retried.kind, 'success')
  assert.equal(store.listSpaces().length, 0)
  assert.equal(fs.existsSync(path.join(env.stateDir, 'hive-cache')), false)
  fs.rmSync(env.root, { recursive: true, force: true })
})
test('a symlinked ownership marker never authorizes deleting ordinary files', async () => {
  const env = setup()
  const cacheDir = path.join(env.stateDir, 'hive-cache')
  fs.writeFileSync(path.join(cacheDir, 'keep.txt'), 'keep')
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-other-'))
  fs.writeFileSync(path.join(other, '.dsh-ghost-hive-owner.json'), JSON.stringify({ owner: 'dsh-ghost-hive' }) + '\n')
  fs.rmSync(path.join(cacheDir, '.dsh-ghost-hive-owner.json'))
  fs.symlinkSync(path.join(other, '.dsh-ghost-hive-owner.json'), path.join(cacheDir, '.dsh-ghost-hive-owner.json'))
  env.answer.value = CONFIRM_CLEAR_LABEL
  const result = await env.handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.equal(fs.readFileSync(path.join(cacheDir, 'keep.txt'), 'utf8'), 'keep')
  assert.equal(fs.lstatSync(path.join(cacheDir, '.dsh-ghost-hive-owner.json')).isSymbolicLink(), true)
  assert.equal(fs.existsSync(path.join(other, '.dsh-ghost-hive-owner.json')), true)
  fs.rmSync(env.root, { recursive: true, force: true })
  fs.rmSync(other, { recursive: true, force: true })
})

test('an existing unmarked cache directory is never auto-claimed by a clear', async () => {
  const env = setup()
  const cacheDir = path.join(env.stateDir, 'hive-cache')
  fs.rmSync(cacheDir, { recursive: true })
  fs.mkdirSync(cacheDir)
  fs.writeFileSync(path.join(cacheDir, 'keep.txt'), 'keep')
  env.answer.value = CONFIRM_CLEAR_LABEL
  const result = await env.handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.equal(fs.readFileSync(path.join(cacheDir, 'keep.txt'), 'utf8'), 'keep')
  assert.equal(fs.existsSync(path.join(cacheDir, '.dsh-ghost-hive-owner.json')), false)
  fs.rmSync(env.root, { recursive: true, force: true })
})


function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test('confirmed clear resets every connected Hive store in memory and on disk without touching external paths', async () => {
  const env = setup()
  const stateDir = env.stateDir
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const reminders = createReminderService({ ctx: { get: () => null }, stateDir, intakeStore, executionStore })
  const consult = createConsultService({ ctx: { on: () => {}, logger: { warn() {} } }, store: env.store, stateDir })
  const exchange = createExchangeService({ ctx: { on: () => {}, logger: { warn() {} } }, store: env.store, stateDir, executionStore })
  const lifecycle = openLifecycleGate(path.join(stateDir, 'lifecycle.json'))
  const managerHandoverStore = openManagerHandoverStore(path.join(stateDir, 'manager-handover.json'))
  managerHandoverStore.ensureBaseline({ spaceId: env.space.id, sessionId: 'sess-old', model: null, permissionPreset: 'read-write', supplement: '旧主管提示' })
  managerHandoverStore.arriveResult({ spaceId: env.space.id, resultId: 'old-pending', summary: '清理前未反馈结果' })
  const ownerHandoverStore = openOwnerHandoverStore(path.join(stateDir, 'owner-handover.json'))
  ownerHandoverStore.ensureBaseline({ spaceId: env.space.id, workspaceId: 'ws-clear', sessionId: 'owner-old', permissionPreset: 'read-only', supplement: '旧负责人提示' })
  const beforeClear = lifecycle.beginDisable({ reason: 'fixture-disable', inFlight: [{ issueKey: 'acme/service#1' }], settings: { spaceIds: ['old-space'] } })
  lifecycle.recordReconciliation({ report: { entries: [{ issueKey: 'acme/service#1' }] } })
  lifecycle.recordBlocked('dispatch')
  // External worktree-like directory must survive even though a worktree row existed.
  const externalWorktree = path.join(env.root, 'external-worktree')
  fs.mkdirSync(externalWorktree)
  fs.writeFileSync(path.join(externalWorktree, 'code.txt'), 'keep worktree')

  const handler = createClearDataHandler({
    store: env.store, intakeStore, executionStore, worktreeStore, reminders, consult, exchange, lifecycle, managerHandoverStore, ownerHandoverStore, stateDir,
    userQuestions: env.userQuestions,
  })
  env.answer.value = CONFIRM_CLEAR_LABEL
  const result = await handler({ rawInput: '', agent: { id: 'a1' }, signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.deepEqual(intakeStore.listTakeovers(), [])
  assert.deepEqual(executionStore.list(), [])
  assert.deepEqual(worktreeStore.list(), [])
  assert.equal(reminders.ledger().size, 0)
  assert.equal(lifecycle.snapshot().history.length, 0)
  assert.deepEqual(managerHandoverStore.snapshot().spaces, {})
  assert.deepEqual(managerHandoverStore.listResults(env.space.id), [])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'manager-handover.json'), 'utf8')).spaces, {})
  assert.deepEqual(openManagerHandoverStore(path.join(stateDir, 'manager-handover.json')).snapshot().spaces, {})
  assert.deepEqual(ownerHandoverStore.snapshot().spaces, {})
  assert.equal(ownerHandoverStore.getRepository({ spaceId: env.space.id, workspaceId: 'ws-clear' }), null)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'owner-handover.json'), 'utf8')).spaces, {})
  assert.deepEqual(openOwnerHandoverStore(path.join(stateDir, 'owner-handover.json')).snapshot().spaces, {})
  // Closed gate is NOT auto-resumed by clear.
  assert.equal(lifecycle.canAct(), false)
  assert.equal(lifecycle.phase(), 'disabled')
  const clearedLifecycle = lifecycle.snapshot()
  assert.deepEqual(clearedLifecycle.window.inFlight, [])
  assert.equal(clearedLifecycle.window.settings, null)
  assert.deepEqual(clearedLifecycle.reconciliations, [])
  assert.equal(clearedLifecycle.manualResume, null)
  assert.throws(() => lifecycle.recordReconciliation({ report: { entries: [] }, generation: beforeClear.generation }), { code: 'WINDOW_CHANGED' })
  assert.equal(fs.existsSync(path.join(stateDir, 'hive-cache')), false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8')).intakes.length, 0)
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'executions.json'), 'utf8')).executions.length, 0)
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'worktrees.json'), 'utf8')).worktrees.length, 0)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'consults.json'), 'utf8')).consults, {})
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'exchanges.json'), 'utf8')).exchanges, {})
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'reminders.json'), 'utf8')).reminders, {})
  assert.equal(fs.readFileSync(path.join(externalWorktree, 'code.txt'), 'utf8'), 'keep worktree')
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'cache', 'other-app.json'), 'utf8')).keep, true)
  // Manual resume contract still intact after clear while disabled.
  lifecycle.recordReconciliation({ report: { entries: [] }, settings: null })
  lifecycle.manualResume({ note: 'human' })
  assert.equal(lifecycle.canAct(), true)
  reminders.dispose()
  fs.rmSync(env.root, { recursive: true, force: true })
})

test('in-flight reminder scan parked before clear cannot write old rows back after clear', async () => {
  const env = setup()
  const stateDir = env.stateDir
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const remindersFile = path.join(stateDir, 'reminders.json')
  fs.writeFileSync(remindersFile, JSON.stringify({
    version: 1,
    reminders: { 'evt-1': { id: 'evt-1', eventId: 'evt-1', issueKey: 'acme/service#1', spaceId: env.space.id, status: 'sending', sessionId: 'sess-1', attempts: 1 } },
  }) + '\n')
  const parked = deferred()
  const ctx = { get: name => name === 'sessionController' ? { events: () => parked.promise } : null }
  const reminders = createReminderService({ ctx, stateDir, intakeStore, executionStore })
  const scanPromise = reminders.scan()
  // Park runScan inside nativeNoticeExists, then clear before resolving it.
  await new Promise(r => setImmediate(r))
  reminders.clearAll()
  parked.resolve({ records: [{ event: { type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'hive-reminder' }, content: [{ type: 'text', text: '[HIVE-REMINDER] {"reminderId":"evt-1"}' }] }] } } }] })
  await scanPromise
  assert.equal(reminders.ledger().size, 0)
  assert.deepEqual(JSON.parse(fs.readFileSync(remindersFile, 'utf8')).reminders, {})
  reminders.dispose()
  fs.rmSync(env.root, { recursive: true, force: true })
})

test('in-flight consult delivery and queued work cannot resurrect consults or routing after clear', async () => {
  const env = setup()
  const stateDir = env.stateDir
  const workspace = { id: 'ws-1', path: env.root, sessionIds: ['caller-sess-1', 'owner-sess-1'] }
  const space = { ...env.space, repo: { workspaceId: workspace.id, workspacePath: workspace.path, displayName: 'svc', repoName: 'svc', owner: { id: 'own-1', sessionId: 'owner-sess-1' } } }
  const store = { getSpace: id => (id === space.id ? space : undefined), listSpaces: () => [space] }
  const parked = deferred()
  let sessionHandler = null
  const ctx = {
    on: (name, fn) => { if (name === 'session/event') sessionHandler = fn },
    logger: { warn() {} },
    workspaceRegistry: { list: () => [workspace], get: id => id === workspace.id ? workspace : undefined },
    sessionController: { prompt: () => parked.promise },
  }
  const consult = createConsultService({ ctx, store, stateDir })
  const pending = consult.submitConsultation({ spaceId: space.id, fromSessionId: 'caller-sess-1', question: '边界调查' })
  await new Promise(r => setImmediate(r))
  const queuedBeforeClear = consult.retryReply({ spaceId: space.id, replyId: 'nonexistent' })
  consult.clearAll()
  parked.resolve({ accepted: true })
  const result = await pending
  assert.equal(result.cleared, true)
  await queuedBeforeClear.catch(() => {})
  // Old owner session reply after clear must not be recorded as orphan reply either.
  if (sessionHandler) sessionHandler({ id: 'owner-sess-1' }, { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'HIVE-REPLY {"consultId":"old"}' }] } } })
  await new Promise(r => setTimeout(r, 30))
  const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, 'consults.json'), 'utf8'))
  assert.deepEqual(onDisk.consults, {})
  assert.deepEqual(onDisk.replies, {})
  assert.deepEqual(onDisk.notices, {})
  assert.deepEqual(onDisk.orphanReplies, [])
  fs.rmSync(env.root, { recursive: true, force: true })
})

test('confirmed clear also empties live and persisted review/adjudication occupancy', async () => {
  const env = setup()
  const reviewPool = openReviewPool({
    filePath: path.join(env.stateDir, 'review-pool.json'), capacity: 2,
    start: async () => ({ accepted: true }),
  })
  await reviewPool.submit({ workKey: 'review:github.com/acme/service#1', kind: 'initial-review', spaceId: env.space.id })
  await reviewPool.submit({ workKey: 'adjudication:github.com/acme/service#2', kind: 'adjudication', spaceId: env.space.id })
  assert.equal(reviewPool.snapshot().occupancy, 2)
  const handler = createClearDataHandler({ store: env.store, stateDir: env.stateDir, userQuestions: env.userQuestions, reviewPool })
  env.answer.value = CONFIRM_CLEAR_LABEL
  const result = await handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  const live = reviewPool.snapshot()
  assert.equal(live.occupancy, 0)
  assert.deepEqual(live.entries, [])
  assert.deepEqual(live.settlements, [])
  const disk = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'review-pool.json'), 'utf8'))
  assert.deepEqual(disk.entries, [])
  assert.deepEqual(disk.settlements, [])
  assert.equal(disk.sequence, 0)
  assert.equal(disk.capacity, 2)
})

test('confirmed clear also resets owner arrangements in memory and on disk and fails closed when the ledger cannot clear', async () => {
  const env = setup()
  const stateDir = env.stateDir
  const REPO = 'github.com/acme-org/service-alpha'
  const arrangementStore = openOwnerArrangementStore(path.join(stateDir, 'owner-arrangements.json'))
  arrangementStore.put(createOwnerArrangement({ spaceId: env.space.id, repoKey: REPO, rootKey: `${REPO}#50`, rootTitle: '主管分配原单', tickets: [{ key: `${REPO}#51`, title: '子任务' }] }))
  assert.equal(arrangementStore.list().length, 1)
  const handler = createClearDataHandler({ store: env.store, arrangementStore, stateDir, userQuestions: env.userQuestions })
  // Cancel first: nothing on disk or in memory changes.
  env.answer.value = CANCEL_CLEAR_LABEL
  await handler({ rawInput: '', agent: { id: 'a1' }, signal: new AbortController().signal })
  assert.equal(arrangementStore.list().length, 1)
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'owner-arrangements.json'), 'utf8')).arrangements.length, 1)
  // Clear failure is reported and does not pretend success.
  const brokenStore = { clearAll: () => { throw new Error('ledger busy') } }
  const failing = createClearDataHandler({ store: env.store, arrangementStore: brokenStore, stateDir, userQuestions: env.userQuestions })
  env.answer.value = CONFIRM_CLEAR_LABEL
  const failed = await failing({ rawInput: '', agent: { id: 'a1' }, signal: new AbortController().signal })
  assert.equal(failed.kind, 'error')
  assert.match(failed.text, /Hive 存储清除失败/)
  // Confirm: live store, a freshly reopened store, and raw disk all read empty.
  env.answer.value = CONFIRM_CLEAR_LABEL
  const cleared = await handler({ rawInput: '', agent: { id: 'a1' }, signal: new AbortController().signal })
  assert.equal(cleared.kind, 'success')
  assert.deepEqual(arrangementStore.list(), [])
  assert.deepEqual(openOwnerArrangementStore(path.join(stateDir, 'owner-arrangements.json')).list(), [])
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'owner-arrangements.json'), 'utf8')).arrangements.length, 0)
})

test('registerClearDataCommand 传递并触发 pollService 运行时重置', async () => {
  const env = setup()
  env.answer.value = CONFIRM_CLEAR_LABEL
  let registered = null
  let resets = 0
  const ctx = {
    inject(deps, fn) {
      fn({ commands: { register(def) { registered = def } }, userQuestions: env.userQuestions })
    },
  }
  const { registerClearDataCommand } = await import('../plugin/dsh-ghost-hive/lib/clear-data.js')
  registerClearDataCommand(ctx, { store: env.store, stateDir: env.stateDir, pollStore: env.pollStore, pollService: { resetRuntime() { resets += 1 } } })
  assert.ok(registered, '命令已注册')
  const result = await registered.handler({ rawInput: '', agent: { id: 'agent-1' } })
  assert.equal(result.kind, 'success')
  assert.equal(resets, 1, '命令确认清除后调用 pollService.resetRuntime')
  fs.rmSync(env.root, { recursive: true, force: true })
})

test('/hive-clear-data 在确认后调用 reporting.clearAll 清理关键汇报台账，取消时不调用', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-clear-reporting-'))
  try {
    const stateDir = path.join(root, 'hive-state')
    fs.mkdirSync(stateDir, { recursive: true })
    const store = openHiveStore(path.join(stateDir, 'spaces.json'))
    store.createSpace({ name: 'Alpha' })
    const answer = { value: CANCEL_CLEAR_LABEL }
    const userQuestions = { ask: async request => ({ answers: [{ id: request.questions[0].id, selected: answer.value ? [answer.value] : [] }] }) }
    let clearAllCalls = 0
    const reporting = { clearAll: () => { clearAllCalls += 1 } }
    const handler = createClearDataHandler({ store, stateDir, userQuestions, reporting })
    await handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
    assert.equal(clearAllCalls, 0, '取消时不清理汇报台账')
    answer.value = CONFIRM_CLEAR_LABEL
    const result = await handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
    assert.equal(result.kind, 'success')
    assert.equal(clearAllCalls, 1, '确认后清理汇报台账')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('/hive-clear-data also clears the formal task-return ledger', async () => {
  const env = setup()
  const ledgerFile = path.join(env.stateDir, 'task-return.json')
  fs.writeFileSync(ledgerFile, JSON.stringify({ version: 1, receipts: { r1: { summary: 'x' } }, byIssue: { 'a#1': {} } }))
  let cleared = 0
  const handler = createClearDataHandler({
    store: env.store, stateDir: env.stateDir, userQuestions: env.userQuestions,
    taskReturn: { clearAll() { cleared += 1; fs.rmSync(ledgerFile, { force: true }) } },
  })
  env.answer.value = CONFIRM_CLEAR_LABEL
  const result = await handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.equal(cleared, 1)
  assert.equal(fs.existsSync(ledgerFile), false)
  fs.rmSync(env.root, { recursive: true, force: true })
})

test('confirmed /hive-clear-data resets coalesce buffers on timers, in memory and on disk via both handler and command registration', async t => {
  for (const useCommandRegistration of [false, true]) {
    const env = setup()
    t.after(() => fs.rmSync(env.root, { recursive: true, force: true }))
    const prompts = []
    const coalesce = createCoalesceService({
      ctx: { sessionController: { async prompt(req) { prompts.push(req); return { accepted: true } } } },
      stateDir: env.stateDir,
      debounceMs: 40,
    })
    t.after(() => coalesce.dispose())
    await coalesce.submit({ kind: 'progress', id: 'c-clear-1', toSessionId: 'sess-a', spaceId: env.space.id, message: '清除前缓冲进展' })
    assert.equal(coalesce.status().items.length, 1)
    const coalesceFile = path.join(env.stateDir, 'coalesce.json')
    assert.ok(fs.existsSync(coalesceFile))

    let handler
    if (useCommandRegistration) {
      const registered = []
      const fakeCtx = {
        userQuestions: env.userQuestions,
        commands: { register(def) { registered.push(def) } },
        inject(_deps, cb) { cb(this) },
      }
      registerClearDataCommand(fakeCtx, { store: env.store, coalesce, stateDir: env.stateDir })
      assert.equal(registered.length, 1)
      assert.equal(registered[0].name, 'hive-clear-data')
      handler = registered[0].handler
    } else {
      handler = createClearDataHandler({ store: env.store, coalesce, stateDir: env.stateDir, userQuestions: env.userQuestions })
    }
    env.answer.value = CANCEL_CLEAR_LABEL
    await handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
    assert.equal(coalesce.status().items.length, 1, 'cancelled clear leaves coalesce queue intact')

    env.answer.value = CONFIRM_CLEAR_LABEL
    const result = await handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
    assert.equal(result.kind, 'success')
    assert.equal(coalesce.status().items.length, 0, 'coalesce in-memory items cleared')
    assert.equal(coalesce.status().batches.length, 0, 'coalesce in-memory batches cleared')
    const disk = JSON.parse(fs.readFileSync(coalesceFile, 'utf8'))
    assert.deepEqual(disk.items, {})
    assert.deepEqual(disk.batches, {})
    await new Promise(r => setTimeout(r, 90))
    assert.equal(prompts.length, 0, 'coalesce debounce timer was cancelled by clearAll')
    assert.deepEqual(JSON.parse(fs.readFileSync(coalesceFile, 'utf8')).items, {})
  }
})
