import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { resumeManagement } from '../resume-management.mjs'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { openOwnerArrangementStore } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement-store.js'
import { createOwnerArrangement } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement.js'
import { executeOwnerArrange } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement-service.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { prepareIssuePlan } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'
import { createUserModuleFixture, savePlanBaseline } from '../fixtures/user-module-coordination.mjs'

function createFakePlanSync(f, { handler = null } = {}) {
  const calls = []
  async function syncIssuePlan(args) {
    calls.push(structuredClone({ reference: args.reference, action: args.action, plan: args.plan, record: args.record ?? null }))
    if (typeof handler === 'function') {
      const override = await handler(args, calls)
      if (override !== undefined) return override
    }
    const ref = parseIssueReference(args.reference)
    const prepared = prepareIssuePlan(ref, args.plan)
    savePlanBaseline({
      workRecordStore: f.workRecordStore,
      spaceId: f.space.id,
      repo: f.repo,
      number: ref.number,
      planInput: args.plan,
      status: 'verified',
      sessionId: args.agent?.session?.id ?? 'session-owner-1',
    })
    return {
      status: 'verified',
      wrote: true,
      verified: true,
      ref,
      comment: { rawId: `comment-${ref.number}`, url: `${ref.url}#issuecomment-${ref.number}`, digest: prepared.digest },
      plan: prepared,
    }
  }
  return { syncIssuePlan, calls }
}

function seedTwoRoots(f) {
  f.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '协调主单 A：登录',
    children: [
      { number: 101, title: '实现登录' },
      { number: 102, title: '登录辅助' },
    ],
    sessionId: 'session-manager-a',
  })
  f.takeoverMainPlan({
    mainNumber: 200,
    mainTitle: '协调主单 B：重置密码',
    children: [{ number: 201, title: '实现重置密码' }],
    sessionId: 'session-manager-a',
  })
  f.savePlan({
    number: 101,
    planInput: { goal: '登录', steps: [{ id: 's1', status: 'in_progress', title: '实现登录 · 范围：src/auth/login.js, src/auth/session.js' }] },
  })
  f.savePlan({
    number: 102,
    planInput: { goal: '登录辅助', steps: [{ id: 'a1', status: 'pending', title: '辅助 · 范围：src/auth/login.js' }] },
  })
  f.savePlan({
    number: 201,
    planInput: { goal: '重置密码', steps: [{ id: 'r1', status: 'pending', title: '重置密码 · 范围：src/auth/reset-password.js, src/auth/session.js' }] },
  })
}

function settleExec(f, execId, { status = 'settled', deliveries = null } = {}) {
  f.executionStore.update(execId, rec => {
    rec.seats = rec.seats.map(seat => ({
      ...seat,
      status: 'released',
      releasedAt: '2026-12-25T02:00:00.000Z',
      releaseReason: 'settled',
      releaseCount: 1,
    }))
    rec.deliveries = deliveries ?? [{
      id: 'd101',
      sessionId: rec.sessionId,
      status: 'observed',
      endKind: 'completed',
      endSeq: 12,
      requestedAt: '2026-12-25T01:00:00.000Z',
      observedAt: '2026-12-25T02:00:00.000Z',
    }]
    rec.status = status
  })
}

function baseDeps(f, syncIssuePlan, extra = {}) {
  return {
    listSpaces: opts => f.hiveStore.listSpaces(opts),
    workspaceRegistry: f.workspaceRegistry,
    intakeStore: f.intakeStore,
    executionStore: f.executionStore,
    arrangementStore: f.arrangementStore,
    worktreeStore: f.worktreeStore,
    workRecordStore: f.workRecordStore,
    agent: f.ownerAgent(),
    syncIssuePlan,
    ...extra,
  }
}

test('H2 atomic putMany rejects partial batch on revision conflict or invalid record without mutating memory or disk', t => {
  const f = createUserModuleFixture(t)
  const fullKey = n => `${f.repo.repoKey}#${n}`
  const ledgerPath = path.join(f.stateDir, 'owner-arrangements.json')

  const arr100 = createOwnerArrangement({
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    rootKey: fullKey(100),
    ownerId: f.space.repo.owner.id,
    ownerSessionId: 'session-owner-1',
    tickets: [{ key: fullKey(101), title: '实现登录', role: 'child' }],
  })
  f.arrangementStore.put(arr100)
  const beforeDisk = fs.readFileSync(ledgerPath, 'utf8')
  const beforeMem = f.arrangementStore.list()

  assert.equal(typeof f.arrangementStore.putMany, 'function', 'arrangementStore must expose atomic putMany')

  const arr200 = createOwnerArrangement({
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    rootKey: fullKey(200),
    ownerId: f.space.repo.owner.id,
    ownerSessionId: 'session-owner-1',
    tickets: [{ key: fullKey(201), title: '实现重置密码', role: 'child' }],
  })
  const arr100Stale = { ...arr100, revision: 2, note: 'stale-write' }
  assert.throws(
    () => f.arrangementStore.putMany([
      { record: arr200, expectedRevision: null },
      { record: arr100Stale, expectedRevision: 99 },
    ]),
    err => err.code === 'ARRANGEMENT_REVISION_CONFLICT',
  )
  assert.equal(fs.readFileSync(ledgerPath, 'utf8'), beforeDisk, 'disk ledger must stay byte-identical on failed putMany')
  assert.deepEqual(f.arrangementStore.list(), beforeMem, 'in-memory arrangements must stay unchanged on failed putMany')

  // Invalid record in 2nd position must also leave 1st record uncommitted.
  assert.throws(
    () => f.arrangementStore.putMany([
      { record: arr200, expectedRevision: null },
      { record: { ...arr100, schemaVersion: 999 }, expectedRevision: 1 },
    ]),
    err => err.code === 'ARRANGEMENT_STORE_INVALID',
  )
  assert.equal(fs.readFileSync(ledgerPath, 'utf8'), beforeDisk)
  assert.deepEqual(f.arrangementStore.list(), beforeMem)

  // Valid batch commits both records in one atomic write.
  const arr100Next = { ...arr100, revision: 2, note: 'atomic-ok' }
  const saved = f.arrangementStore.putMany([
    { record: arr200, expectedRevision: null },
    { record: arr100Next, expectedRevision: 1 },
  ])
  assert.equal(saved.length, 2)
  const reloaded = openOwnerArrangementStore(ledgerPath)
  assert.equal(reloaded.getByRoot(fullKey(200))?.tickets?.length, 2)
  assert.equal(reloaded.getByRoot(fullKey(100))?.revision, 2)
  assert.equal(reloaded.getByRoot(fullKey(100))?.note, 'atomic-ok')
})

test('H2 cross-root handoff commits atomically and leaves both arrangements intact if otherRoot revision conflicts', async t => {
  const f = createUserModuleFixture(t)
  seedTwoRoots(f)
  const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`
  const fullKey = n => `${f.repo.repoKey}#${n}`
  const fakeSync = createFakePlanSync(f)

  const wt101 = f.createTicketWorktree({ number: 101, branch: 'hive/101-login' })
  const exec101 = f.registerRunningExecution({
    number: 101,
    sessionId: 'session-exec-login',
    worktreePath: wt101.wtPath,
    branch: 'hive/101-login',
    worktreeId: wt101.wtRecord.id,
    status: 'active',
  })
  await executeOwnerArrange({
    ...baseDeps(f, fakeSync.syncIssuePlan),
    reference: refText(100),
    tickets: [{
      reference: refText(101),
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), reason: '登录先写' }],
    }],
  })
  settleExec(f, exec101.id)

  // Bump #100 revision right after remote plan sync finishes, before local atomic commit.
  let bumped = false
  const racingSync = async args => {
    const res = await fakeSync.syncIssuePlan(args)
    if (!bumped && args.reference === refText(101)) {
      bumped = true
      const cur = f.arrangementStore.getByRoot(fullKey(100))
      cur.revision += 1
      cur.note = 'concurrent-other-root-update'
      f.arrangementStore.put(cur, { expectedRevision: 1 })
    }
    return res
  }

  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, racingSync),
      reference: refText(200),
      tickets: [{
        reference: refText(201),
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), handoffFrom: refText(101), reason: '跨主单交接' }],
      }],
    }),
    err => err.code === 'ARRANGEMENT_REVISION_CONFLICT',
  )
  assert.equal(f.arrangementStore.getByRoot(fullKey(200)), null, 'new root must NOT be committed when otherRoot conflicts')
  assert.equal(f.arrangementStore.getByRoot(fullKey(100)).revision, 2)
  assert.equal(f.arrangementStore.getByRoot(fullKey(100)).tickets.find(x => x.key === fullKey(101)).coordination[0].writer, fullKey(101))
  assert.equal(f.arrangementStore.listCoordinationSyncHolds().length, 1)
})

test('H2 releaseWriter does NOT release old worktree lock when conflict check, plan sync, or atomic save fails, and releases on success', async t => {
  const f = createUserModuleFixture(t)
  seedTwoRoots(f)
  const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`
  const fullKey = n => `${f.repo.repoKey}#${n}`
  const fakeSync = createFakePlanSync(f)

  const wt101 = f.createTicketWorktree({ number: 101, branch: 'hive/101-login' })
  const wt101Id = wt101.wtRecord.record?.id ?? wt101.wtRecord.id
  f.worktreeStore.update(wt101Id, next => {
    next.sharedDelivery = { key: 'auth-shared', primaryIssueKey: fullKey(101), baseCommit: f.baseCommit, mode: 'serial' }
    next.writer = { issueKey: fullKey(101), sessionId: 'session-exec-login', acquiredAt: '2026-12-25T01:00:00.000Z', reason: 'initial' }
  })
  const exec101 = f.registerRunningExecution({
    number: 101,
    sessionId: 'session-exec-login',
    worktreePath: wt101.wtPath,
    branch: 'hive/101-login',
    worktreeId: wt101Id,
    status: 'active',
  })

  await executeOwnerArrange({
    ...baseDeps(f, fakeSync.syncIssuePlan),
    reference: refText(100),
    tickets: [
      { reference: refText(101), sharedDelivery: { mode: 'serial', key: 'auth-shared' }, coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), reason: '登录先写' }] },
      { reference: refText(102) },
    ],
  })
  settleExec(f, exec101.id)

  // (a) Conflict check failure (trying to make #102 single-writer without handoffFrom while releasing #101's worktree lock).
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, fakeSync.syncIssuePlan),
      reference: refText(100),
      adjustments: [
        { reference: refText(101), releaseWriter: true, note: '尝试提前放锁' },
        { reference: refText(102), coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(102), reason: '无 handoff 冲突' }] },
      ],
    }),
    err => err.code === 'SHARED_PART_WRITER_CONFLICT',
  )
  assert.equal(f.worktreeStore.getWriter(wt101Id)?.issueKey, fullKey(101), 'writer lock must stay held on conflict check failure')

  // (b) Plan sync failure while releasing #101's lock.
  const failingSync = createFakePlanSync(f, {
    handler: async () => ({ status: 'needs-decision', wrote: false, verified: false, gap: { code: 'plan-conflict', message: '计划冲突' } }),
  })
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, failingSync.syncIssuePlan),
      reference: refText(100),
      adjustments: [
        { reference: refText(101), releaseWriter: true, coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), doNotModify: ['src/auth/bind-email.js'], reason: '同步将失败' }] },
      ],
    }),
    err => err.code === 'PLAN_SYNC_CONFLICT',
  )
  assert.equal(f.worktreeStore.getWriter(wt101Id)?.issueKey, fullKey(101), 'writer lock must stay held on plan sync failure')

  // (c) Persist / revision conflict failure while releasing #101's lock.
  let bumped = false
  const bumpAfterSync = async args => {
    const res = await fakeSync.syncIssuePlan(args)
    if (!bumped) {
      bumped = true
      const cur = f.arrangementStore.getByRoot(fullKey(100))
      cur.revision += 1
      cur.note = 'concurrent-update'
      f.arrangementStore.put(cur, { expectedRevision: 1 })
    }
    return res
  }
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, bumpAfterSync),
      reference: refText(100),
      adjustments: [
        { reference: refText(101), releaseWriter: true, coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), doNotModify: ['src/auth/reset-password.js'], reason: '落盘将冲突' }] },
      ],
    }),
    err => err.code === 'ARRANGEMENT_REVISION_CONFLICT',
  )
  assert.equal(f.worktreeStore.getWriter(wt101Id)?.issueKey, fullKey(101), 'writer lock must stay held on persist failure')

  // (d) Success path releases lock cleanly once checks, plan sync, and atomic save all succeed.
  const released = await executeOwnerArrange({
    ...baseDeps(f, fakeSync.syncIssuePlan),
    reference: refText(100),
    adjustments: [
      { reference: refText(101), releaseWriter: true, note: '已停稳交还写锁' },
    ],
  })
  assert.equal(released.writerReleases[0].released, true)
  assert.equal(f.worktreeStore.getWriter(wt101Id), null)
})

test('H2 quiescence verifies native session running, queued, pendingInput, unreadable, and execution active/in-flight delivery even when seat is released', async t => {
  const f = createUserModuleFixture(t)
  seedTwoRoots(f)
  const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`
  const fullKey = n => `${f.repo.repoKey}#${n}`
  const fakeSync = createFakePlanSync(f)

  const wt101 = f.createTicketWorktree({ number: 101, branch: 'hive/101-login' })
  const exec101 = f.registerRunningExecution({
    number: 101,
    sessionId: 'session-exec-login',
    worktreePath: wt101.wtPath,
    branch: 'hive/101-login',
    worktreeId: wt101.wtRecord.id,
    status: 'active',
  })
  await executeOwnerArrange({
    ...baseDeps(f, fakeSync.syncIssuePlan),
    reference: refText(100),
    tickets: [{
      reference: refText(101),
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(101), reason: '登录独占' }],
    }],
  })

  // Case 1: seat released and delivery completed, BUT execution.status is still 'active' -> MUST reject.
  settleExec(f, exec101.id, { status: 'active' })
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, fakeSync.syncIssuePlan),
      reference: refText(200),
      tickets: [{
        reference: refText(201),
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), handoffFrom: refText(101), reason: '试图交接' }],
      }],
    }),
    err => err.code === 'SHARED_PART_WRITER_NOT_SETTLED',
  )

  // Case 2: settled status, BUT an earlier non-superseded delivery is still accepted without endSeq -> MUST reject.
  settleExec(f, exec101.id, {
    status: 'settled',
    deliveries: [
      { id: 'd-old', sessionId: 'session-exec-login', status: 'accepted', endKind: null, endSeq: null, requestedAt: '2026-12-25T00:30:00.000Z' },
      { id: 'd-new', sessionId: 'session-exec-login', status: 'observed', endKind: 'completed', endSeq: 12, requestedAt: '2026-12-25T01:00:00.000Z', observedAt: '2026-12-25T02:00:00.000Z' },
    ],
  })
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, fakeSync.syncIssuePlan),
      reference: refText(200),
      tickets: [{
        reference: refText(201),
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), handoffFrom: refText(101), reason: '试图交接' }],
      }],
    }),
    err => err.code === 'SHARED_PART_WRITER_NOT_SETTLED',
  )

  // Now execution is settled and deliveries are all observed/completed; probe native session states via sessionController.
  settleExec(f, exec101.id, { status: 'settled' })
  const badStates = [
    { running: true, queue: [], pendingInput: [] },
    { running: false, queue: [{ id: 'q1' }], pendingInput: [] },
    { running: false, queue: [], pendingInput: ['approval-1'] },
    { running: false, queued: true, pendingInput: [] },
    new Error('session RPC timeout'),
  ]
  for (const state of badStates) {
    const sessionController = {
      state: async () => {
        if (state instanceof Error) throw state
        return state
      },
    }
    await assert.rejects(
      () => executeOwnerArrange({
        ...baseDeps(f, fakeSync.syncIssuePlan, { sessionController }),
        reference: refText(200),
        tickets: [{
          reference: refText(201),
          coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), handoffFrom: refText(101), reason: '原生未停稳' }],
        }],
      }),
      err => err.code === 'SHARED_PART_WRITER_NOT_SETTLED',
    )
    assert.equal(f.arrangementStore.getByRoot(fullKey(200)), null)
    assert.equal(f.arrangementStore.getByRoot(fullKey(100)).tickets.find(x => x.key === fullKey(101)).coordination[0].writer, fullKey(101))
  }

  // Also verify native session state blocks releaseWriter when seat is released!
  const wt101Id = wt101.wtRecord.record?.id ?? wt101.wtRecord.id
  f.worktreeStore.update(wt101Id, next => {
    next.sharedDelivery = { key: 'auth-shared', primaryIssueKey: fullKey(101), baseCommit: f.baseCommit, mode: 'serial' }
    next.writer = { issueKey: fullKey(101), sessionId: 'session-exec-login', acquiredAt: '2026-12-25T01:00:00.000Z', reason: 'initial' }
  })
  await assert.rejects(
    () => executeOwnerArrange({
      ...baseDeps(f, fakeSync.syncIssuePlan, { sessionController: { state: async () => ({ running: false, queue: [{ id: 'q1' }], pendingInput: [] }) } }),
      reference: refText(100),
      adjustments: [{ reference: refText(101), releaseWriter: true }],
    }),
    err => err.code === 'SHARED_PART_WRITER_NOT_SETTLED',
  )
  assert.equal(f.worktreeStore.getWriter(wt101Id)?.issueKey, fullKey(101))

  // Release lock cleanly, then idle native session allows handoff to succeed end-to-end.
  f.worktreeStore.releaseWriter(wt101Id, { issueKey: fullKey(101), reason: 'released-after-idle' })
  const handedOff = await executeOwnerArrange({
    ...baseDeps(f, fakeSync.syncIssuePlan, { sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) } }),
    reference: refText(200),
    tickets: [{
      reference: refText(201),
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: refText(201), handoffFrom: refText(101), reason: '已核实原生空闲' }],
    }],
  })
  assert.equal(handedOff.handoffs.length, 1)
  assert.equal(f.arrangementStore.getByRoot(fullKey(200)).revision, 1)
  assert.equal(f.arrangementStore.getByRoot(fullKey(100)).revision, 2)
  assert.equal(f.arrangementStore.getByRoot(fullKey(100)).tickets.find(x => x.key === fullKey(101)).coordination[0].writer, fullKey(201))
})

test('H2 real apply() hive_owner_arrange_tasks wires sessionController and blocks lock release when session is running, queued, or unreadable/missing', async t => {
  const prevProfileDir = process.env.DSH_PROFILE_DIR
  delete process.env.DSH_PROFILE_DIR
  t.after(() => {
    if (prevProfileDir === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = prevProfileDir
  })
  const f = createUserModuleFixture(t)
  seedTwoRoots(f)
  const refText = n => `${f.repo.owner}/${f.repo.repo}#${n}`
  const fullKey = n => `${f.repo.repoKey}#${n}`
  const wt101 = f.createTicketWorktree({ number: 101, branch: 'hive/101-login' })
  const wt101Id = wt101.wtRecord.record?.id ?? wt101.wtRecord.id
  f.worktreeStore.update(wt101Id, next => {
    next.sharedDelivery = { key: 'auth-shared', primaryIssueKey: fullKey(101), baseCommit: f.baseCommit, mode: 'serial' }
    next.writer = { issueKey: fullKey(101), sessionId: 'session-exec-login', acquiredAt: '2026-12-25T01:00:00.000Z', reason: 'initial' }
  })
  const exec101 = f.registerRunningExecution({
    number: 101,
    sessionId: 'session-exec-login',
    worktreePath: wt101.wtPath,
    branch: 'hive/101-login',
    worktreeId: wt101Id,
    status: 'active',
  })
  settleExec(f, exec101.id)
  f.arrangementStore.put(createOwnerArrangement({
    spaceId: f.space.id,
    repoKey: f.repo.repoKey,
    rootKey: fullKey(100),
    ownerId: f.space.repo.owner.id,
    ownerSessionId: 'session-owner-1',
    tickets: [{
      key: fullKey(101),
      title: '实现登录',
      role: 'child',
      sharedDelivery: { mode: 'serial', key: 'auth-shared' },
    }],
  }))

  let sessionControllerValue = {
    state: async () => ({ running: true, queue: [], pendingInput: [] }),
  }
  const captured = []
  let catalogSource = null
  const noop = () => {}
  const stubs = {
    tools: { include: s => { catalogSource = s }, register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: f.workspaceRegistry,
    get sessionController() { return sessionControllerValue },
    sessions: {},
    agents: {},
    permissionPresets: {},
    llm: {},
    jobs: {},
    subagents: {},
    commands: { register: noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop,
    emit: noop,
    effect: noop,
    reflect: { provide: noop },
    [Context.services]: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, { stateDir: f.stateDir, workRecordAutoRecovery: false })
  const allTools = catalogSource ? catalogSource.getAll() : captured
  const lifecycleTool = allTools.find(item => item.name === 'hive_lifecycle')
  assert.ok(lifecycleTool, 'hive_lifecycle must be registered by apply()')
  await resumeManagement(lifecycleTool, 'session-manager-a', f.repo.workspacePath)
  const arrangeTool = allTools.find(item => item.name === 'hive_owner_arrange_tasks')
  assert.ok(arrangeTool, 'hive_owner_arrange_tasks must be registered by apply()')
  const host = getHostEntry('dsh-ghost-hive')

  // 1) Native session still running -> MUST block release and keep writer lock.
  let stateCalls = 0
  sessionControllerValue = { state: async () => { stateCalls += 1; return { running: true, queue: [], pendingInput: [] } } }
  await assert.rejects(
    () => arrangeTool.execute({
      reference: refText(100),
      adjustments: [{ reference: refText(101), releaseWriter: true, note: '尝试在途放锁' }],
    }, { agent: f.ownerAgent() }),
    err => err.code === 'SHARED_PART_WRITER_NOT_SETTLED' && /原生会话/.test(err.message),
  )
  assert.equal(stateCalls, 1)
  assert.equal(host.worktreeStore.getWriter(wt101Id)?.issueKey, fullKey(101))

  // 2) Native session has queued work -> MUST block release and keep writer lock.
  sessionControllerValue = { state: async () => { stateCalls += 1; return { running: false, queue: [{ id: 'q1' }], pendingInput: [] } } }
  await assert.rejects(
    () => arrangeTool.execute({
      reference: refText(100),
      adjustments: [{ reference: refText(101), releaseWriter: true, note: '排队中放锁' }],
    }, { agent: f.ownerAgent() }),
    err => err.code === 'SHARED_PART_WRITER_NOT_SETTLED' && /原生会话/.test(err.message),
  )
  assert.equal(stateCalls, 2)
  assert.equal(host.worktreeStore.getWriter(wt101Id)?.issueKey, fullKey(101))

  // 3) Missing sessionController / missing .state -> MUST fail closed and keep writer lock!
  sessionControllerValue = undefined
  await assert.rejects(
    () => arrangeTool.execute({
      reference: refText(100),
      adjustments: [{ reference: refText(101), releaseWriter: true, note: '缺控制器放锁' }],
    }, { agent: f.ownerAgent() }),
    err => err.code === 'SHARED_PART_WRITER_NOT_SETTLED' && /sessionController\.state/.test(err.message),
  )
  assert.equal(host.worktreeStore.getWriter(wt101Id)?.issueKey, fullKey(101))

  sessionControllerValue = {}
  await assert.rejects(
    () => arrangeTool.execute({
      reference: refText(100),
      adjustments: [{ reference: refText(101), releaseWriter: true, note: '无 state 方法放锁' }],
    }, { agent: f.ownerAgent() }),
    err => err.code === 'SHARED_PART_WRITER_NOT_SETTLED' && /sessionController\.state/.test(err.message),
  )
  assert.equal(host.worktreeStore.getWriter(wt101Id)?.issueKey, fullKey(101))

  // 4) Idle native session -> release succeeds cleanly via the real tool.
  sessionControllerValue = { state: async () => { stateCalls += 1; return { running: false, queue: [], pendingInput: [] } } }
  const released = await arrangeTool.execute({
    reference: refText(100),
    adjustments: [{ reference: refText(101), releaseWriter: true, note: '空闲后交还写锁' }],
  }, { agent: f.ownerAgent() })
  assert.equal(released.writerReleases[0].released, true)
  assert.equal(stateCalls, 3)
  assert.equal(host.worktreeStore.getWriter(wt101Id), null)
})
