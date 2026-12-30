import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { parseIssuePlan } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'
import { PARTICIPATION_MARKER } from '../../plugin/dsh-ghost-hive/lib/participation.js'
import { resumeManagement } from '../resume-management.mjs'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})

const { apply } = await import('../../plugin/dsh-ghost-hive/index.js')
const REF1 = { host: 'github.com', owner: 'acme', repo: 'example', number: 1, repoKey: 'github.com/acme/example', key: 'github.com/acme/example#1', url: 'https://github.com/acme/example/issues/1' }

const FAKE_GH = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs')",
  'const stateFile = process.env.HIVE_FAKE_GH_STATE',
  "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
  'const args = process.argv.slice(2)',
  "const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))",
  "const methodIdx = args.indexOf('--method')",
  "const method = methodIdx >= 0 ? args[methodIdx + 1] : 'GET'",
  "const target = args.find(a => a === 'user' || a.startsWith('repos/'))",
  "if (method === 'GET' && target === 'user') { process.stdout.write(state.viewer + '\\n'); process.exit(0) }",
  "if (method === 'GET' && target === 'repos/acme/example') { process.stdout.write(JSON.stringify(state.repos['acme/example'])); process.exit(0) }",
  "const issueMatch = /^repos\\/acme\\/example\\/issues\\/(\\d+)$/.exec(target || '')",
  "if (method === 'GET' && issueMatch) { const issue = state.issues[Number(issueMatch[1])]; process.stdout.write(JSON.stringify({ number: issue.number, title: issue.title, state: 'open', locked: issue.locked, comments: issue.comments.length, html_url: issue.url, body: issue.body })); process.exit(0) }",
  "const listMatch = /^repos\\/acme\\/example\\/issues\\/(\\d+)\\/comments/.exec(target || '')",
  "if (method === 'GET' && listMatch) { const issue = state.issues[Number(listMatch[1])]; process.stdout.write(JSON.stringify([issue.comments.map(c => ({ id: c.id, user: { login: c.author }, body: c.body, html_url: c.url, created_at: c.createdAt }))])); process.exit(0) }",
  "if (args[0] === 'issue' && args[1] === 'comment') { const issue = state.issues[Number(args[2])]; const bIdx = args.indexOf('--body-file'); const body = fs.readFileSync(args[bIdx + 1], 'utf8'); const id = state.nextId++; const url = issue.url + '#issuecomment-' + id; issue.comments.push({ id, author: state.viewer, body, url, createdAt: '2026-12-29T00:01:00Z' }); state.posts += 1; save(); process.stdout.write(url + '\\n'); process.exit(0) }",
  "const patchMatch = /^repos\\/acme\\/example\\/issues\\/comments\\/(\\d+)$/.exec(target || '')",
  "if (method === 'PATCH' && patchMatch) { const id = Number(patchMatch[1]); const inIdx = args.indexOf('--input'); const body = JSON.parse(fs.readFileSync(args[inIdx + 1], 'utf8')).body; for (const issue of Object.values(state.issues)) { const found = issue.comments.find(c => c.id === id); if (found) { found.body = body; state.patches += 1; save(); process.stdout.write(JSON.stringify({ id: found.id, html_url: found.url, body: found.body, user: { login: found.author } })); process.exit(0) } } process.exit(4) }",
  'process.exit(9)',
].join('\n') + '\n'

function setupFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-part-plugin-'))
  const stateDir = path.join(root, 'state')
  const wsDir = path.join(root, 'repo')
  const otherWsDir = path.join(root, 'other-repo')
  const binDir = path.join(root, 'bin')
  const wtDir = path.join(root, 'wt-1')
  for (const d of [wsDir, otherWsDir, binDir, wtDir]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(binDir, 'gh'), FAKE_GH, { mode: 0o755 })
  const ghStatePath = path.join(root, 'gh-state.json')
  fs.writeFileSync(ghStatePath, JSON.stringify({
    viewer: 'alice', nextId: 1000, posts: 0, patches: 0,
    repos: { 'acme/example': { full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } } },
    issues: { 1: { number: 1, url: REF1.url, title: '多端验证', locked: false, body: '原始正文：不得改动。', comments: [] } },
  }, null, 2))
  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = hive.createSpace({ name: '测试空间' })
  hive.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-1', title: 'example', path: wsDir },
    repoFacts: { gitRoot: wsDir, repoName: 'example', remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' }, devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' }, account: { status: 'verified', login: 'alice', host: 'github.com' } },
  })
  hive.setManagerSession({ spaceId: space.id, sessionId: 'main-1' })
  hive.setOwnerSession({ spaceId: space.id, sessionId: 'owner-1', workspaceId: 'ws-1' })
  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  intakes.takeOver({ space: hive.getSpace(space.id), ref: parseIssueReference('acme/example#1'), issue: { url: REF1.url, title: '多端验证', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' }, sessionId: 'main-1', startRequested: true })
  const workspaces = [
    { id: 'ws-1', title: 'example', path: wsDir, sessionIds: ['main-1', 'owner-1', 'part-android', 'part-ios', 'reviewer-1'] },
    { id: 'ws-other', title: 'other', path: otherWsDir, sessionIds: ['other-sess'] },
  ]
  const workspaceRegistry = {
    get(id) { return workspaces.find(w => w.id === id) },
    list() { return workspaces.map(w => ({ ...w, sessionIds: [...w.sessionIds] })) },
  }
  const inboxEvents = new Map()
  const sessionMap = new Map([
    ['part-android', { id: 'part-android', header: { cwd: wsDir } }],
    ['part-ios', { id: 'part-ios', header: { cwd: wsDir } }],
    ['reviewer-1', { id: 'reviewer-1', header: { cwd: wsDir } }],
    ['other-sess', { id: 'other-sess', header: { cwd: otherWsDir } }],
  ])
  const sessions = { get(id) { const s = sessionMap.get(id); return s ? { ...s, snapshotEvents: () => inboxEvents.get(id) ?? [] } : undefined } }
  const promptCalls = []
  let promptBehavior = null
  const sessionController = {
    async prompt(req) {
      promptCalls.push(req)
      if (promptBehavior) return promptBehavior(req)
      const list = inboxEvents.get(req.sessionId) ?? []
      list.push({ type: 'user/message', seq: list.length + 1, data: { source: { rpcId: req.requestId }, content: req.content } })
      inboxEvents.set(req.sessionId, list)
      return { accepted: true, userSeq: list.length }
    },
  }
  const review = {
    id: 'review-1', spaceId: space.id, issueKey: REF1.key, repoKey: REF1.repoKey, number: 1,
    executionId: 'exec-1', executorSessionId: 'exec-1', worktreePath: wtDir, branch: 'issue/1', baseCommit: 'a'.repeat(40),
    requirements: { source: 'acme/example#1', title: '多端验证', body: '需求正文' },
    reviewer: { sessionId: 'reviewer-1', agentId: null, model: null }, status: 'passed',
    currentCandidate: { commit: 'b'.repeat(40), round: 1, submittedAt: '2026-12-29T00:00:00Z' },
    rounds: [{ round: 1, candidateCommit: 'b'.repeat(40), changedFiles: [], reviewedAt: '2026-12-29T00:01:00Z', reviewerSessionId: 'reviewer-1', axes: Object.fromEntries(['requirements', 'scope', 'acceptance-evidence', 'standards', 'duplicate-implementation', 'regression'].map(k => [k, { checked: true, evidence: '已核对' }])), findings: [], tests: [{ command: 'node --test', exitCode: 0, summary: '通过', native: { sessionId: 'exec-1', seq: 1, head: 'b'.repeat(40), cwd: wtDir } }], skills: [], verdict: 'pass', fixAttempts: [], fixRequest: null }],
    mergeAuthorized: false, createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:01:00Z',
  }
  fs.writeFileSync(path.join(stateDir, 'reviews.json'), JSON.stringify({ version: 1, reviews: [review] }, null, 2) + '\n')
  const execRow = { id: 'exec-1', spaceId: space.id, repoKey: REF1.repoKey, number: 1, issueKey: REF1.key, sessionId: 'exec-1', status: 'active', manualGate: null, deliveries: [], worktreePath: wtDir, seats: [{ id: 'seat-1', status: 'held' }] }
  const executionStore = {
    list() { return [structuredClone(execRow)] },
    getById(id) { return id === 'exec-1' ? structuredClone(execRow) : undefined },
    getByIssue(repoKey, n) { return repoKey === REF1.repoKey && n === 1 ? structuredClone(execRow) : undefined },
    getBySession(sid) { return sid === 'exec-1' ? structuredClone(execRow) : undefined },
    hasSession(sid) { return sid === 'exec-1' },
  }
  const workingDirectory = { get(session) { return session?.id === 'exec-1' ? wtDir : null } }
  return { root, stateDir, wsDir, wtDir, binDir, ghStatePath, workspaceRegistry, workspaces, sessions, sessionMap, sessionController, promptCalls, setPromptBehavior: fn => { promptBehavior = fn }, inboxEvents, executionStore, workingDirectory, spaceId: space.id, hive, intakes }
}

function bootPlugin(fx, configExtra = {}) {
  let source = null
  const noop = () => {}
  const disposers = []
  const stubs = {
    tools: { include(s) { source = s }, register: noop },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: fx.workspaceRegistry,
    sessionController: fx.sessionController, sessions: fx.sessions,
    agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: noop }, userQuestions: {}, workingDirectory: fx.workingDirectory,
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect: install => { const dispose = install(); if (typeof dispose === 'function') disposers.push(dispose) },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, { stateDir: fx.stateDir, pollEnabled: false, capacityExecutionStore: fx.executionStore, ...configExtra })
  const service = apply(ctx, { stateDir: fx.stateDir, pollEnabled: false, capacityExecutionStore: fx.executionStore, ...configExtra })
  return { source, service, dispose: () => { while (disposers.length) { try { disposers.pop()() } catch {} } } }
}

function withGhEnv(t, fx) {
  const saved = { PATH: process.env.PATH, HIVE_FAKE_GH_STATE: process.env.HIVE_FAKE_GH_STATE, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM }
  process.env.PATH = fx.binDir + path.delimiter + saved.PATH
  process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })
}

test('真实 apply 核验同空间会话、原生投递收件、参与者默认可见回报工具、越权拒绝与主责核对', async t => {
  const fx = setupFixture()
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }))
  withGhEnv(t, fx)
  const { source, dispose } = bootPlugin(fx)
  t.after(dispose)

  const agent = (id, cwd, extra = {}) => ({ session: { id, header: { cwd, ...extra } } })
  const mainAgent = agent('main-1', fx.wsDir)
  await source.get('hive_tools', mainAgent).execute({ group: 'lifecycle' }, { agent: mainAgent })
  await resumeManagement(source.get('hive_lifecycle', mainAgent), 'main-1', fx.wsDir)
  const execAgent = agent('exec-1', fx.wtDir)
  const pAndroid = agent('part-android', fx.wsDir)
  const pIos = agent('part-ios', fx.wsDir)

  assert.equal(source.getAll(execAgent).length, 6)
  const picker = source.get('hive_tools', execAgent)
  await picker.execute({ group: 'records' }, { agent: execAgent })
  const created = await source.get('hive_sync_issue_plan', execAgent).execute({
    reference: 'acme/example#1', action: 'create',
    plan: { goal: '端到端并行验证', steps: [{ id: 'S1', title: '多端验证', status: 'in_progress', owner: '主执行者', children: [{ id: 'S1.1', title: 'Android 验证', status: 'pending' }, { id: 'S1.2', title: 'iOS 验证', status: 'pending' }, { id: 'S1.3', title: '临时协助整理日志', status: 'pending' }] }] },
  }, { agent: execAgent })
  assert.equal(created.status, 'created')

  await picker.execute({ group: 'participation' }, { agent: execAgent })
  const assignTool = source.get('hive_assign_plan_participants', execAgent)
  const reportTool = source.get('hive_report_participant_result', execAgent)
  const inspectTool = source.get('hive_inspect_plan_participation', execAgent)

  // 拒绝审查者、跨空间会话和虚构会话
  await assert.rejects(() => assignTool.execute({ reference: 'acme/example#1', participants: [{ sessionId: 'reviewer-1', label: '审', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }] }, { agent: execAgent }), e => e.code === 'PARTICIPANT_ROLE_CONFLICT')
  await assert.rejects(() => assignTool.execute({ reference: 'acme/example#1', participants: [{ sessionId: 'other-sess', label: '外', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }] }, { agent: execAgent }), e => e.code === 'PARTICIPANT_SPACE_MISMATCH')
  await assert.rejects(() => assignTool.execute({ reference: 'acme/example#1', participants: [{ sessionId: 'fake-sess', label: '假', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }] }, { agent: execAgent }), e => e.code === 'PARTICIPANT_SESSION_INVALID')
  assert.equal(fx.promptCalls.length, 0)

  const assigned = await assignTool.execute({
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-android', label: 'Android验证员', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-ios', label: 'iOS验证员', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
      { label: '临时日志助手', kind: 'temporary_helper', stepIds: ['S1.3'], apps: ['web'] },
    ],
  }, { agent: execAgent })
  assert.equal(assigned.status, 'assigned')
  assert.equal(assigned.delivered, true)
  assert.equal(fx.promptCalls.length, 2)
  const rawMsg = fx.inboxEvents.get('part-android')[0].data.content[0].text
  assert.ok(rawMsg.startsWith(PARTICIPATION_MARKER))
  const parsedMsg = JSON.parse(rawMsg.slice(PARTICIPATION_MARKER.length + 1))
  assert.deepEqual(parsedMsg.stepIds, ['S1.1'])

  // 参与者无需手动切组即可在其工具目录直接看到 hive_report_participant_result 与 hive_inspect_plan_participation
  assert.ok(source.get('hive_report_participant_result', pAndroid))
  assert.ok(source.get('hive_inspect_plan_participation', pIos))

  const aAndroid = assigned.assignments.find(a => a.label === 'Android验证员')
  const aIos = assigned.assignments.find(a => a.label === 'iOS验证员')
  const aHelper = assigned.assignments.find(a => a.kind === 'temporary_helper')

  const [resA, resI] = await Promise.all([
    source.get('hive_report_participant_result', pAndroid).execute({ reference: 'acme/example#1', assignmentId: aAndroid.assignmentId, receiptId: 'p-a-1', summary: 'Android 通过', steps: [{ id: 'S1.1', status: 'completed' }] }, { agent: pAndroid }),
    source.get('hive_report_participant_result', pIos).execute({ reference: 'acme/example#1', assignmentId: aIos.assignmentId, receiptId: 'p-i-1', summary: 'iOS 通过', steps: [{ id: 'S1.2', status: 'completed' }] }, { agent: pIos }),
  ])
  assert.equal(resA.status, 'reported')
  assert.equal(resI.status, 'reported')
  await assert.rejects(() => reportTool.execute({ reference: 'acme/example#1', assignmentId: aHelper.assignmentId, steps: [{ id: 'S1.3', status: 'completed' }] }, { agent: agent('sub-1', fx.wtDir, { origin: 'subagent' }) }))
  const resH = await reportTool.execute({ reference: 'acme/example#1', assignmentId: aHelper.assignmentId, receiptId: 'p-h-1', summary: '已汇总临时协助日志', steps: [{ id: 'S1.3', status: 'completed' }] }, { agent: execAgent })
  assert.equal(resH.status, 'reported')

  const inspected = await inspectTool.execute({ reference: 'acme/example#1' }, { agent: execAgent })
  assert.equal(inspected.allAssignedStepsReported, true)
  assert.equal(inspected.allAssignedStepsCompleted, true)
  assert.equal(inspected.primaryExecutor.transferred, false)
  const ghState = JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8'))
  assert.equal(ghState.issues[1].body, '原始正文：不得改动。')
  assert.equal(ghState.issues[1].comments.length, 1)
  assert.equal(parseIssuePlan(ghState.issues[1].comments[0].body, REF1.key).steps[0].status, 'completed')
})

test('宿主 workRecordPolicy 禁写或空间暂停时，不派发且不写入', async t => {
  const fx = setupFixture()
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }))
  withGhEnv(t, fx)
  const { source, dispose } = bootPlugin(fx, { workRecordPolicy: { prohibitions: [{ scope: 'issue', target: 'acme/example#1', action: '*', reason: '暂停写回' }] } })
  t.after(dispose)
  const mainAgent = { session: { id: 'main-1', header: { cwd: fx.wsDir } } }
  await source.get('hive_tools', mainAgent).execute({ group: 'lifecycle' }, { agent: mainAgent })
  await resumeManagement(source.get('hive_lifecycle', mainAgent), 'main-1', fx.wsDir)
  const execAgent = { session: { id: 'exec-1', header: { cwd: fx.wtDir } } }
  await source.get('hive_tools', execAgent).execute({ group: 'participation' }, { agent: execAgent })
  const assignTool = source.get('hive_assign_plan_participants', execAgent)
  const prohibited = await assignTool.execute({ reference: 'acme/example#1', participants: [{ sessionId: 'part-android', label: 'A', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }], policy: { prohibitions: [] } }, { agent: execAgent })
  assert.equal(prohibited.status, 'prohibited')
  assert.equal(prohibited.delivered, false)
  assert.equal(fx.promptCalls.length, 0)

  // 另起无禁写但已暂停空间的实例
  const fx2 = setupFixture()
  t.after(() => fs.rmSync(fx2.root, { recursive: true, force: true }))
  withGhEnv(t, fx2)
  fx2.hive.setSpaceLifecycle({ spaceId: fx2.spaceId, state: 'paused', reason: '人工暂停' })
  const p2 = bootPlugin(fx2)
  t.after(p2.dispose)
  const mainAgent2 = { session: { id: 'main-1', header: { cwd: fx2.wsDir } } }
  await p2.source.get('hive_tools', mainAgent2).execute({ group: 'lifecycle' }, { agent: mainAgent2 })
  await resumeManagement(p2.source.get('hive_lifecycle', mainAgent2), 'main-1', fx2.wsDir)
  const execAgent2 = { session: { id: 'exec-1', header: { cwd: fx2.wtDir } } }
  await p2.source.get('hive_tools', execAgent2).execute({ group: 'participation' }, { agent: execAgent2 })
  const paused = await p2.source.get('hive_assign_plan_participants', execAgent2).execute({ reference: 'acme/example#1', participants: [{ sessionId: 'part-android', label: 'A', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }] }, { agent: execAgent2 })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.delivered, false)
  assert.equal(fx2.promptCalls.length, 0)
})

test('真实 apply 公开入口 hive_manage_plan_participant 支持单参与者休眠、条件变化复测与越权拒绝', async t => {
  const fx = setupFixture()
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }))
  withGhEnv(t, fx)
  let capAllowed = true
  const { source, dispose } = bootPlugin(fx, {
    checkParticipantCapacity: () => (capAllowed ? { allowed: true } : { allowed: false, reason: 'capacity-full' }),
  })
  t.after(dispose)

  const mainAgent = { session: { id: 'main-1', header: { cwd: fx.wsDir } } }
  await source.get('hive_tools', mainAgent).execute({ group: 'lifecycle' }, { agent: mainAgent })
  await resumeManagement(source.get('hive_lifecycle', mainAgent), 'main-1', fx.wsDir)

  const execAgent = { session: { id: 'exec-1', header: { cwd: fx.wtDir } } }
  const pAndroid = { session: { id: 'part-android', header: { cwd: fx.wsDir } } }
  const pIos = { session: { id: 'part-ios', header: { cwd: fx.wsDir } } }
  await source.get('hive_tools', execAgent).execute({ group: 'records' }, { agent: execAgent })
  await source.get('hive_sync_issue_plan', execAgent).execute({
    reference: 'acme/example#1', action: 'create',
    plan: { goal: '公开入口单参与者复测', steps: [{ id: 'S1', title: '验证', status: 'in_progress', owner: '主执行者', children: [{ id: 'S1.1', title: 'Android', status: 'pending' }, { id: 'S1.2', title: 'iOS', status: 'pending' }] }] },
  }, { agent: execAgent })

  await source.get('hive_tools', execAgent).execute({ group: 'participation' }, { agent: execAgent })
  const assigned = await source.get('hive_assign_plan_participants', execAgent).execute({
    reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-android', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-ios', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
    ],
  }, { agent: execAgent })
  const aAndroid = assigned.assignments.find(a => a.label === 'Android')
  const aIos = assigned.assignments.find(a => a.label === 'iOS')

  // 参与者自动可见 hive_manage_plan_participant，可自行 wait，不能自行 resume
  const pManage = source.get('hive_manage_plan_participant', pAndroid)
  assert.ok(pManage)
  const parked = await pManage.execute({ reference: 'acme/example#1', assignmentId: aAndroid.assignmentId, action: 'wait', condition: '等待后端修复 #77', version: 'v1' }, { agent: pAndroid })
  assert.equal(parked.status, 'waiting')
  await assert.rejects(
    () => pManage.execute({ reference: 'acme/example#1', assignmentId: aAndroid.assignmentId, action: 'resume', conditionChange: '自行恢复' }, { agent: pAndroid }),
    err => err.code === 'PARTICIPATION_ROLE_DENIED',
  )

  const eManage = source.get('hive_manage_plan_participant', execAgent)
  capAllowed = false
  const blocked = await eManage.execute({ reference: 'acme/example#1', assignmentId: aAndroid.assignmentId, action: 'resume', conditionChange: '修复完成 v2', observedVersion: 'v2' }, { agent: execAgent })
  assert.equal(blocked.status, 'capacity-blocked')
  assert.equal(fx.promptCalls.length, 2)

  capAllowed = true
  const resumed = await eManage.execute({ reference: 'acme/example#1', assignmentId: aAndroid.assignmentId, action: 'resume', conditionChange: '修复完成 v2', observedVersion: 'v2' }, { agent: execAgent })
  assert.equal(resumed.status, 'assigned')
  assert.equal(resumed.delivered, true)
  assert.equal(resumed.primaryExecutor.transferred, false)
  assert.equal(fx.promptCalls.length, 3)
  assert.equal(fx.promptCalls[2].sessionId, 'part-android')

  // iOS 始终独立完成
  const iosRes = await source.get('hive_report_participant_result', pIos).execute({ reference: 'acme/example#1', assignmentId: aIos.assignmentId, steps: [{ id: 'S1.2', status: 'completed' }] }, { agent: pIos })
  assert.equal(iosRes.status, 'reported')
})

test('真实 apply 公开入口接入实际 capacityService：等待释放、暂停阻断、跨单最后一席竞态、未知回执不重派与失效接任', async t => {
  const fx = setupFixture()
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }))
  withGhEnv(t, fx)
  // Add extra valid sessions and issue #2 (same workspace & space, owner-1 leads #2).
  fx.workspaces[0].sessionIds.push('part-ios-2', 'part-android-2')
  fx.sessionMap.set('part-ios-2', { id: 'part-ios-2', header: { cwd: fx.wsDir } })
  fx.sessionMap.set('part-android-2', { id: 'part-android-2', header: { cwd: fx.wsDir } })
  const ref2 = parseIssueReference('acme/example#2')
  fx.intakes.takeOver({
    space: fx.hive.getSpace(fx.spaceId),
    ref: ref2,
    issue: { url: 'https://github.com/acme/example/issues/2', title: '跨单并发', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
    sessionId: 'main-1', startRequested: true,
  })
  const ghState = JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8'))
  ghState.issues[2] = { number: 2, url: 'https://github.com/acme/example/issues/2', title: '跨单并发', locked: false, body: '原始正文2', comments: [] }
  fs.writeFileSync(fx.ghStatePath, JSON.stringify(ghState, null, 2))

  // No checkParticipantCapacity hook injected: rely strictly on real capacityService.
  const { source, service, dispose } = bootPlugin(fx, {
    capacity: 2,
    capacitySettingsPath: path.join(fx.stateDir, 'capacity.json'),
  })
  t.after(dispose)

  const agent = (id, cwd = fx.wsDir) => ({ session: { id, header: { cwd } } })
  const mainAgent = agent('main-1')
  await source.get('hive_tools', mainAgent).execute({ group: 'lifecycle' }, { agent: mainAgent })
  await resumeManagement(source.get('hive_lifecycle', mainAgent), 'main-1', fx.wsDir)

  const execAgent = agent('exec-1', fx.wtDir)
  const ownerAgent = agent('owner-1')
  const pAndroid = agent('part-android')
  const pIos = agent('part-ios')
  await source.get('hive_tools', execAgent).execute({ group: 'records' }, { agent: execAgent })
  await source.get('hive_sync_issue_plan', execAgent).execute({
    reference: 'acme/example#1', action: 'create',
    plan: { steps: [{ id: 'S1', title: '主任务', status: 'in_progress', owner: '主执行者', children: [{ id: 'S1.1', title: 'Android', status: 'pending' }, { id: 'S1.2', title: 'iOS', status: 'pending' }] }] },
  }, { agent: execAgent })
  await source.get('hive_tools', ownerAgent).execute({ group: 'records' }, { agent: ownerAgent })
  await source.get('hive_sync_issue_plan', ownerAgent).execute({
    reference: 'acme/example#2', action: 'create',
    plan: { steps: [{ id: 'S1', title: '工单2', status: 'in_progress', children: [{ id: 'S1.1', title: 'iOS-A', status: 'pending' }, { id: 'S1.2', title: 'iOS-B', status: 'pending' }] }] },
  }, { agent: ownerAgent })

  await source.get('hive_tools', execAgent).execute({ group: 'participation' }, { agent: execAgent })
  await source.get('hive_tools', ownerAgent).execute({ group: 'participation' }, { agent: ownerAgent })
  const execAssign = source.get('hive_assign_plan_participants', execAgent)
  const ownerAssign = source.get('hive_assign_plan_participants', ownerAgent)
  const execManage = source.get('hive_manage_plan_participant', execAgent)
  const ownerManage = source.get('hive_manage_plan_participant', ownerAgent)

  // 1) Issue #1 fills the last slot (exec-1 + part-android = 2/2). Issue #2 is gated.
  const a1 = await execAssign.execute({
    reference: 'acme/example#1',
    participants: [{ sessionId: 'part-android', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
  }, { agent: execAgent })
  assert.equal(a1.status, 'assigned')
  assert.equal(service.capacityService.settings().occupied, 2)
  assert.equal(service.capacityService.settings().free, 0)
  const androidId = a1.assignments[0].assignmentId

  const gated2 = await ownerAssign.execute({
    reference: 'acme/example#2',
    participants: [{ sessionId: 'part-ios', label: 'iOS-A', kind: 'participant', stepIds: ['S1.1'], apps: ['ios'] }],
  }, { agent: ownerAgent })
  assert.equal(gated2.status, 'waiting-capacity')
  assert.equal(fx.promptCalls.length, 1)
  await source.get('hive_tools', pAndroid).execute({ group: 'resources' }, { agent: pAndroid })
  const androidResource = source.get('hive_exclusive_resource', pAndroid)
  const device = await androidResource.execute({ action: 'request', resourceId: 'android:fixture-device' }, { agent: pAndroid })
  assert.equal(device.status, 'held')
  await assert.rejects(
    () => execManage.execute({ reference: 'acme/example#1', assignmentId: androidId, action: 'wait', condition: '仍占用设备' }, { agent: execAgent }),
    err => err.code === 'PARTICIPANT_RESOURCE_ACTIVE',
  )
  assert.equal(service.capacityService.settings().occupied, 2)
  assert.equal((await androidResource.execute({ action: 'release', requestId: device.requestId }, { agent: pAndroid })).released, true)

  // 2) Wait releases part-android's seat -> Issue #2 retry acquires it -> resume #1 is blocked by real capacityCheck.
  const parked = await source.get('hive_manage_plan_participant', pAndroid).execute({
    reference: 'acme/example#1', assignmentId: androidId, action: 'wait', condition: '等待后端修复', version: 'v1',
  }, { agent: pAndroid })
  assert.equal(parked.status, 'waiting')
  assert.equal(service.capacityService.settings().occupied, 1)
  assert.equal(service.capacityService.settings().free, 1)

  const a2 = await ownerAssign.execute({
    reference: 'acme/example#2',
    participants: [{ sessionId: 'part-ios', label: 'iOS-A', kind: 'participant', stepIds: ['S1.1'], apps: ['ios'] }],
  }, { agent: ownerAgent })
  assert.equal(a2.status, 'assigned')
  assert.equal(service.capacityService.settings().occupied, 2)
  const iosId = a2.assignments[0].assignmentId

  const resumeBlocked = await execManage.execute({
    reference: 'acme/example#1', assignmentId: androidId, action: 'resume', conditionChange: '已修复 v2', observedVersion: 'v2',
  }, { agent: execAgent })
  assert.equal(resumeBlocked.status, 'capacity-blocked')
  assert.equal(fx.promptCalls.length, 2)

  // 3) Pause blocks resume even after slot is freed.
  service.capacityService.pause()
  const iosReported = await source.get('hive_report_participant_result', pIos).execute({
    reference: 'acme/example#2', assignmentId: iosId, steps: [{ id: 'S1.1', status: 'completed' }],
  }, { agent: pIos })
  assert.equal(iosReported.status, 'reported')
  assert.equal(service.capacityService.settings().occupied, 1)

  const resumePaused = await execManage.execute({
    reference: 'acme/example#1', assignmentId: androidId, action: 'resume', conditionChange: '已修复 v2', observedVersion: 'v2',
  }, { agent: execAgent })
  assert.equal(resumePaused.status, 'paused')
  assert.equal(fx.promptCalls.length, 2)
  await service.capacityService.resume()

  // 4) Cross-issue last-slot concurrency between resume (#1) and assign (#2): strictly one winner.
  const [raceResume, raceAssign] = await Promise.all([
    execManage.execute({
      reference: 'acme/example#1', assignmentId: androidId, action: 'resume', conditionChange: '已修复 v2', observedVersion: 'v2',
    }, { agent: execAgent }),
    ownerAssign.execute({
      reference: 'acme/example#2',
      participants: [{ sessionId: 'part-ios-2', label: 'iOS-B', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] }],
    }, { agent: ownerAgent }),
  ])
  assert.equal(fx.promptCalls.length, 3)
  assert.equal(service.capacityService.settings().occupied, 2)
  const raceStatuses = [raceResume.status, raceAssign.status].sort()
  assert.ok(
    raceStatuses[0] === 'assigned' && (raceStatuses[1] === 'capacity-blocked' || raceStatuses[1] === 'waiting-capacity'),
    'unexpected race statuses: ' + raceStatuses.join(','),
  )

  // Free the race winner so we have 1/2 occupied for unknown-receipt & takeover checks.
  if (raceAssign.status === 'assigned') {
    const pIos2 = agent('part-ios-2')
    await source.get('hive_report_participant_result', pIos2).execute({
      reference: 'acme/example#2', assignmentId: raceAssign.assignments[0].assignmentId, steps: [{ id: 'S1.2', status: 'completed' }],
    }, { agent: pIos2 })
    const woken = await execManage.execute({
      reference: 'acme/example#1', assignmentId: androidId, action: 'resume', conditionChange: '已修复 v2', observedVersion: 'v2',
    }, { agent: execAgent })
    assert.equal(woken.status, 'assigned')
  }
  assert.equal(service.capacityService.settings().occupied, 2)

  // 5) Wait frees an active seat (2/2 -> 1/2).
  const parkedAgain = await execManage.execute({
    reference: 'acme/example#1', assignmentId: androidId, action: 'wait', condition: '等待复测窗口', version: 'v2',
  }, { agent: execAgent })
  assert.equal(parkedAgain.status, 'waiting')
  assert.equal(service.capacityService.settings().occupied, 1)

  // 6) Unknown receipt on retest keeps the seat, blocks wait/resume/release, never re-sends, then reconciles cleanly.
  let retestReq = null
  let duringRetest = null
  fx.sessionMap.get('part-android').sleeping = true
  fx.setPromptBehavior(async req => {
    retestReq = req
    duringRetest = service.capacityService.checkSessionSlot({ sessionId: 'part-ios-2' })
    throw new Error('timeout')
  })
  const callsBeforeUnk = fx.promptCalls.length
  const unk = await execManage.execute({
    reference: 'acme/example#1', assignmentId: androidId, action: 'resume', conditionChange: '窗口开启 v3', observedVersion: 'v3',
  }, { agent: execAgent })
  assert.equal(unk.status, 'dispatch-unknown')
  assert.equal(duringRetest?.reason, 'waiting-capacity')
  delete fx.sessionMap.get('part-android').sleeping
  assert.equal(service.capacityService.settings().occupied, 2)
  assert.equal(fx.promptCalls.length, callsBeforeUnk + 1)
  await assert.rejects(
    () => execManage.execute({ reference: 'acme/example#1', assignmentId: androidId, action: 'resume', conditionChange: '重试 v3', observedVersion: 'v3' }, { agent: execAgent }),
    err => err.code === 'ASSIGNMENT_NOT_CONFIRMED',
  )
  await assert.rejects(
    () => execManage.execute({ reference: 'acme/example#1', assignmentId: androidId, action: 'wait', condition: '再等' }, { agent: execAgent }),
    err => err.code === 'ASSIGNMENT_NOT_CONFIRMED',
  )
  await assert.rejects(
    () => execManage.execute({ reference: 'acme/example#1', assignmentId: androidId, action: 'release', authorized: true, reason: '放弃' }, { agent: execAgent }),
    err => err.code === 'ASSIGNMENT_NOT_CONFIRMED',
  )
  assert.equal(fx.promptCalls.length, callsBeforeUnk + 1)
  assert.equal(service.capacityService.settings().occupied, 2)
  fx.inboxEvents.set('part-android', [
    ...(fx.inboxEvents.get('part-android') ?? []),
    { type: 'user/message', seq: 99, data: { source: { rpcId: retestReq.requestId } } },
  ])
  const reconciled = await execManage.execute({
    reference: 'acme/example#1', assignmentId: androidId, action: 'resume', conditionChange: '窗口开启 v3', observedVersion: 'v3',
  }, { agent: execAgent })
  assert.equal(reconciled.status, 'assigned')
  assert.equal(reconciled.reconciled, true)
  assert.equal(reconciled.assignment.wait.active, false)
  assert.equal(fx.promptCalls.length, callsBeforeUnk + 1)
  fx.setPromptBehavior(null)

  // 7) Takeover-retest is gated by real capacityCheck (no comment write when full) and succeeds after release frees a seat.
  await execManage.execute({
    reference: 'acme/example#1', assignmentId: androidId, action: 'wait', condition: '待接任复测', version: 'v3',
  }, { agent: execAgent })
  assert.equal(service.capacityService.settings().occupied, 1)
  const filler = await ownerAssign.execute({
    reference: 'acme/example#2',
    participants: [{ sessionId: 'part-ios-2', label: 'iOS-B', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] }],
  }, { agent: ownerAgent })
  const fillerAssign = filler.assignments[0]
  assert.equal(filler.status, 'assigned')
  assert.equal(service.capacityService.settings().occupied, 2)

  fx.sessionMap.set('part-android', { id: 'part-android', archived: true, header: { cwd: fx.wsDir } })
  await source.get('hive_tools', execAgent).execute({ group: 'records' }, { agent: execAgent })
  const plan1 = await source.get('hive_read_issue_plan', execAgent).execute({ reference: 'acme/example#1' }, { agent: execAgent })
  await source.get('hive_tools', execAgent).execute({ group: 'participation' }, { agent: execAgent })
  const patchesBeforeTakeover = JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8')).patches
  const takeoverBlocked = await execManage.execute({
    reference: 'acme/example#1', assignmentId: androidId, action: 'resume',
    conditionChange: '原会话归档接任', observedVersion: 'v4', replacementSessionId: 'part-android-2',
    expectedCommentDigest: plan1.comment.digest, siteSummary: '核对现场',
  }, { agent: execAgent })
  assert.equal(takeoverBlocked.status, 'capacity-blocked')
  assert.equal(takeoverBlocked.wrote, false)
  assert.equal(JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8')).patches, patchesBeforeTakeover)

  // Release the active seat on issue #2 -> occupied drops 2 -> 1 -> takeover succeeds.
  const released2 = await ownerManage.execute({
    reference: 'acme/example#2', assignmentId: fillerAssign.assignmentId, action: 'release', authorized: true, reason: '让出最后席位',
  }, { agent: ownerAgent })
  assert.equal(released2.status, 'cancelled')
  assert.equal(service.capacityService.settings().occupied, 1)

  const takeoverOk = await execManage.execute({
    reference: 'acme/example#1', assignmentId: androidId, action: 'resume',
    conditionChange: '原会话归档接任', observedVersion: 'v4', replacementSessionId: 'part-android-2',
    expectedCommentDigest: plan1.comment.digest, siteSummary: '核对现场',
  }, { agent: execAgent })
  assert.equal(takeoverOk.status, 'assigned')
  assert.equal(takeoverOk.takeover, true)
  assert.equal(takeoverOk.assignment.sessionId, 'part-android-2')
  assert.equal(service.capacityService.settings().occupied, 2)
})
