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
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { planIdleWorktreeCleanup } from '../../plugin/dsh-ghost-hive/lib/cleanup.js'
import { prepareIssuePlan, parseIssuePlan } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { resumeManagement } from '../resume-management.mjs'

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }

async function makeRealApplyHarness(t, { capacity = 2, issueNumbers = [1] } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join-part-plan-')))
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

  const stateDir = path.join(root, 'state')
  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hive.createSpace({ name: 'join-part-plan' })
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
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const worktrees = new Map()
  const sessionCwds = new Map([['mgr-1', wsDir], ['owner-1', wsDir]])
  const commentsByIssue = {}
  let nextCommentId = 100

  for (const n of issueNumbers) {
    const wtDir = path.join(root, `wt-${n}`)
    execFileSync('git', ['worktree', 'add', '-b', `task/${n}`, wtDir, 'HEAD'], { cwd: wsDir, env: GIT_ENV })
    fs.writeFileSync(path.join(wtDir, '.ghswitch'), 'alice\n')
    const ref = parseIssueReference(`acme/example#${n}`)
    intakeStore.takeOver({
      space, ref,
      issue: { url: ref.url, title: `联合测试工单 #${n}`, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
      sessionId: 'mgr-1', startRequested: true,
    })
    const execSession = `exec-${n}`
    sessionCwds.set(execSession, wtDir)
    worktrees.set(n, wtDir)
    const { record: execRec } = executionStore.acquireSeat({
      space: { id: space.id, name: space.name },
      intake: { host: 'github.com', owner: 'acme', repo: 'example', repoKey: ref.repoKey, number: n },
      slot: { slotId: `slot-dev-${n}`, status: 'granted', issueKey: ref.key, spaceId: space.id, resources: [] },
    })
    executionStore.update(execRec.id, next => {
      next.sessionId = execSession
      next.originalSessionId = execSession
      next.worktreePath = wtDir
      next.branch = `task/${n}`
      next.status = 'active'
      next.sessions = [{ sessionId: execSession, replaces: null, openedAt: '2026-12-29T00:00:00Z', reason: 'initial' }]
    })
    worktreeStore.register({
      spaceId: space.id,
      repoKey: ref.repoKey,
      number: n,
      repoIdentity: wsDir,
      branch: `task/${n}`,
      path: wtDir,
      baseRef: 'refs/heads/main',
      baseCommit,
      status: 'ready',
      creation: { completed: true },
      initialization: { status: 'done', attempts: 1, hook: null, lastExitCode: 0, lastOutput: null },
    })
    commentsByIssue[String(n)] = []
  }

  const extraSessions = ['part-1', 'part-2', 'part-3', 'part-new']
  for (const sid of extraSessions) sessionCwds.set(sid, wsDir)

  const ghStatePath = path.join(root, 'gh-state.json')
  const writeGhState = st => fs.writeFileSync(ghStatePath, JSON.stringify(st))
  const readGhState = () => JSON.parse(fs.readFileSync(ghStatePath, 'utf8'))
  writeGhState({ viewer: 'alice', offline: false, dropNextPatch: false, nextCommentId, commentsByIssue })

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
if (method === 'GET' && isIssue) { const n = parts[4]; const list = st.commentsByIssue[n] || []; console.log(JSON.stringify({ number: Number(n), title: '联合测试', state: 'open', locked: false, comments: list.length, html_url: 'https://github.com/acme/example/issues/' + n, body: '正文' })); process.exit(0); }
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
  if (st.dropNextPatch) { st.dropNextPatch = false; st.offline = true; fs.writeFileSync(${JSON.stringify(ghStatePath)}, JSON.stringify(st)); console.error('socket hang up'); process.exit(1); }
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
  const promptCalls = []
  const inboxEvents = new Map()
  const disposers = []
  const invalidSessions = new Set()
  let source = null
  const noop = () => {}
  const workspaces = [{ id: 'ws-main', title: 'example', path: wsDir, sessionIds: [...sessionCwds.keys()] }]
  const stubs = {
    tools: { include(s) { source = s }, register: noop },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => workspaces, get: id => workspaces.find(w => w.id === id) ?? null },
    sessions: { get: id => (!invalidSessions.has(id) && sessionCwds.has(id)) ? { id, header: { id, cwd: sessionCwds.get(id) }, snapshotEvents: () => inboxEvents.get(id) ?? [] } : null },
    sessionController: {
      prompt: async req => {
        promptCalls.push(req)
        const list = inboxEvents.get(req.sessionId) ?? []
        list.push({ type: 'user/message', seq: list.length + 1, data: { source: { rpcId: req.requestId }, content: req.content } })
        inboxEvents.set(req.sessionId, list)
        return { accepted: true, userSeq: list.length }
      },
      events: async ({ sessionId }) => ({ items: inboxEvents.get(sessionId) ?? [] }),
      state: async () => ({ active: true, running: false, pendingInput: [], queue: [] }),
      list: async () => ({ items: [] }),
    },
    agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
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
  const loadGroup = async (id, group) => source.get('hive_tools', agent(id)).execute({ group }, { agent: agent(id) })
  await loadGroup('mgr-1', 'lifecycle')
  await resumeManagement(source.get('hive_lifecycle', agent('mgr-1')), 'mgr-1', wsDir)

  const toolFor = async (id, group, name) => {
    await loadGroup(id, group)
    return source.get(name, agent(id))
  }
  const tool = (id, name) => source.get(name, agent(id))
  const syncPlan = async (id, n, plan, action = 'create') => (await toolFor(id, 'records', 'hive_sync_issue_plan')).execute({ reference: `acme/example#${n}`, action, plan }, { agent: agent(id) })
  const readPlan = n => parseIssuePlan(readGhState().commentsByIssue[String(n)][0].body)

  return {
    root, wsDir, stateDir, space, service, worktrees, worktreeStore, intakeStore, executionStore,
    confirmedEvents, promptCalls, invalidSessions, agent, tool, toolFor, loadGroup, syncPlan, readPlan,
    getCapacityMutationCalls: () => capacityMutationCalls,
    resetCounts: () => { capacityMutationCalls = 0; confirmedEvents.length = 0 },
    setGh: patch => writeGhState({ ...readGhState(), ...patch }),
    getParticipationStore: () => openParticipationStore(path.join(stateDir, 'participations.json')),
    baseCommit,
  }
}

test('真实 apply 联合：在线回报经 onParticipationConfirmed 单次唤醒容量补位，不重复通知；hiveRemote 保留双 store 且 record_work 保留 round/reuse', async t => {
  const h = await makeRealApplyHarness(t, { capacity: 2, issueNumbers: [1] })
  assert.ok(h.service.hiveRemote.worktreeStore)
  assert.ok(h.service.hiveRemote.participationStore)

  const recordTool = await h.toolFor('exec-1', 'records', 'hive_record_work')
  const recordProps = recordTool.parameters?.properties ?? recordTool.parameters ?? {}
  assert.ok(recordProps.round, 'hive_record_work 应保留 round 参数')
  assert.ok(recordProps.reuse, 'hive_record_work 应保留 reuse 参数')

  const created = await h.syncPlan('exec-1', 1, {
    goal: '在线回报容量补位',
    steps: [
      { id: 'S1', title: '多端验证', status: 'in_progress', children: [
        { id: 'S1.1', title: 'Android', status: 'pending' },
        { id: 'S1.2', title: 'iOS', status: 'pending' },
      ] },
    ],
  })
  assert.equal(created.verified, true)

  const assigned = await (await h.toolFor('exec-1', 'participation', 'hive_assign_plan_participants')).execute({
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-2', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
    ],
  }, { agent: h.agent('exec-1') })
  assert.equal(assigned.status, 'partial')
  const p1 = assigned.assignments.find(a => a.sessionId === 'part-1')
  assert.equal(p1.status, 'assigned')
  assert.equal(assigned.assignments.find(a => a.sessionId === 'part-2').status, 'waiting-capacity')
  assert.equal(h.service.capacityService.settings().occupied, 2)

  h.resetCounts()
  const rep = await (await h.toolFor('part-1', 'participation', 'hive_report_participant_result')).execute({
    reference: 'acme/example#1', assignmentId: p1.assignmentId, receiptId: 'rcpt-live-1',
    summary: 'Android 通过', steps: [{ id: 'S1.1', status: 'completed' }],
  }, { agent: h.agent('part-1') })
  assert.equal(rep.status, 'reported')
  assert.equal(h.confirmedEvents.length, 1)
  assert.equal(h.getCapacityMutationCalls(), 1, '在线回报只应通知容量补位一次，不得与 onSlotReleased 重复触发')
  assert.equal(h.service.capacityService.settings().occupied, 1)

  const retry = await h.tool('exec-1', 'hive_assign_plan_participants').execute({
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-2', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
    ],
  }, { agent: h.agent('exec-1') })
  assert.equal(retry.assignments.find(a => a.sessionId === 'part-2').status, 'assigned')
  assert.equal(h.service.capacityService.settings().occupied, 2)
})

test('真实 apply 联合：断网回填释放名额，已汇总临时协助可安全回收，正式参与者须交还', async t => {
  const h = await makeRealApplyHarness(t, { capacity: 2, issueNumbers: [1] })
  await h.syncPlan('exec-1', 1, {
    goal: '断网回填与清理边界',
    steps: [
      { id: 'S1', title: '并行核验', status: 'in_progress', children: [
        { id: 'S1.1', title: 'Android 正式参与者', status: 'pending' },
        { id: 'S1.2', title: '临时核对', status: 'pending' },
      ] },
    ],
  })
  const assigned = await (await h.toolFor('exec-1', 'participation', 'hive_assign_plan_participants')).execute({
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { label: 'Helper', kind: 'temporary_helper', stepIds: ['S1.2'], apps: ['web'] },
    ],
  }, { agent: h.agent('exec-1') })
  assert.equal(assigned.status, 'assigned')
  const p1 = assigned.assignments.find(a => a.kind === 'participant')
  const helper = assigned.assignments.find(a => a.kind === 'temporary_helper')
  assert.equal(h.service.capacityService.settings().occupied, 2)

  h.resetCounts()
  h.setGh({ offline: true })
  const d1 = await (await h.toolFor('part-1', 'participation', 'hive_report_participant_result')).execute({
    reference: 'acme/example#1', assignmentId: p1.assignmentId, receiptId: 'rcpt-off-p1',
    summary: '离线完成', steps: [{ id: 'S1.1', status: 'completed' }],
  }, { agent: h.agent('part-1') })
  const d2 = await h.tool('exec-1', 'hive_report_participant_result').execute({
    reference: 'acme/example#1', assignmentId: helper.assignmentId, receiptId: 'rcpt-off-h1',
    summary: '离线汇总完成', steps: [{ id: 'S1.2', status: 'completed' }],
  }, { agent: h.agent('exec-1') })
  assert.equal(d1.status, 'deferred')
  assert.equal(d2.status, 'deferred')
  assert.equal(h.service.capacityService.settings().occupied, 2)
  assert.equal(h.confirmedEvents.length, 0)
  assert.equal(h.getCapacityMutationCalls(), 0)

  h.setGh({ offline: false })
  const rec = await (await h.toolFor('mgr-1', 'recovery', 'hive_recover_work_records')).execute({ reference: 'acme/example#1' }, { agent: h.agent('mgr-1') })
  assert.equal(rec.results.length, 1)
  assert.equal(rec.results[0].status, 'updated')
  assert.equal(rec.results[0].verified, true)
  assert.equal(h.confirmedEvents.length, 1)
  assert.equal(h.confirmedEvents[0].confirmed.length, 2)
  assert.equal(h.getCapacityMutationCalls(), 1, '断网回填后应只通知容量补位一次')
  assert.equal(h.service.capacityService.settings().occupied, 1)

  // 将主执行标记为已停稳，验证清理判定：正式参与者即使已 reported 仍阻断回收，交还后才放行
  const execStore = h.service.hiveRemote.executionStore
  const wtStore = h.service.hiveRemote.worktreeStore
  const hiveStore = h.service.hiveRemote.store
  const inStore = h.service.hiveRemote.intakeStore
  const exec1 = execStore.getByIssue(parseIssueReference('acme/example#1').repoKey, 1)
  execStore.releaseSeat(exec1.id, { reason: 'settled' })
  execStore.update(exec1.id, next => { next.status = 'settled' })
  const beforeRelease = await planIdleWorktreeCleanup({
    space: hiveStore.getSpace(h.space.id),
    worktreeStore: wtStore,
    executionStore: execStore,
    intakeStore: inStore,
    participationStore: h.getParticipationStore(),
    main: { key: parseIssueReference('acme/example#1').repoKey, number: 1 },
  })
  const wtBefore = beforeRelease.resources.find(i => i.issueKey === parseIssueReference('acme/example#1').key)
  assert.ok(wtBefore, '应列出工单 #1 的工作树清理评估')
  assert.ok(wtBefore.reasons.some(b => b.code === 'PARTICIPANT_ACTIVE'))

  // 交还正式参与者，保留已汇总的临时协助 -> 不再有 PARTICIPANT_ACTIVE
  const rel = await (await h.toolFor('exec-1', 'participation', 'hive_manage_plan_participant')).execute({
    reference: 'acme/example#1', assignmentId: p1.assignmentId, action: 'release', authorized: true, reason: '已核验回收',
  }, { agent: h.agent('exec-1') })
  assert.equal(rel.status, 'cancelled')
  const afterRelease = await planIdleWorktreeCleanup({
    space: hiveStore.getSpace(h.space.id),
    worktreeStore: wtStore,
    executionStore: execStore,
    intakeStore: inStore,
    participationStore: h.getParticipationStore(),
    main: { key: parseIssueReference('acme/example#1').repoKey, number: 1 },
  })
  const wtAfter = afterRelease.resources.find(i => i.issueKey === parseIssueReference('acme/example#1').key)
  assert.ok(wtAfter, '应列出工单 #1 的工作树清理评估')
  assert.equal(wtAfter.reasons.some(b => b.code === 'PARTICIPANT_ACTIVE'), false)
})

test('真实 apply 联合：回报不能覆盖等待/换人状态，同步未核实不得误认已完成', async t => {
  const h = await makeRealApplyHarness(t, { capacity: 3, issueNumbers: [1] })
  await h.syncPlan('exec-1', 1, {
    goal: '状态保护与未核实门禁',
    steps: [
      { id: 'S1', title: '保护测试', status: 'in_progress', children: [
        { id: 'S1.1', title: '等待保护', status: 'pending' },
        { id: 'S1.2', title: '换人保护', status: 'pending' },
        { id: 'S1.3', title: '未核实保护', status: 'pending' },
      ] },
    ],
  })
  const assigned = await (await h.toolFor('exec-1', 'participation', 'hive_assign_plan_participants')).execute({
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-1', label: 'Waiter', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-2', label: 'Replacer', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
    ],
  }, { agent: h.agent('exec-1') })
  const pWait = assigned.assignments.find(a => a.sessionId === 'part-1')
  const pRep = assigned.assignments.find(a => a.sessionId === 'part-2')

  // 1) 断网暂存两份报告，恢复前分别进入等待与换人
  h.setGh({ offline: true })
  const offWait = await (await h.toolFor('part-1', 'participation', 'hive_report_participant_result')).execute({
    reference: 'acme/example#1', assignmentId: pWait.assignmentId, receiptId: 'rcpt-wait-stale',
    summary: '旧结果', steps: [{ id: 'S1.1', status: 'completed' }],
  }, { agent: h.agent('part-1') })
  const offRep = await (await h.toolFor('part-2', 'participation', 'hive_report_participant_result')).execute({
    reference: 'acme/example#1', assignmentId: pRep.assignmentId, receiptId: 'rcpt-rep-stale',
    summary: '旧会话结果', steps: [{ id: 'S1.2', status: 'completed' }],
  }, { agent: h.agent('part-2') })
  assert.equal(offWait.status, 'deferred')
  assert.equal(offRep.status, 'deferred')

  h.setGh({ offline: false })
  const parked = await h.tool('part-1', 'hive_manage_plan_participant').execute({
    reference: 'acme/example#1', assignmentId: pWait.assignmentId, action: 'wait', condition: '等待 build-2', version: 'build-1',
  }, { agent: h.agent('part-1') })
  assert.equal(parked.status, 'waiting')

  h.invalidSessions.add('part-2')
  const replaced = await h.tool('exec-1', 'hive_manage_plan_participant').execute({
    reference: 'acme/example#1', assignmentId: pRep.assignmentId, action: 'resume',
    authorized: true, reason: '原参与会话失效，授权换人接任',
    expectedCommentDigest: parked.comment.digest,
    replacementSessionId: 'part-new', conditionChange: '原会话失效换人', observedVersion: 'build-2',
    siteSummary: 'wt-1 现场干净，已核对计划版本',
  }, { agent: h.agent('exec-1') })
  assert.equal(replaced.takeover, true)
  assert.equal(replaced.status, 'assigned')

  // 在线直接回报 waiting 分配必须被拒绝
  await assert.rejects(
    () => h.tool('part-1', 'hive_report_participant_result').execute({
      reference: 'acme/example#1', assignmentId: pWait.assignmentId, receiptId: 'rcpt-live-wait',
      summary: '绕过 resume', steps: [{ id: 'S1.1', status: 'completed' }],
    }, { agent: h.agent('part-1') }),
    err => err.code === 'ASSIGNMENT_WAITING',
  )

  h.resetCounts()
  await (await h.toolFor('mgr-1', 'recovery', 'hive_recover_work_records')).execute({ reference: 'acme/example#1' }, { agent: h.agent('mgr-1') })
  const ledgerAfter = h.getParticipationStore().getIssue(parseIssueReference('acme/example#1').key)
  const waitAfter = ledgerAfter.assignments.find(a => a.assignmentId === pWait.assignmentId)
  const repAfter = ledgerAfter.assignments.find(a => a.assignmentId === pRep.assignmentId)
  assert.equal(waitAfter.status, 'waiting')
  assert.equal(waitAfter.wait.active, true)
  assert.equal(repAfter.status, 'cancelled')
  assert.equal(repAfter.replacedByAssignmentId, replaced.assignment.assignmentId)
  assert.equal(h.confirmedEvents.length, 0)
  assert.equal(h.getCapacityMutationCalls(), 0)

  // 2) 同步 PATCH 回执丢失（unverified）不得误认 reported，并阻断新增分配
  h.resetCounts()
  h.setGh({ dropNextPatch: true })
  const unv = await (await h.toolFor('part-new', 'participation', 'hive_report_participant_result')).execute({
    reference: 'acme/example#1', assignmentId: replaced.assignment.assignmentId, receiptId: 'rcpt-unv',
    summary: '回执丢失', steps: [{ id: 'S1.2', status: 'completed', link: 'https://github.com/acme/example/pull/1' }],
  }, { agent: h.agent('part-new') })
  assert.equal(unv.verified, false)
  assert.equal(unv.status, 'unverified')
  assert.equal(h.getParticipationStore().getIssue(parseIssueReference('acme/example#1').key).assignments.find(a => a.assignmentId === replaced.assignment.assignmentId).status, 'assigned')
  assert.equal(h.confirmedEvents.length, 0)
  assert.equal(h.getCapacityMutationCalls(), 0)

  const blockedAssign = await h.tool('exec-1', 'hive_assign_plan_participants').execute({
    reference: 'acme/example#1',
    participants: [{ sessionId: 'part-3', label: 'Web', kind: 'participant', stepIds: ['S1.3'], apps: ['web'] }],
  }, { agent: h.agent('exec-1') })
  assert.equal(blockedAssign.status, 'unverified')
  assert.equal(blockedAssign.delivered, false)
})
