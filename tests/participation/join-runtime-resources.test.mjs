import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openParticipationStore } from '../../plugin/dsh-ghost-hive/lib/participation.js'
import { openExclusiveResourceStore } from '../../plugin/dsh-ghost-hive/lib/exclusive-resources.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { planIdleWorktreeCleanup } from '../../plugin/dsh-ghost-hive/lib/cleanup.js'
import { planSessionArchives } from '../../plugin/dsh-ghost-hive/lib/cleanup-session-archive.js'
import { buildBoardSnapshot } from '../../plugin/dsh-ghost-hive/lib/board.js'
import { prepareIssuePlan, parseIssuePlan } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { resumeManagement } from '../resume-management.mjs'

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }

async function makeJoinRuntimeHarness(t, { capacity = 2 } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join-runtime-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wsDir = path.join(root, 'repo')
  fs.mkdirSync(wsDir, { recursive: true })
  fs.writeFileSync(path.join(wsDir, '.ghswitch'), 'alice\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: wsDir, env: GIT_ENV })
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/example.git'], { cwd: wsDir, env: GIT_ENV })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: wsDir, env: GIT_ENV })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: wsDir, env: GIT_ENV })
  fs.writeFileSync(path.join(wsDir, 'README.md'), 'init\n')
  execFileSync('git', ['add', 'README.md'], { cwd: wsDir, env: GIT_ENV })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: wsDir, env: GIT_ENV })
  const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wsDir, env: GIT_ENV, encoding: 'utf8' }).trim()

  const wtDir = path.join(root, 'wt-1')
  execFileSync('git', ['worktree', 'add', '-b', 'task/1', wtDir, 'HEAD'], { cwd: wsDir, env: GIT_ENV })
  fs.writeFileSync(path.join(wtDir, '.ghswitch'), 'alice\n')

  const stateDir = path.join(root, 'state')
  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hive.createSpace({ name: 'join-runtime' })
  hive.bindWorkspace({
    spaceId: created.id,
    workspace: { id: 'ws-main', title: 'example', path: wsDir },
    repoFacts: {
      gitRoot: wsDir, repoName: 'example',
      remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' },
      devBranch: { name: 'main', source: 'remote', ref: 'refs/remotes/origin/main', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  hive.setManagerSession({ spaceId: created.id, sessionId: 'mgr-1' })
  hive.setOwnerSession({ spaceId: created.id, sessionId: 'owner-1', workspaceId: 'ws-main' })
  const space = hive.getSpace(created.id)
  const ref = parseIssueReference('acme/example#1')
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))

  intakeStore.takeOver({
    space, ref,
    issue: { url: ref.url, title: '联合集成工单 #1', state: 'OPEN', labels: [], bodyExcerpt: '## 验收标准\n- [ ] 验证通过\n', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
    sessionId: 'mgr-1', startRequested: true,
    queue: { ready: true, blockers: [] },
  })
  const { record: execRec } = executionStore.acquireSeat({
    space: { id: space.id, name: space.name },
    intake: { host: 'github.com', owner: 'acme', repo: 'example', repoKey: ref.repoKey, number: 1 },
    slot: { slotId: 'slot-dev-1', status: 'granted', issueKey: ref.key, spaceId: space.id, resources: [] },
  })
  executionStore.update(execRec.id, next => {
    next.sessionId = 'exec-1'
    next.originalSessionId = 'exec-1'
    next.worktreePath = wtDir
    next.branch = 'task/1'
    next.status = 'active'
    next.sessions = [{ sessionId: 'exec-1', replaces: null, openedAt: '2026-12-29T00:00:00Z', reason: 'initial' }]
  })
  worktreeStore.register({
    spaceId: space.id, repoKey: ref.repoKey, number: 1, repoIdentity: wsDir,
    branch: 'task/1', path: wtDir, baseRef: 'refs/heads/main', baseCommit,
    status: 'ready', creation: { completed: true },
    initialization: { status: 'done', attempts: 1, hook: null, lastExitCode: 0, lastOutput: null },
  })

  const sessionCwds = new Map([
    ['mgr-1', wsDir], ['owner-1', wsDir], ['exec-1', wtDir],
    ['part-1', wsDir], ['part-2', wsDir],
  ])
  const sessionOverrides = new Map()
  const ghStatePath = path.join(root, 'gh-state.json')
  const writeGhState = st => fs.writeFileSync(ghStatePath, JSON.stringify(st))
  const readGhState = () => JSON.parse(fs.readFileSync(ghStatePath, 'utf8'))
  writeGhState({ viewer: 'alice', offline: false, nextCommentId: 100, commentsByIssue: { 1: [] } })

  const binDir = path.join(root, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  fs.writeFileSync(path.join(binDir, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const st = JSON.parse(fs.readFileSync(${JSON.stringify(ghStatePath)}, 'utf8'));
if (st.offline) { console.error('connect ECONNREFUSED'); process.exit(1); }
if (args[0] === 'issue' && args[1] === 'comment') {
  const n = args[2];
  const bodyIdx = args.indexOf('--body-file');
  const body = fs.readFileSync(args[bodyIdx + 1], 'utf8');
  const id = st.nextCommentId++;
  const url = 'https://github.com/acme/example/issues/' + n + '#issuecomment-' + id;
  const item = { id, html_url: url, body, user: { login: st.viewer } };
  st.commentsByIssue[n] = [...(st.commentsByIssue[n] || []), item];
  fs.writeFileSync(${JSON.stringify(ghStatePath)}, JSON.stringify(st));
  console.log(url);
  process.exit(0);
}
const mi = args.indexOf('--method');
const method = mi >= 0 ? args[mi + 1] : 'GET';
const target = args.find(a => a === 'user' || a.startsWith('repos/'));
if (method === 'GET' && target === 'user') { console.log(st.viewer); process.exit(0); }
if (method === 'GET' && target === 'repos/acme/example') { console.log(JSON.stringify({ full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } })); process.exit(0); }
const cleanTarget = typeof target === 'string' ? target.split('?')[0] : '';
const parts = cleanTarget ? cleanTarget.split('/') : [];
const isIssue = parts.length === 5 && parts[0] === 'repos' && parts[1] === 'acme' && parts[2] === 'example' && parts[3] === 'issues' && parts[4] !== 'comments';
if (method === 'GET' && isIssue) { const n = parts[4]; const list = st.commentsByIssue[n] || []; console.log(JSON.stringify({ number: Number(n), title: '联合集成', state: 'open', locked: false, comments: list.length, html_url: 'https://github.com/acme/example/issues/' + n, body: '正文' })); process.exit(0); }
const isComments = parts.length === 6 && parts[0] === 'repos' && parts[1] === 'acme' && parts[2] === 'example' && parts[3] === 'issues' && parts[5] === 'comments';
if (method === 'GET' && isComments) { const n = parts[4]; console.log(JSON.stringify([st.commentsByIssue[n] || []])); process.exit(0); }
if (method === 'POST' && isComments) {
  const n = parts[4];
  const body = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8')).body;
  const id = st.nextCommentId++;
  const item = { id, html_url: 'https://github.com/acme/example/issues/' + n + '#issuecomment-' + id, body, user: { login: st.viewer } };
  st.commentsByIssue[n] = [...(st.commentsByIssue[n] || []), item];
  fs.writeFileSync(${JSON.stringify(ghStatePath)}, JSON.stringify(st));
  console.log(JSON.stringify(item));
  process.exit(0);
}
const isPatchComment = parts.length === 6 && parts[0] === 'repos' && parts[1] === 'acme' && parts[2] === 'example' && parts[3] === 'issues' && parts[4] === 'comments';
if (method === 'PATCH' && isPatchComment) {
  const id = Number(parts[5]);
  const body = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8')).body;
  let found = null;
  for (const list of Object.values(st.commentsByIssue)) { const hit = list.find(c => c.id === id); if (hit) { hit.body = body; found = hit; break; } }
  if (!found) { console.error('not found'); process.exit(1); }
  fs.writeFileSync(${JSON.stringify(ghStatePath)}, JSON.stringify(st));
  console.log(JSON.stringify(found));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 })

  const savedEnv = { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_CONFIG_DIR: process.env.GH_CONFIG_DIR, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM }
  process.env.PATH = binDir + ':' + savedEnv.PATH
  delete process.env.GH_TOKEN
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_CONFIG_DIR
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => { for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })

  const confirmedEvents = []
  const inboxEvents = new Map()
  const disposers = []
  let source = null
  const noop = () => {}
  const workspaces = [{ id: 'ws-main', title: 'example', path: wsDir, sessionIds: [...sessionCwds.keys()] }]
  const stubs = {
    tools: { include(s) { source = s }, register: noop },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => workspaces, get: id => workspaces.find(w => w.id === id) ?? null },
    sessions: {
      get: id => sessionCwds.has(id)
        ? { id, header: { id, cwd: sessionCwds.get(id) }, snapshotEvents: () => inboxEvents.get(id) ?? [], ...(sessionOverrides.get(id) ?? {}) }
        : null,
      list: () => [...sessionCwds.keys()].map(id => ({ id, header: { id, cwd: sessionCwds.get(id) }, ...(sessionOverrides.get(id) ?? {}) })),
    },
    sessionController: {
      prompt: async req => {
        const list = inboxEvents.get(req.sessionId) ?? []
        list.push({ type: 'user/message', seq: list.length + 1, data: { source: { rpcId: req.requestId }, content: req.content } })
        inboxEvents.set(req.sessionId, list)
        return { accepted: true, userSeq: list.length }
      },
      events: async ({ sessionId }) => {
        if (!inboxEvents.has(sessionId)) throw new Error('events unavailable')
        return { items: inboxEvents.get(sessionId) }
      },
      state: async () => ({ active: true, running: true, pendingInput: [], queue: [] }),
      list: async () => ({ items: [...sessionCwds.keys()].map(id => ({ sessionId: id, running: true, parentSessionId: null })) }),
    },
    agents: { get: id => ({ id }) },
    permissionPresets: {}, llm: {},
    jobs: { list: () => [] },
    subagents: {},
    commands: { register: noop },
    workingDirectory: { get: s => sessionCwds.get(s?.id) ?? wsDir },
  }
  const ctx = { ...stubs, get: n => stubs[n], on: noop, emit: noop, effect: fn => disposers.push(fn()), reflect: { provide: noop }, inject: (_deps, cb) => cb(ctx) }
  const service = apply(ctx, {
    stateDir, pollEnabled: false, workRecordAutoRecovery: false,
    capacity, capacitySettingsPath: path.join(stateDir, 'capacity.json'),
    onParticipationConfirmed: event => { confirmedEvents.push(event) },
  })
  t.after(() => disposers.forEach(d => { if (typeof d === 'function') d() }))

  const origNotify = service.capacityService.notifyParticipationMutation.bind(service.capacityService)
  let capacityMutationCalls = 0
  service.capacityService.notifyParticipationMutation = (...args) => {
    capacityMutationCalls += 1
    return origNotify(...args)
  }

  const agents = new Map()
  const agent = id => {
    if (!agents.has(id)) agents.set(id, { session: { id, header: { id, cwd: sessionCwds.get(id) ?? wsDir } } })
    return agents.get(id)
  }
  const toolFor = async (id, group, name) => {
    await source.get('hive_tools', agent(id)).execute({ group }, { agent: agent(id) })
    return source.get(name, agent(id))
  }
  await toolFor('mgr-1', 'lifecycle', 'hive_lifecycle')
  await resumeManagement(source.get('hive_lifecycle', agent('mgr-1')), 'mgr-1', wsDir)

  const syncPlan = async (id, plan, action = 'create') => {
    const res = await (await toolFor(id, 'records', 'hive_sync_issue_plan')).execute({ reference: 'acme/example#1', action, plan }, { agent: agent(id) })
    assert.equal(res.verified, true, 'syncPlan should verify: ' + JSON.stringify(res))
    return res
  }
  const commitOfflineRemoteReport = (stepId, summary) => {
    const st = readGhState()
    const c = st.commentsByIssue['1'][0]
    const parsed = parseIssuePlan(c.body)
    const step = parsed.steps[0].children.find(s => s.id === stepId)
    step.status = 'completed'
    parsed.steps[0].status = 'in_progress'
    const prepared = prepareIssuePlan(ref, parsed)
    c.body = prepared.markdown
    writeGhState({ ...st, offline: false })
  }

  return {
    root, wsDir, wtDir, stateDir, space, ref, service, hive, intakeStore, executionStore, worktreeStore,
    confirmedEvents, sessionOverrides, stubs, agent, toolFor, syncPlan, commitOfflineRemoteReport,
    getCapacityMutationCalls: () => capacityMutationCalls,
    resetCounts: () => { capacityMutationCalls = 0; confirmedEvents.length = 0 },
    setGh: patch => writeGhState({ ...readGhState(), ...patch }),
    getParticipationStore: () => openParticipationStore(path.join(stateDir, 'participations.json')),
    getResourceStore: () => openExclusiveResourceStore(path.join(stateDir, 'exclusive-resources.json')),
  }
}

test('真实 apply 交叉回归：离线回填遇到设备持有时保留席位、不触发补位、阻断交还与清理归档，释放后再补位', async t => {
  const h = await makeJoinRuntimeHarness(t, { capacity: 2 })

  // Tool catalog retains both participation and resources groups.
  const catRes = await h.toolFor('part-1', 'resources', 'hive_exclusive_resource')
  assert.ok(catRes)
  const partTool = await h.toolFor('part-1', 'participation', 'hive_report_participant_result')
  assert.ok(partTool)

  await h.syncPlan('exec-1', {
    goal: '设备持有与离线回填',
    steps: [{ id: 'S1', title: '真机核验', status: 'in_progress', children: [
      { id: 'S1.1', title: 'Android', status: 'pending' },
      { id: 'S1.2', title: 'iOS', status: 'pending' },
    ] }],
  })
  const assign = await (await h.toolFor('exec-1', 'participation', 'hive_assign_plan_participants')).execute({
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-2', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
    ],
  }, { agent: h.agent('exec-1') })
  assert.equal(assign.status, 'partial')
  const p1 = assign.assignments.find(a => a.sessionId === 'part-1')
  assert.equal(p1.status, 'assigned')
  assert.equal(assign.assignments.find(a => a.sessionId === 'part-2').status, 'waiting-capacity')
  assert.equal(h.service.capacityService.settings().occupied, 2)

  // part-1 acquires an exclusive device.
  const resTool = await h.toolFor('part-1', 'resources', 'hive_exclusive_resource')
  const held = await resTool.execute({ action: 'request', resourceId: 'android:phone-1' }, { agent: h.agent('part-1') })
  assert.equal(held.status, 'held', 'request failed: ' + JSON.stringify(held))

  // Offline report deferred, then remote comment verified while device is STILL held.
  h.resetCounts()
  h.setGh({ offline: true })
  const deferred = await (await h.toolFor('part-1', 'participation', 'hive_report_participant_result')).execute({
    reference: 'acme/example#1', assignmentId: p1.assignmentId, receiptId: 'rcpt-held-1',
    summary: '离线完成但未归还设备', steps: [{ id: 'S1.1', status: 'completed' }],
  }, { agent: h.agent('part-1') })
  assert.equal(deferred.status, 'deferred')
  h.commitOfflineRemoteReport('S1.1', '离线完成但未归还设备')

  const rec = await (await h.toolFor('mgr-1', 'recovery', 'hive_recover_work_records')).execute({ reference: 'acme/example#1' }, { agent: h.agent('mgr-1') })
  assert.equal(rec.results[0].verified, true)
  assert.equal(h.confirmedEvents.length, 1)
  assert.equal(h.getCapacityMutationCalls(), 0, '仍持有设备时不得触发容量补位唤醒')
  assert.equal(h.service.capacityService.settings().occupied, 2, '仍持有设备时席位不得被提前释放')

  // Retry assigning part-2 must still be blocked by capacity.
  const retryBlocked = await (await h.toolFor('exec-1', 'participation', 'hive_assign_plan_participants')).execute({
    reference: 'acme/example#1',
    participants: [{ sessionId: 'part-2', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] }],
  }, { agent: h.agent('exec-1') })
  assert.equal(retryBlocked.status, 'waiting-capacity')

  // release/wait must be rejected while device is held.
  const manage = await h.toolFor('exec-1', 'participation', 'hive_manage_plan_participant')
  await assert.rejects(
    () => manage.execute({ reference: 'acme/example#1', assignmentId: p1.assignmentId, action: 'release', authorized: true, reason: 'done' }, { agent: h.agent('exec-1') }),
    err => err.code === 'PARTICIPANT_RESOURCE_ACTIVE',
  )
  await assert.rejects(
    () => manage.execute({ reference: 'acme/example#1', assignmentId: p1.assignmentId, action: 'wait', condition: 'still holding' }, { agent: h.agent('exec-1') }),
    err => err.code === 'PARTICIPANT_RESOURCE_ACTIVE',
  )

  // Cleanup & session archive must remain blocked.
  const cleanup = await planIdleWorktreeCleanup({
    space: h.hive.getSpace(h.space.id),
    worktreeStore: h.worktreeStore,
    executionStore: h.executionStore,
    intakeStore: h.intakeStore,
    participationStore: h.getParticipationStore(),
    exclusiveResourceStore: h.getResourceStore(),
    main: { key: h.ref.repoKey, number: 1 },
  })
  assert.equal(cleanup.reclaimable.length, 0)
  const wt = cleanup.resources.find(item => item.issueKey === h.ref.key)
  assert.ok(wt, '应列出工单 #1 的工作树清理评估')
  assert.ok(wt.reasons.some(r => r.code === 'RESOURCE_HELD'))

  const archivePlan = await planSessionArchives({
    sessions: h.stubs.sessions,
    hiveStore: h.hive,
    executionStore: h.executionStore,
    reviewStore: { list: () => [{ id: 'rev-1', spaceId: h.space.id, issueKey: h.ref.key, status: 'passed', reviewer: { sessionId: 'part-1' }, rounds: [] }] },
    participationStore: h.getParticipationStore(),
    exclusiveResourceStore: h.getResourceStore(),
    spaceId: h.space.id,
    now: () => Date.now() + 48 * 60 * 60 * 1000,
  })
  assert.equal(archivePlan.candidates.find(item => item.sessionId === 'part-1'), undefined)
  const p1Archive = archivePlan.excluded.find(item => item.sessionId === 'part-1')
  assert.ok(p1Archive, 'part-1 不得进入可归档列表')
  assert.ok(p1Archive.reasons.some(r => r.code === 'SESSION_RESOURCE_HELD'))

  // Board keeps permissions and scoped participation view.
  const boardReadOnly = buildBoardSnapshot({
    spaces: [h.hive.getSpace(h.space.id)],
    intakes: h.intakeStore.listTakeovers(),
    executions: h.executionStore.list(),
    participations: h.getParticipationStore().listIssues(),
    capacitySnapshot: h.service.capacityService.settings(),
    canActSpace: () => false,
  })
  assert.equal(boardReadOnly.rows[0].controls.continue.allowed, false)
  assert.equal(boardReadOnly.metrics.occupancy.occupied, 2)
  assert.ok(boardReadOnly.rows[0].participation)

  // Snapshot outage on real apply facade: readable exclusiveResourceStore keeps exact count (2);
  // unreadable ledger degrades to unknown instead of showing reported device-holder seat as free (1).
  const origSnapshot = h.service.capacityBackfill.snapshot
  const origListActive = h.service.hiveRemote.exclusiveResourceStore.listActive
  h.service.capacityBackfill.snapshot = () => { throw new Error('controlled snapshot outage') }
  try {
    const fallbackBoard = h.service.hiveRemote.board()
    assert.equal(fallbackBoard.metrics.occupancy.source, 'seats')
    assert.equal(fallbackBoard.metrics.occupancy.occupied, 2)
    assert.equal(fallbackBoard.metrics.occupancy.capacity, null)

    h.service.hiveRemote.exclusiveResourceStore.listActive = () => { throw new Error('controlled ledger outage') }
    const unknownBoard = h.service.hiveRemote.board()
    assert.equal(unknownBoard.metrics.occupancy.source, 'unknown')
    assert.equal(unknownBoard.metrics.occupancy.occupied, null)
  } finally {
    h.service.hiveRemote.exclusiveResourceStore.listActive = origListActive
    h.service.capacityBackfill.snapshot = origSnapshot
  }
  const restoredBoard = h.service.hiveRemote.board()
  assert.equal(restoredBoard.metrics.occupancy.source, 'capacity')
  assert.equal(restoredBoard.metrics.occupancy.occupied, 2)

  // Now release the held device as the reported participant -> seat frees and part-2 can acquire it!
  const released = await (await h.toolFor('part-1', 'resources', 'hive_exclusive_resource')).execute({ action: 'release', requestId: held.requestId }, { agent: h.agent('part-1') })
  assert.equal(released.released, true)
  assert.equal(h.service.capacityService.settings().occupied, 1)

  const assignP2 = await (await h.toolFor('exec-1', 'participation', 'hive_assign_plan_participants')).execute({
    reference: 'acme/example#1',
    participants: [{ sessionId: 'part-2', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] }],
  }, { agent: h.agent('exec-1') })
  assert.equal(assignP2.status, 'assigned')
  assert.equal(h.service.capacityService.settings().occupied, 2)
})

test('真实 apply 交叉回归：人工暂留整组资源与离线回填共存时不可直放、不可误回收、不可超额补位', async t => {
  const h = await makeJoinRuntimeHarness(t, { capacity: 2 })
  await h.syncPlan('exec-1', {
    goal: '人工暂留整组与离线回填',
    steps: [{ id: 'S1', title: '双机联调', status: 'in_progress', children: [
      { id: 'S1.1', title: 'Android+iOS 组', status: 'pending' },
      { id: 'S1.2', title: '候补', status: 'pending' },
    ] }],
  })
  const assign = await (await h.toolFor('exec-1', 'participation', 'hive_assign_plan_participants')).execute({
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'Dual', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-2', label: 'Waiter', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
    ],
  }, { agent: h.agent('exec-1') })
  const p1 = assign.assignments.find(a => a.sessionId === 'part-1')
  const resTool = await h.toolFor('part-1', 'resources', 'hive_exclusive_resource')
  const group = await resTool.execute({ action: 'request', resourceIds: ['android:phone-2', 'ios:phone-3'] }, { agent: h.agent('part-1') })
  assert.equal(group.status, 'held', 'group request failed: ' + JSON.stringify(group))
  assert.deepEqual(group.resourceIds, ['android:phone-2', 'ios:phone-3'])

  const holdRes = await resTool.execute({ action: 'hold', requestId: group.requestId, reason: '等待人工扫码确认' }, { agent: h.agent('part-1') })
  assert.equal(holdRes.holdState, 'manual-hold')

  h.resetCounts()
  h.setGh({ offline: true })
  const deferred = await (await h.toolFor('part-1', 'participation', 'hive_report_participant_result')).execute({
    reference: 'acme/example#1', assignmentId: p1.assignmentId, receiptId: 'rcpt-manual-1',
    summary: '离线回填但人工暂留未结束', steps: [{ id: 'S1.1', status: 'completed' }],
  }, { agent: h.agent('part-1') })
  assert.equal(deferred.status, 'deferred')
  h.commitOfflineRemoteReport('S1.1', '离线回填但人工暂留未结束')

  await (await h.toolFor('mgr-1', 'recovery', 'hive_recover_work_records')).execute({ reference: 'acme/example#1' }, { agent: h.agent('mgr-1') })
  assert.equal(h.confirmedEvents.length, 1)
  assert.equal(h.getCapacityMutationCalls(), 0, '人工暂留期间离线回填不得触发容量补位')
  assert.equal(h.service.capacityService.settings().occupied, 2)

  // Direct release rejected for manual-hold group; reconcile without confirmManualEnded blocks.
  await assert.rejects(
    () => resTool.execute({ action: 'release', requestId: group.requestId }, { agent: h.agent('part-1') }),
    err => err.code === 'RESOURCE_HOLD_PROTECTED',
  )
  const mgrResTool = await h.toolFor('mgr-1', 'resources', 'hive_exclusive_resource')
  const recHold = await mgrResTool.execute({ action: 'reconcile', requestId: group.requestId }, { agent: h.agent('mgr-1') })
  assert.equal(recHold.reclaimed.length, 0)
  assert.equal(h.getResourceStore().getRequest(group.requestId).status, 'held')
  assert.equal(h.getResourceStore().getRequest(group.requestId).holdState, 'manual-hold')

  // Unhold + atomic whole-group release frees the seat once.
  assert.equal((await resTool.execute({ action: 'unhold', requestId: group.requestId }, { agent: h.agent('part-1') })).holdState, 'active')
  assert.equal((await resTool.execute({ action: 'release', requestId: group.requestId }, { agent: h.agent('part-1') })).released, true)
  assert.equal(h.service.capacityService.settings().occupied, 1)
})

test('真实 apply 交叉回归：未知资源唤醒回执即使无活跃占用且会话休眠，离线回填仍保留席位并阻断释放与归档', async t => {
  const h = await makeJoinRuntimeHarness(t, { capacity: 2 })
  await h.syncPlan('exec-1', {
    goal: '未知资源唤醒回执保护',
    steps: [{ id: 'S1', title: '核验', status: 'in_progress', children: [
      { id: 'S1.1', title: 'A', status: 'pending' },
      { id: 'S1.2', title: 'B', status: 'pending' },
    ] }],
  })
  const assign = await (await h.toolFor('exec-1', 'participation', 'hive_assign_plan_participants')).execute({
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'A', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-2', label: 'B', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
    ],
  }, { agent: h.agent('exec-1') })
  const p1 = assign.assignments.find(a => a.sessionId === 'part-1')

  // Persist an unknown resource wake receipt and simulate a sleeping session with no active resource entry.
  const pStore = h.service.hiveRemote.participationStore
  const issue = pStore.getIssue(h.ref.key)
  issue.assignments.find(a => a.assignmentId === p1.assignmentId).resourceWakeReceipts = {
    'hive-resource-lost-1': { status: 'unknown', sentAt: '2026-12-29T00:00:00Z' },
  }
  pStore.saveIssue(issue)
  h.sessionOverrides.set('part-1', { running: false, sleeping: true, status: 'sleeping' })
  assert.equal(h.service.capacityService.settings().occupied, 2, '未知唤醒回执会话即使休眠也必须保留席位')

  h.resetCounts()
  h.setGh({ offline: true })
  const deferred = await (await h.toolFor('part-1', 'participation', 'hive_report_participant_result')).execute({
    reference: 'acme/example#1', assignmentId: p1.assignmentId, receiptId: 'rcpt-unknown-1',
    summary: '离线回填但存在未知唤醒回执', steps: [{ id: 'S1.1', status: 'completed' }],
  }, { agent: h.agent('part-1') })
  assert.equal(deferred.status, 'deferred')
  h.commitOfflineRemoteReport('S1.1', '离线回填但存在未知唤醒回执')

  await (await h.toolFor('mgr-1', 'recovery', 'hive_recover_work_records')).execute({ reference: 'acme/example#1' }, { agent: h.agent('mgr-1') })
  assert.equal(h.confirmedEvents.length, 1)
  assert.equal(h.getCapacityMutationCalls(), 0, '未知资源唤醒回执期间不得唤醒容量补位')
  assert.equal(h.service.capacityService.settings().occupied, 2)

  await assert.rejects(
    () => h.toolFor('exec-1', 'participation', 'hive_manage_plan_participant').then(m => m.execute({
      reference: 'acme/example#1', assignmentId: p1.assignmentId, action: 'release', authorized: true, reason: 'try release',
    }, { agent: h.agent('exec-1') })),
    err => err.code === 'PARTICIPANT_RESOURCE_ACTIVE',
  )

  const archivePlan = await planSessionArchives({
    sessions: h.stubs.sessions,
    hiveStore: h.hive,
    executionStore: h.executionStore,
    reviewStore: { list: () => [{ id: 'rev-1', spaceId: h.space.id, issueKey: h.ref.key, status: 'passed', reviewer: { sessionId: 'part-1' }, rounds: [] }] },
    participationStore: h.getParticipationStore(),
    exclusiveResourceStore: h.getResourceStore(),
    spaceId: h.space.id,
    now: () => Date.now() + 48 * 60 * 60 * 1000,
  })
  assert.equal(archivePlan.candidates.find(item => item.sessionId === 'part-1'), undefined)
  const p1Archive = archivePlan.excluded.find(item => item.sessionId === 'part-1')
  assert.ok(p1Archive)
  assert.ok(p1Archive.reasons.some(r => r.code === 'SESSION_RESOURCE_RECEIPT_UNKNOWN'))
})

test('真实 apply 交叉回归：无资源占用与无未知回执时，离线回填仅唤醒容量补位一次', async t => {
  const h = await makeJoinRuntimeHarness(t, { capacity: 2 })
  await h.syncPlan('exec-1', {
    goal: '干净离线回填单次唤醒',
    steps: [{ id: 'S1', title: '核验', status: 'in_progress', children: [
      { id: 'S1.1', title: 'A', status: 'pending' },
      { id: 'S1.2', title: 'B', status: 'pending' },
    ] }],
  })
  const assign = await (await h.toolFor('exec-1', 'participation', 'hive_assign_plan_participants')).execute({
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'A', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-2', label: 'B', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
    ],
  }, { agent: h.agent('exec-1') })
  const p1 = assign.assignments.find(a => a.sessionId === 'part-1')

  h.resetCounts()
  h.setGh({ offline: true })
  const deferred = await (await h.toolFor('part-1', 'participation', 'hive_report_participant_result')).execute({
    reference: 'acme/example#1', assignmentId: p1.assignmentId, receiptId: 'rcpt-clean-1',
    summary: '干净完成', steps: [{ id: 'S1.1', status: 'completed' }],
  }, { agent: h.agent('part-1') })
  assert.equal(deferred.status, 'deferred')
  h.commitOfflineRemoteReport('S1.1', '干净完成')

  await (await h.toolFor('mgr-1', 'recovery', 'hive_recover_work_records')).execute({ reference: 'acme/example#1' }, { agent: h.agent('mgr-1') })
  assert.equal(h.confirmedEvents.length, 1)
  assert.equal(h.getCapacityMutationCalls(), 1, '已确认回报应仅唤醒容量补位一次')
  assert.equal(h.service.capacityService.settings().occupied, 1)
})
