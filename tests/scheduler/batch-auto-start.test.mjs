import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openStartAuthorizationStore } from '../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { createStartAuthorization } from '../../plugin/dsh-ghost-hive/lib/start/authorization.js'
import { createStartAuthorizationCommandHandler } from '../../plugin/dsh-ghost-hive/lib/start/command.js'
import { verifyBatchStartSource } from '../../plugin/dsh-ghost-hive/lib/start/source.js'
import { createConsultService } from '../../plugin/dsh-ghost-hive/lib/consult.js'
import { executeCoordinateIteration } from '../../plugin/dsh-ghost-hive/lib/coordinate.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { allSpaceRepos, repositoryKey } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { summarizeUserTurns } from '../../plugin/dsh-ghost-hive/lib/resume-guidance.js'

const execFileAsync = promisify(execFile)
const MAIN = 'session-main'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function initWorktreeWorkspace(root, name) {
  const base = path.join(root, 'worktree-fixture-' + name)
  const remote = path.join(base, 'remote.git')
  const seed = path.join(base, 'seed')
  const checkout = path.join(root, 'ws-' + name)
  fs.mkdirSync(seed, { recursive: true })
  await execFileAsync('git', ['init', '--bare', '--initial-branch=main', remote])
  const git = (cwd, args) => execFileAsync('git', ['-C', cwd, ...args])
  await git(seed, ['init', '-b', 'main'])
  await git(seed, ['config', 'user.email', 'hive@example.test'])
  await git(seed, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(seed, 'README.md'), '# fixture\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'initial'])
  await git(seed, ['remote', 'add', 'origin', remote])
  await git(seed, ['push', 'origin', 'main'])
  await git(seed, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(seed, 'dev.txt'), 'dev base\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'dev base'])
  await git(seed, ['push', 'origin', 'dev'])
  await git(seed, ['checkout', 'main'])
  await execFileAsync('git', ['clone', remote, checkout])
  await git(checkout, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/service-' + name + '.git'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  const realCheckout = fs.realpathSync(checkout)
  return { remote, checkout: realCheckout }
}

const fullRepo = name => 'github.com/acme-org/service-' + name
const keyOf = (name, n) => fullRepo(name) + '#' + n
const issueFor = ref => ({
  number: ref.number, title: '批量交办工单 ' + ref.repo + '#' + ref.number, url: ref.url, state: 'OPEN', labels: [],
  updatedAt: '2026-12-25T00:00:00.000Z', bodyExcerpt: '独立验收：实现并运行测试', bodyTruncated: false,
  blockedBy: [], blockedByTotal: 0, blockedByTruncated: false, subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false,
})

function createSessionController() {
  const sessions = new Map()
  const calls = { created: [], prompted: [] }
  const behavior = { holdCompletion: false, holdFor: null, afterPromptStart: null }
  let counter = 0
  const push = (session, type, data) => {
    const seq = session.events.length === 0 ? 1 : session.events.at(-1).seq + 1
    const event = { seq, type, time: Date.now(), data }
    session.events.push(event)
    session.state.cursor = seq
    return event
  }
  return {
    sessions, calls,
    behavior,
    finishTurn(sessionId) {
      const session = sessions.get(sessionId)
      if (!session || session.openTurn === null) return null
      const turn = session.openTurn
      push(session, 'assistant/message', { turn, message: { role: 'assistant', content: [{ type: 'text', text: '已开始开发' }] } })
      const ended = push(session, 'turn/end', { turn, reason: { kind: 'completed' } })
      session.openTurn = null
      session.state = { cursor: ended.seq, active: true, running: false, queue: [], pendingInput: [] }
      if (typeof this.onFinishTurn === 'function') this.onFinishTurn(sessionId, ended)
      return ended
    },
    seedUserTurn(sessionId, text) {
      const session = { id: sessionId, cwd: null, events: [], prompted: new Set(), openTurn: null, deferredPrompts: [], state: { cursor: 0, active: false, running: false, queue: [], pendingInput: [] } }
      sessions.set(sessionId, session)
      push(session, 'turn/start', { turn: 1 })
      push(session, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
      push(session, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
      session.state = { cursor: session.events.at(-1).seq, active: true, running: false, queue: [], pendingInput: [] }
    },
    async create({ cwd, workspaceId }) {
      const id = 'session-' + (++counter)
      sessions.set(id, { id, cwd, events: [], prompted: new Set(), openTurn: null, deferredPrompts: [], state: { cursor: 0, active: false, running: false, queue: [], pendingInput: [] } })
      calls.created.push({ id, cwd, workspaceId })
      return { sessionId: id }
    },
    async rename({ sessionId, title }) { return { title, seq: 1 } },
    async prompt(request) {
      calls.prompted.push(request)
      const session = sessions.get(request.sessionId)
      if (!session) throw Object.assign(new Error('Session not found'), { name: 'ApiSessionNotFound' })
      if (session.prompted.has(request.requestId)) return { accepted: true }
      session.prompted.add(request.requestId)
      if (session.openTurn !== null) {
        session.deferredPrompts.push(request)
        return { accepted: true }
      }
      const turn = session.events.filter(e => e.type === 'turn/start').length + 1
      push(session, 'turn/start', { turn })
      push(session, 'user/message', { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content ?? [{ type: 'text', text: String(request.text ?? '') }] })
      if (typeof behavior.afterPromptStart === 'function') await behavior.afterPromptStart(request, session)
      if (behavior.holdCompletion || (typeof behavior.holdFor === 'function' && behavior.holdFor(request, session))) {
        session.openTurn = turn
        session.state = { cursor: session.events.at(-1).seq, active: true, running: true, queue: [], pendingInput: [] }
        return { accepted: true }
      }
      push(session, 'assistant/message', { turn, message: { role: 'assistant', content: [{ type: 'text', text: '已开始开发' }] } })
      push(session, 'turn/end', { turn, reason: { kind: 'completed' } })
      session.state = { cursor: session.events.at(-1).seq, active: true, running: false, queue: [], pendingInput: [] }
      return { accepted: true }
    },
    async events({ address, beforeSeq }) {
      const session = sessions.get(address.sessionId)
      if (!session) throw Object.assign(new Error('Session not found'), { name: 'ApiSessionNotFound' })
      const events = session.events.filter(e => beforeSeq === undefined || e.seq < beforeSeq)
      return { records: events.map(event => ({ type: 'event', event })), hasMore: false, cursor: session.events.at(-1)?.seq ?? 0 }
    },
    async list() { return { items: [...sessions.values()].map(s => ({ sessionId: s.id, cwd: s.cwd, running: s.state.running, agentAvailable: true, blank: s.events.length === 0 })) } },
    async state({ sessionId }) { const s = sessions.get(sessionId); return s ? { ...s.state, queue: [], pendingInput: [] } : null },
    async resolveAgent(sessionId) {
      if (!sessions.has(sessionId)) throw Object.assign(new Error('Session not found'), { name: 'ApiSessionNotFound' })
      return { agent: { id: sessionId, model: { select() {} }, inject() {}, status: 'idle', whenIdle: async () => {} } }
    },
  }
}

async function setup(t, { mode = 'full', capacity = 5, issues = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-98-batch-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: '按仓交办自动开工', multiRepoMode: true })
  const controller = createSessionController()
  const workspaces = new Map()
  const sessionMembers = new Map()
  const fixtures = {}
  for (const name of ['coord', 'alpha', 'beta']) {
    const fx = await initWorktreeWorkspace(root, name)
    fixtures[name] = fx
    const id = 'ws-' + name
    const ws = { id, path: fx.checkout, title: name + ' 工作区', defaultEnvironmentId: undefined }
    workspaces.set(id, ws)
    sessionMembers.set(id, new Set([MAIN]))
    const facts = {
      gitRoot: fx.checkout, repoName: 'service-' + name,
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-' + name + '.git', host: 'github.com', owner: 'acme-org', repo: 'service-' + name },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    }
    const binding = { spaceId: space.id, workspace: { id: ws.id, title: ws.title, path: ws.path }, repoFacts: facts }
    if (name === 'coord') store.enableMultiRepo(binding)
    else store.bindWorkspace(binding)
  }
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  const gitWrapper = path.join(binDir, 'git')
  fs.writeFileSync(gitWrapper, "#!/usr/bin/env node\n// Local-only git boundary for this fixture: real get-url values stay on https://github.com/... so\n// production remote validation runs unchanged; fetch/push/ls-remote are mapped to local bare repos.\nimport fs from 'node:fs'\nimport path from 'node:path'\nimport { spawnSync } from 'node:child_process'\nconst map = JSON.parse(fs.readFileSync(process.env.HIVE98_REMOTE_MAP, 'utf8'))\nconst argv = process.argv.slice(2)\nlet cwd = process.cwd()\nfor (let i = 0; i < argv.length - 1; i++) if (argv[i] === '-C') cwd = argv[i + 1]\nconst isNet = v => /^(?:https?|ssh|git):\\/\\//i.test(v)\nconst rewritten = argv.slice()\nconst vi = rewritten.findIndex(a => ['fetch', 'push', 'ls-remote', 'clone'].includes(a))\nif (vi >= 0) {\n  for (let k = vi + 1; k < rewritten.length; k++) {\n    const a = rewritten[k]\n    if (a === '--') { k++; continue }\n    if (a.startsWith('-')) continue\n    if (isNet(a)) {\n      const local = map[a.toLowerCase()] ?? map[a]\n      if (!local) { process.stderr.write('fixture git: blocked network url ' + a + '\\n'); process.exit(2) }\n      rewritten[k] = local\n      break\n    }\n    if (!path.isAbsolute(a) && !a.includes('/')) {\n      const cfg = spawnSync('/usr/bin/git', ['-C', cwd, 'config', '--get', 'remote.' + a + '.url'], { encoding: 'utf8' })\n      const url = (cfg.stdout || '').trim()\n      const local = map[url.toLowerCase()] ?? map[url]\n      if (!local) { process.stderr.write('fixture git: blocked remote ' + a + ' ' + url + '\\n'); process.exit(2) }\n      rewritten[k] = local\n      break\n    }\n    break\n  }\n}\nconst r = spawnSync('/usr/bin/git', rewritten, { stdio: 'inherit', env: process.env })\nif (r.error) { process.stderr.write(String(r.error) + '\\n'); process.exit(1) }\nprocess.exit(r.status ?? 1)\n", { mode: 0o755 })
  const remoteMap = {}
  for (const [name, fx] of Object.entries(fixtures)) remoteMap['https://github.com/acme-org/service-' + name + '.git'] = fx.remote
  const mapPath = path.join(root, 'git-remote-map.json')
  fs.writeFileSync(mapPath, JSON.stringify(remoteMap))
  const previousPath = process.env.PATH
  process.env.HIVE98_REMOTE_MAP = mapPath
  process.env.PATH = binDir + path.delimiter + (previousPath ?? '')
  t.after(() => { process.env.PATH = previousPath; delete process.env.HIVE98_REMOTE_MAP })
  const workspaceRegistry = {
    get(id) {
      const ws = workspaces.get(id)
      if (!ws) return undefined
      const members = sessionMembers.get(id) ?? new Set()
      sessionMembers.set(id, members)
      return { ...ws, sessionIds: [...members], async attachSession(sessionId) { members.add(sessionId) } }
    },
    list() { return [...workspaces.keys()].map(id => workspaceRegistry.get(id)) },
    async create(pathArg, title) {
      const realPath = fs.realpathSync(pathArg)
      const existing = [...workspaces.values()].find(w => fs.realpathSync(w.path) === realPath)
      if (existing) return workspaceRegistry.get(existing.id)
      const id = 'ws-exec-' + (workspaces.size + 1)
      const ws = { id, path: pathArg, title: title ?? null, defaultEnvironmentId: undefined }
      workspaces.set(id, ws)
      sessionMembers.set(id, new Set([MAIN]))
      return workspaceRegistry.get(id)
    },
  }

  const listeners = new Map()
  const issueData = ref => {
    const base = issueFor(ref)
    const extra = typeof issues === 'function' ? issues(ref, base) : (issues?.[ref.number] ?? null)
    return extra ? { ...base, ...extra } : base
  }
  const agents = new Map()
  const liveSessions = new Map()
  const workingDirectory = {
    get: session => controller.sessions.get(session.id)?.cwd,
    async set(agent, cwd) {
      const session = controller.sessions.get(agent.session.id)
      assert.equal(session.cwd, agent.session.header.cwd)
      assert.equal(path.dirname(path.dirname(cwd)), agent.session.header.cwd)
      assert.equal(path.basename(path.dirname(cwd)), '.worktree')
      session.cwd = cwd
    },
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    workspaceRegistry,
    sessionController: controller,
    agents: { get(id) { return agents.get(id) } },
    subagents: { waitForTreeWork: async () => false },
    jobs: null,
    sessions: { get(sessionId) { return liveSessions.get(sessionId) } },
    permissionPresets: { set() {} },
    get(name) { return { workingDirectory, workspaceRegistry, sessionController: controller, agents: ctx.agents, subagents: ctx.subagents, jobs: null, logger: ctx.logger }[name] },
    on(eventName, handler) { if (!listeners.has(eventName)) listeners.set(eventName, []); listeners.get(eventName).push(handler) },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') t.after(() => dispose()) },
  }
  const origControllerCreate = controller.create.bind(controller)
  controller.create = async request => {
    const out = await origControllerCreate({ ...request, cwd: request.cwd ?? workspaces.get(request.workspaceId)?.path })
    if (request?.workspaceId && sessionMembers.has(request.workspaceId)) sessionMembers.get(request.workspaceId).add(out.sessionId)
    liveSessions.set(out.sessionId, { id: out.sessionId, header: { cwd: controller.sessions.get(out.sessionId).cwd }, snapshotEvents: () => controller.sessions.get(out.sessionId)?.events ?? [] })
    agents.set(out.sessionId, { id: out.sessionId, session: liveSessions.get(out.sessionId), get status() { return controller.sessions.get(out.sessionId)?.state.running ? 'running' : 'idle' }, whenIdle: async () => {}, model: { select() {} }, inject() {} })
    return out
  }
  const emit = (sessionId, type, data) => {
    const session = controller.sessions.get(sessionId)
    const event = { seq: session ? (session.events.at(-1)?.seq ?? 0) + 1 : 1, type, time: Date.now(), data }
    if (session) session.events.push(event)
    for (const listener of listeners.get('session/event') ?? []) listener({ id: sessionId }, event)
    return event
  }
  controller.onFinishTurn = (sessionId, event) => {
    for (const listener of listeners.get('session/event') ?? []) listener({ id: sessionId }, event)
  }

  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  store.setManagerSession({ spaceId: space.id, sessionId: MAIN })
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  let capacityService = null
  const consult = createConsultService({
    ctx, store, intakeStore, executionStore, stateDir: path.join(stateDir, 'consult'),
    onReplyRouted: () => { capacityService?.notifyIntakeMutation?.() },
    assertCoordinator: (spaceId, sessionId) => spaceId === space.id && sessionId === MAIN,
  })
  const worktreeStore = openWorktreeStore(path.join(root, 'worktrees.json'))
  const policyStore = openStartAuthorizationStore({ filePath: path.join(stateDir, 'start-authorization.json') })
  policyStore.setMode({ scope: 'global' }, mode)
  const modelCalls = []
  const startAuthorization = createStartAuthorization({
    store: policyStore,
    readEvents: async sessionId => controller.sessions.get(sessionId)?.events ?? [],
    getPlanHandoff: ({ spaceId, issueKey } = {}) => intakeStore.getPlanHandoff({ spaceId, issueKey }),
    authorizeModel: async input => { modelCalls.push(input.target.issueKey); return { decision: 'allow', reason: 'fixture-model-allow' } },
  })
  ;({ capacityService } = createCapacityService(ctx, {
    multiRepo: { allSpaceRepos, repositoryKey },
    store, intakeStore, executionStore, worktreeStore,
    nativeServices: () => ({ sessionController: controller, agents: ctx.agents, subagents: ctx.subagents, jobs: null }),
  }, {
    capacity, capacityConsult: consult, capacitySettingsPath: path.join(stateDir, 'capacity.json'), startAuthorization,
    capacityReadIssue: async ({ ref }) => issueData(ref),
  }))
  const commandHandler = createStartAuthorizationCommandHandler({
    store: policyStore, authorization: startAuthorization, intakeStore,
    onChanged: () => { capacityService?.notifyStartAuthorizationChanged?.() },
  })

  const runCoordinate = async (refs, text) => {
    if (!controller.sessions.get(MAIN)) controller.seedUserTurn(MAIN, '初始化主会话')
    const session = controller.sessions.get(MAIN)
    const turn = session.events.filter(e => e.type === 'turn/start').length + 1
    session.openTurn = turn
    emit(MAIN, 'turn/start', { turn })
    emit(MAIN, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    emit(MAIN, 'step/start', { turn, step: 1 })
    const agent = {
      session: { id: MAIN, header: { id: MAIN, cwd: fixtures.coord.checkout }, readEvents: async () => session.events },
      model: { current: () => ({ provider: 'fixture', model: 'fixture-model' }) },
    }
    const result = await executeCoordinateIteration({
      listSpaces: () => store.listSpaces(),
      workspaceRegistry,
      agent,
      spaceId: space.id,
      references: refs,
      intakeStore,
      consult,
      readIssue: async ({ ref }) => issueData(ref),
    })
    return { result, turn }
  }

  const envelopeOf = (result, name) => result.plan.handoff.ownerEnvelopes.find(item => item.repoKey === fullRepo(name))
  const speak = async (result, name, answer, results = null, subset = null) => {
    const envelope = envelopeOf(result, name)
    const delivery = result.deliveries.find(item => item.repoKey === fullRepo(name))
    const sessionId = delivery.ownerSessionId
    const payload = { consultId: envelope.consultId, answer }
    if (results) {
      payload.planReceipt = {
        repoKey: envelope.repoKey, ownerId: envelope.ownerId, issueKeys: subset ?? envelope.issueKeys,
        items: Object.entries(results).map(([num, r]) => ({ issueKey: keyOf(name, Number(num)), ownerId: envelope.ownerId, result: r.result, splitSummary: r.summary ?? ('核对并处理工单 ' + num) })),
      }
    }
    emit(sessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify(payload) }] } })
    await sleep(30)
  }

  const startedTickets = () => executionStore.list()
    .filter(r => r.sessionId && r.deliveries.some(d => d.status === 'accepted' || d.status === 'observed'))
    .map(r => r.repoKey.split('/').pop() + '#' + r.number).sort()
  const verifyNativeStart = (repoKey, number) => {
    const r = executionStore.getByIssue(repoKey, number)
    assert.ok(r?.sessionId, 'native session created for ' + repoKey + '#' + number)
    const s = controller.sessions.get(r.sessionId)
    assert.ok(s, 'native session exists in controller')
    const firstUser = s.events.find(e => e.type === 'user/message')
    assert.ok(firstUser, 'first development prompt written to native session')
    assert.ok(s.events.some(e => e.type === 'turn/end'), 'native first development turn ran')
    const wt = s.cwd
    assert.ok(wt && fs.existsSync(wt), 'isolated git worktree exists on disk: ' + wt)
    assert.ok(wt.includes('.worktree'), 'worktree is isolated from main checkout')
    return { sessionId: r.sessionId, worktree: wt, promptSeq: firstUser.seq }
  }
  const waitStarted = async (expected, ms = 15000) => {
    const target = [...expected].sort()
    for (let waited = 0; waited <= ms; waited += 100) {
      await sleep(100)
      if (JSON.stringify(startedTickets()) === JSON.stringify(target)) return
    }
    assert.deepEqual(startedTickets(), target, 'timed out waiting for expected started tickets')
  }
  const settleNudge = sleep

  return {
    root, store, spaceId: space.id, intakeStore, executionStore, worktreeStore, policyStore, startAuthorization,
    consult, capacityService, controller, modelCalls, runCommand: rawInput => commandHandler({ rawInput }),
    runCoordinate, emit,
    completeTurn: (turn, kind = 'completed') => {
      const session = controller.sessions.get(MAIN)
      emit(MAIN, 'turn/end', { turn, reason: { kind } })
      session.openTurn = null
      for (const req of session.deferredPrompts.splice(0)) void controller.prompt(req)
    },
    abortTurn: turn => {
      const session = controller.sessions.get(MAIN)
      emit(MAIN, 'turn/end', { turn, reason: { kind: 'aborted' } })
      session.openTurn = null
      for (const req of session.deferredPrompts.splice(0)) void controller.prompt(req)
    },
    speak, verifyNativeStart, startedTickets, settleNudge, waitStarted,
  }
}

test('#98 confirmed & authorized batch handoff auto-starts real native session + first dev action after turn completes; unconfirmed/blocked items alone held; repeat handoff never re-dispatches', async t => {
  const f = await setup(t, { mode: 'full' })
  const alpha1 = keyOf('alpha', 1)
  f.intakeStore.takeOver({
    space: f.store.getSpace(f.spaceId),
    ref: { host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 1, repoKey: fullRepo('alpha'), key: alpha1, url: 'https://github.com/acme-org/service-alpha/issues/1' },
    issue: issueFor({ number: 1, repo: 'service-alpha', url: 'https://github.com/acme-org/service-alpha/issues/1' }),
    sessionId: MAIN, startRequested: false, queue: { ready: true, blockers: [] }, claimMainSession: true,
  })
  const beforeIntent = structuredClone(f.intakeStore.listTakeovers().find(r => r.repoKey === fullRepo('alpha') && r.number === 1).startIntent)

  const refs = ['acme-org/service-alpha#1', 'acme-org/service-alpha#2', 'acme-org/service-beta#3']
  const text = '制定迭代计划：' + refs.join(' ') + '，并开工，协商'
  const { result: first, turn } = await f.runCoordinate(refs, text)
  assert.equal(first.plan.dispatch.started, true)
  assert.equal(first.plan.authorization.mode === 'none', false)
  assert.deepEqual(first.registration.handoff.issueKeys.slice().sort(), [keyOf('alpha', 1), keyOf('alpha', 2), keyOf('beta', 3)].sort())

  await f.speak(first, 'alpha', 'alpha 已核对：1 接单，2 暂缓。', { 1: { result: 'accepted' }, 2: { result: 'deferred' } })

  await f.settleNudge(150)
  assert.deepEqual(f.startedTickets(), [], 'open native source turn must not start anything')

  f.completeTurn(turn)
  await f.waitStarted(['service-alpha#1'])

  assert.deepEqual(f.startedTickets(), ['service-alpha#1'], 'only confirmed & authorized alpha#1 starts; beta unconfirmed does not block alpha')
  f.verifyNativeStart(fullRepo('alpha'), 1)

  const afterIntent = f.intakeStore.listTakeovers().find(r => r.repoKey === fullRepo('alpha') && r.number === 1).startIntent
  assert.deepEqual(afterIntent, beforeIntent, 'existing ticket startIntent not rewritten to forge ordinary intent')
  const childrenOfAlpha = f.intakeStore.listTakeovers().filter(r => r.parentKey === alpha1)
  assert.equal(childrenOfAlpha.length, 0, 'no synthetic children / re-split of existing ticket')

  const repeat = await f.runCoordinate(refs, text)
  assert.deepEqual(repeat.result.registration.createdKeys, [], 'repeat handoff creates no duplicate tickets')
  assert.equal(repeat.result.registration.existingKeys.length, 3)
  f.completeTurn(repeat.turn)
  await f.settleNudge(300)
  assert.deepEqual(f.startedTickets(), ['service-alpha#1'], 'repeat handoff never re-dispatches already started tickets')
})

test('#98 plain discussion never auto-starts; forbidden & revoked block only affected tickets in a confirmed full-mode batch', async t => {
  const f = await setup(t, { mode: 'full' })
  const disc = await f.runCoordinate(['acme-org/service-alpha#31'], '讨论一下 acme-org/service-alpha#31 的方案，先不开工')
  assert.equal(disc.result.plan.dispatch.started, false)
  f.completeTurn(disc.turn)
  await f.settleNudge(150)
  assert.deepEqual(f.startedTickets(), [])

  f.policyStore.setForbidden({ scope: 'task', id: keyOf('alpha', 33) }, true)
  const refs = ['acme-org/service-alpha#32', 'acme-org/service-alpha#33', 'acme-org/service-alpha#34']
  const batch = await f.runCoordinate(refs, '制定迭代计划：' + refs.join(' ') + '，并开工，协商')
  await f.speak(batch.result, 'alpha', '三单均核对。', { 32: { result: 'accepted' }, 33: { result: 'accepted' }, 34: { result: 'accepted' } })
  f.completeTurn(batch.turn)

  const s = f.controller.sessions.get(MAIN)
  const nextTurn = s.events.filter(e => e.type === 'turn/start').length + 1
  f.emit(MAIN, 'turn/start', { turn: nextTurn })
  f.emit(MAIN, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: keyOf('alpha', 34) + ' 不要开工，取消启动' }] })
  f.emit(MAIN, 'turn/end', { turn: nextTurn, reason: { kind: 'completed' } })
  await f.waitStarted(['service-alpha#32'])
  assert.equal(f.startedTickets().includes('service-alpha#32'), true, '#32 starts')
  assert.equal(f.startedTickets().includes('service-alpha#33'), false, 'forbidden #33 never starts')
  assert.equal(f.startedTickets().includes('service-alpha#34'), false, 'revoked #34 never starts')
})

test('#98 four-tier manual mode verifies batch source as confirm (not source-unbound deny), manual approval starts once; aborted source turn never authorizes', async t => {
  const f = await setup(t, { mode: 'manual' })
  const refs = ['acme-org/service-beta#41']
  const batch = await f.runCoordinate(refs, '制定迭代计划：' + refs.join(' ') + '，并开工，协商')
  await f.speak(batch.result, 'beta', 'beta 确认接单。', { 41: { result: 'accepted' } })
  f.completeTurn(batch.turn)
  await f.settleNudge(150)
  assert.deepEqual(f.startedTickets(), [], 'manual mode waits for human confirmation')
  const record = f.intakeStore.listTakeovers().find(r => r.repoKey === fullRepo('beta') && r.number === 41)
  const decision = await f.startAuthorization.evaluate(record)
  assert.equal(decision.effect, 'confirm', 'decision=' + JSON.stringify(decision) + ' turns=' + JSON.stringify(summarizeUserTurns(f.controller.sessions.get(MAIN).events, [], { includeOpen: true })))
  await f.startAuthorization.manualDecision(keyOf('beta', 41), 'approved', f.intakeStore.listTakeovers())
  f.capacityService.notifyStartAuthorizationChanged()
  await f.waitStarted(['service-beta#41'])
  assert.deepEqual(f.startedTickets(), ['service-beta#41'])
  f.verifyNativeStart(fullRepo('beta'), 41)

  f.policyStore.setMode({ scope: 'global' }, 'full')
  const refs2 = ['acme-org/service-beta#42']
  const batch2 = await f.runCoordinate(refs2, '制定迭代计划：' + refs2.join(' ') + '，并开工，协商')
  await f.speak(batch2.result, 'beta', '42 接单。', { 42: { result: 'accepted' } })
  f.abortTurn(batch2.turn)
  await f.settleNudge(200)
  assert.equal(f.startedTickets().includes('service-beta#42'), false, 'aborted source turn cannot authorize start')
})

test('#98 independent later batch B starts while earlier batch A on another repo is still unconfirmed; batch B ledger never authorizes batch A tickets', async t => {
  const f = await setup(t, { mode: 'full' })
  const batchA = await f.runCoordinate(['acme-org/service-alpha#51'], '制定迭代计划：acme-org/service-alpha#51，并开工，协商')
  assert.equal(batchA.result.plan.dispatch.started, true)
  f.completeTurn(batchA.turn)
  await f.speak(batchA.result, 'alpha', '收到，还在逐单分页核对。')
  await f.settleNudge(200)
  assert.deepEqual(f.startedTickets(), [], 'batch A unconfirmed on alpha')

  const batchB = await f.runCoordinate(['acme-org/service-beta#52'], '制定迭代计划：acme-org/service-beta#52，并开工，协商')
  await f.speak(batchB.result, 'beta', 'beta 52 接单。', { 52: { result: 'accepted' } })
  f.completeTurn(batchB.turn)
  await f.waitStarted(['service-beta#52'])
  assert.deepEqual(f.startedTickets(), ['service-beta#52'], 'batch B starts while batch A remains unconfirmed and unauthorized')
})

test('#98 index.js production wiring passes intakeStore.getPlanHandoff into createStartAuthorization', async () => {
  const src = fs.readFileSync(new URL('../../plugin/dsh-ghost-hive/index.js', import.meta.url), 'utf8')
  const match = src.match(/createStartAuthorization\(\{[\s\S]*?\n  \}\)/)
  assert.ok(match, 'index.js calls createStartAuthorization')
  assert.match(match[0], /getPlanHandoff/, 'index.js wires getPlanHandoff from intakeStore into startAuthorization')
})

test('#217 a business-only handoff inherits the same live coordination takeover turn', async t => {
  const controller = createSessionController()
  const parentKey = keyOf('alpha', 61)
  const issueKey = keyOf('beta', 62)
  controller.seedUserTurn(MAIN, '接管 ' + parentKey + ' 并开工，通知负责人')
  const source = { userSeq: 2, turnSeq: 1, turn: 1 }
  const common = { spaceId: 'space-1', mainSessionId: MAIN, takeover: { state: 'taken-over' }, issueState: 'OPEN' }
  const child = { ...common, repoKey: fullRepo('beta'), number: 62, role: 'child', parentKey, startIntent: { requested: true, source, sessionId: MAIN } }
  const root = { ...common, repoKey: fullRepo('alpha'), number: 61, role: 'root', parentKey: null, coordinationOnly: true, plan: { items: [
    { key: parentKey, role: 'root', included: true, summary: true, authorization: { source: 'direct-takeover-user-turn', sessionId: MAIN, startRequested: true, startSource: source } },
    { key: issueKey, role: 'child', included: true, summary: false, authorization: { source: 'original-snapshot-observed-at-baseline' } },
  ] } }
  const ownership = { kind: 'iteration-child', ticketKey: issueKey, parentKey, ownerKey: parentKey, spaceId: common.spaceId }
  const plan = { planId: 'business', dispatch: { started: true }, items: [{ key: issueKey, included: true, ownership }],
    authorization: { mode: 'registered-intake', evidence: [{ issueKey, registeredIntake: true, registeredStart: true }] } }
  const handoff = { spaceId: common.spaceId, mainSessionId: MAIN, planId: plan.planId, plan, source, issueKeys: [issueKey] }
  const events = controller.sessions.get(MAIN).events
  const options = { readEvents: async () => events, getPlanHandoff: () => handoff, getTakeover: ref => ref.repoKey === root.repoKey && ref.number === 61 ? root : null }
  const verify = (changes = {}, overrides = {}) => verifyBatchStartSource({ ...child, ...changes }, { ...options, ...overrides })
  assert.equal((await verify()).reason, 'verified-batch-source')
  for (const changes of [{ plan: null }, { coordinationOnly: false }, { mainSessionId: 'other' }, { spaceId: 'other' }, { hold: { active: true } }, { issueState: 'CLOSED' }, { scope: { state: 'cancelled' } }]) {
    assert.equal((await verify({}, { getTakeover: () => ({ ...root, ...changes }) })).ok, false)
  }
  assert.equal((await verify({ startIntent: { ...child.startIntent, source: { ...source, turnSeq: 8 } } })).ok, false)
  plan.items.push({ key: parentKey, included: false })
  assert.equal((await verify()).ok, false)
  plan.items.pop()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-summary-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openStartAuthorizationStore({ filePath: path.join(dir, 'start.json') })
  store.setMode({ scope: 'global' }, 'full')
  const auth = createStartAuthorization({ store, ...options })
  await auth.preflight([child])
  assert.equal(auth.peek(child)?.effect, 'allow')
  root.plan.items[1].cancelled = true
  assert.equal(auth.peek(child), null)
  assert.equal((await verify()).ok, false)
  root.plan.items[1].cancelled = false
  const racing = createStartAuthorization({ store, ...options, readEvents: async () => { root.hold = { active: true }; return events } })
  assert.equal((await racing.evaluate(child)).reason, 'source-changed')
  delete root.hold
  events.push({ seq: events.at(-1).seq + 1, type: 'turn/start', data: { turn: 2 } })
  events.push({ seq: events.at(-1).seq + 1, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: parentKey + ' 不要开工' }] } })
  assert.equal((await verify()).reason, 'source-revoked')
})

test('#98 batch source scope: sibling B cannot borrow A mention; verified children inherit only from named root; revoking root revokes children', async () => {
  const controller = createSessionController()
  const root61 = keyOf('alpha', 61)
  const child62 = keyOf('alpha', 62)
  const sibling63 = keyOf('beta', 63)
  const rogue64 = keyOf('beta', 64)
  const orphan66 = keyOf('beta', 66)
  controller.seedUserTurn(MAIN, '制定迭代计划：' + root61 + '，并开工，协商')
  const plan = {
    planId: 'plan-scope', version: 1, dispatch: { started: true }, authorization: { mode: 'full' },
    items: [
      { key: root61, included: true, ownership: { kind: 'standalone', parentKey: null } },
      { key: child62, included: true, ownership: { kind: 'iteration-child', parentKey: root61 } },
      { key: sibling63, included: true, ownership: { kind: 'standalone', parentKey: null } },
      { key: rogue64, included: true, ownership: { kind: 'standalone', parentKey: null } },
      { key: orphan66, included: true, ownership: { kind: 'iteration-child', parentKey: keyOf('alpha', 60) } },
    ],
  }
  const handoff = {
    spaceId: 'space-1', planId: 'plan-scope', mainSessionId: MAIN, registeredAt: '2026-12-26T00:00:00.000Z',
    issueKeys: [root61, child62, sibling63, rogue64, orphan66], plan,
    source: { userSeq: 2, turnSeq: 1, turn: 1 },
  }
  const readEvents = async sessionId => controller.sessions.get(sessionId)?.events ?? []
  const verify = record => verifyBatchStartSource(record, { readEvents, getPlanHandoff: () => handoff })
  const alpha = number => ({ spaceId: 'space-1', repoKey: fullRepo('alpha'), number, parentKey: null })
  const beta = number => ({ spaceId: 'space-1', repoKey: fullRepo('beta'), number, parentKey: null })

  assert.equal((await verify(alpha(61))).reason, 'verified-batch-source', 'named root is covered')
  assert.equal((await verify({ ...alpha(62), parentKey: root61 })).reason, 'verified-batch-source', 'child inherits verified root authorization')
  assert.deepEqual([(await verify(beta(63))).ok, (await verify(beta(63))).reason], [false, 'source-unverified'], 'sibling B in same batch cannot borrow A mention')
  assert.deepEqual([(await verify({ ...beta(64), parentKey: root61 })).ok, (await verify({ ...beta(64), parentKey: root61 })).reason], [false, 'source-unverified'], 'self-declared parent without plan ownership cannot inherit')
  assert.deepEqual([(await verify({ ...beta(66), parentKey: keyOf('alpha', 60) })).ok, (await verify({ ...beta(66), parentKey: keyOf('alpha', 60) })).reason], [false, 'source-unverified'], 'child of unnamed root cannot inherit')

  // Root plan item must itself be valid/included for root authority to flow to children.
  const mkHandoff = items => ({
    ...handoff,
    plan: { ...plan, items },
  })
  const rootExcluded = mkHandoff([
    { key: root61, included: false, ownership: { kind: 'standalone', parentKey: null } },
    ...plan.items.slice(1),
  ])
  assert.equal((await verifyBatchStartSource({ ...alpha(62), parentKey: root61 }, { readEvents, getPlanHandoff: () => rootExcluded })).reason, 'source-unverified', 'child cannot inherit from an excluded root item')
  const rootCancelled = mkHandoff([
    { key: root61, included: true, cancelled: true, ownership: { kind: 'standalone', parentKey: null } },
    ...plan.items.slice(1),
  ])
  assert.equal((await verifyBatchStartSource({ ...alpha(62), parentKey: root61 }, { readEvents, getPlanHandoff: () => rootCancelled })).reason, 'source-unverified', 'child cannot inherit from a cancelled root item')
  const rootMissing = mkHandoff(plan.items.filter(item => item.key !== root61))
  assert.equal((await verifyBatchStartSource({ ...alpha(62), parentKey: root61 }, { readEvents, getPlanHandoff: () => rootMissing })).reason, 'source-unverified', 'child cannot inherit when root is absent from plan items')
  // Ownership ticketKey mismatch on the child plan item must fail closed.
  const childKeyMismatch = mkHandoff([
    plan.items[0],
    { key: child62, included: true, ownership: { ticketKey: keyOf('alpha', 99), kind: 'iteration-child', parentKey: root61 } },
  ])
  assert.equal((await verifyBatchStartSource({ ...alpha(62), parentKey: root61 }, { readEvents, getPlanHandoff: () => childKeyMismatch })).reason, 'source-unverified', 'mismatched ownership.ticketKey cannot inherit root authority')

  const session = controller.sessions.get(MAIN)
  const push = (type, data) => {
    const seq = session.events.length === 0 ? 1 : session.events.at(-1).seq + 1
    session.events.push({ seq, type, time: Date.now(), data })
  }
  session.openTurn = 2
  push('turn/start', { turn: 2 })
  push('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: root61 + ' 不要开工，取消启动' }] })
  push('turn/end', { turn: 2, reason: { kind: 'completed' } })
  session.openTurn = null

  assert.equal((await verify(alpha(61))).reason, 'source-revoked', 'later targeted revocation of root revokes root')
  assert.equal((await verify({ ...alpha(62), parentKey: root61 })).reason, 'source-revoked', 'later targeted revocation of root propagates to verified child')
  assert.deepEqual([(await verify(beta(63))).ok, (await verify(beta(63))).reason], [false, 'source-unverified'], 'targeted full-key revocation does not globally revoke an unrelated sibling')

  // Deferring the root later also propagates to its verified child (on a session without the earlier revoke).
  const deferController = createSessionController()
  deferController.seedUserTurn(MAIN, '制定迭代计划：' + root61 + '，并开工，协商')
  const ds = deferController.sessions.get(MAIN)
  ds.events.push(
    { seq: ds.events.at(-1).seq + 1, type: 'turn/start', time: Date.now(), data: { turn: 2 } },
    { seq: ds.events.at(-1).seq + 2, type: 'user/message', time: Date.now(), data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: root61 + ' 稍后开工，等测试通过再启动' }] } },
    { seq: ds.events.at(-1).seq + 3, type: 'turn/end', time: Date.now(), data: { turn: 2, reason: { kind: 'completed' } } },
  )
  const verifyDefer = record => verifyBatchStartSource(record, { readEvents: async sid => deferController.sessions.get(sid)?.events ?? [], getPlanHandoff: () => handoff })
  assert.equal((await verifyDefer({ ...alpha(62), parentKey: root61 })).reason, 'source-superseded', 'later targeted defer of root propagates to verified child')
  assert.equal((await verifyDefer(beta(63))).reason, 'source-unverified', 'defer of root does not mark unborrowed sibling as deferred')
})

test('#163 late formal owner confirmation auto-starts exactly one executor and repeated requests never add another', async t => {
  const f = await setup(t, { mode: 'full' })
  const refs = ['acme-org/service-alpha#71']
  const batch = await f.runCoordinate(refs, '制定迭代计划：' + refs.join(' ') + '，并开工，协商')
  assert.deepEqual(f.executionStore.list(), [], 'no executor order is pre-created while the source turn is still open')

  // The source turn ends before the repository owner answers. The completed
  // source nudge runs, but owner confirmation is still missing.
  f.completeTurn(batch.turn)
  await f.settleNudge(300)
  assert.deepEqual(f.executionStore.list(), [], 'authorized but unconfirmed batch never creates an executor order')
  assert.deepEqual(f.startedTickets(), [])

  // The owner now returns a real formal receipt. No test tick is called here:
  // the native owner reply must itself drive the production capacity path.
  f.controller.behavior.holdFor = request => f.executionStore.list().some(entry => entry.sessionId === request.sessionId)
  await f.speak(batch.result, 'alpha', 'alpha 正式接单。', { 71: { result: 'accepted' } })
  await f.waitStarted(['service-alpha#71'])

  const record = f.executionStore.getByIssue(fullRepo('alpha'), 71)
  const native = { sessionId: record.sessionId }
  assert.equal(f.executionStore.list().length, 1, 'exactly one execution order')
  assert.equal(f.controller.calls.created.filter(call => call.id === record.sessionId).length, 1, 'one executor session created')
  assert.equal(f.controller.calls.prompted.filter(call => call.sessionId === record.sessionId).length, 1, 'one first-action prompt delivered')
  assert.equal(record.seats.length, 1)
  assert.equal(record.seats[0].status, 'held')
  assert.equal(native.sessionId, record.sessionId)
  const session = f.controller.sessions.get(native.sessionId)
  assert.ok(session, 'native executor session exists')
  assert.equal(session.cwd.includes('.worktree'), true, 'isolated worktree handed to the executor session')
  const firstUser = session.events.find(event => event.type === 'user/message')
  assert.equal(firstUser.data.source.rpcId, record.deliveries[0].id, 'first native action is the registered delivery')
  assert.ok(['accepted', 'observed'].includes(record.deliveries[0].status), 'native receipt accepted/observed the first action: ' + record.deliveries[0].status)

  // Repeated formal confirmations and a later completed source turn nudge the
  // same capacity path again; the held execution remains the only executor.
  await f.speak(batch.result, 'alpha', 'alpha 再次确认接单。', { 71: { result: 'accepted' } })
  f.emit(MAIN, 'turn/start', { turn: 99 })
  f.emit(MAIN, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续推进' }] })
  f.emit(MAIN, 'turn/end', { turn: 99, reason: { kind: 'completed' } })
  await f.settleNudge(500)
  const again = f.executionStore.getByIssue(fullRepo('alpha'), 71)
  assert.equal(f.controller.calls.created.filter(call => call.id === again.sessionId).length, 1, 'repeat requests never create another executor')
  assert.equal(f.controller.calls.prompted.filter(call => call.sessionId === again.sessionId).length, 1, 'repeat requests never send another first action')
  assert.equal(again.id, record.id, 'same execution order')
  assert.equal(again.sessionId, record.sessionId, 'same incumbent executor')
  assert.equal(again.seats.length, 1, 'held seat is not re-requested or re-applied')
  assert.equal(f.executionStore.list().length, 1)
})

test('#163 authorization gate: owner-confirmed manual batch creates no executor until the real user confirm command, then auto-starts once', async t => {
  const f = await setup(t, { mode: 'manual' })
  const refs = ['acme-org/service-alpha#90']
  const batch = await f.runCoordinate(refs, '制定迭代计划：' + refs[0] + '，并开工，协商')
  await f.speak(batch.result, 'alpha', 'alpha 正式接单。', { 90: { result: 'accepted' } })
  f.completeTurn(batch.turn)
  await f.settleNudge(400)
  assert.deepEqual(f.executionStore.list(), [], 'owner confirmation alone must not create an executor in manual authorization mode')
  assert.deepEqual(f.startedTickets(), [])

  const command = await f.runCommand('confirm ' + keyOf('alpha', 90))
  assert.equal(command.kind, 'success', JSON.stringify(command))
  await f.waitStarted(['service-alpha#90'])
  const record = f.executionStore.getByIssue(fullRepo('alpha'), 90)
  assert.equal(f.executionStore.list().length, 1)
  assert.equal(f.controller.calls.created.filter(call => call.id === record.sessionId).length, 1, 'one executor session')
  assert.equal(f.controller.calls.prompted.filter(call => call.sessionId === record.sessionId).length, 1, 'one first action')
  f.verifyNativeStart(fullRepo('alpha'), 90)
  assert.ok(['accepted', 'observed'].includes(record.deliveries[0].status))

  // Repeating the authorization command and a fresh completed source turn are
  // both real re-entry triggers; neither may add an executor or a second seat.
  await f.runCommand('confirm ' + keyOf('alpha', 90))
  f.emit(MAIN, 'turn/start', { turn: 120 })
  f.emit(MAIN, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续推进' }] })
  f.emit(MAIN, 'turn/end', { turn: 120, reason: { kind: 'completed' } })
  await f.settleNudge(500)
  const again = f.executionStore.getByIssue(fullRepo('alpha'), 90)
  assert.equal(again.id, record.id)
  assert.equal(again.sessionId, record.sessionId)
  assert.equal(again.seats.length, 1)
  assert.equal(f.executionStore.list().length, 1)
  assert.equal(f.controller.calls.created.filter(call => call.id === record.sessionId).length, 1)
  assert.equal(f.controller.calls.prompted.filter(call => call.sessionId === record.sessionId).length, 1)
})

test('#163 named confirmation exception: only the explicitly skipped ticket auto-starts; the un-named ticket still waits for its owner receipt', async t => {
  const f = await setup(t, { mode: 'full' })
  const refs = ['acme-org/service-alpha#91', 'acme-org/service-beta#92']
  const text = '制定迭代计划：' + refs.join(' ') + '，并开工，协商，跳过 ' + refs[0] + ' 的负责人确认'
  const batch = await f.runCoordinate(refs, text)
  assert.deepEqual(f.executionStore.list(), [], 'planning and the exception itself never create an executor')
  assert.deepEqual(f.intakeStore.getActiveConfirmationSkip({ spaceId: f.spaceId, issueKey: keyOf('alpha', 91) }).status, 'active')

  f.completeTurn(batch.turn)
  await f.waitStarted(['service-alpha#91'])
  assert.equal(f.executionStore.list().length, 1, 'only the named exception creates an executor order')
  assert.equal(f.executionStore.getByIssue(fullRepo('beta'), 92) ?? null, null, 'the unnamed ticket never inherits the exception')
  const alpha = f.executionStore.getByIssue(fullRepo('alpha'), 91)
  const firstUser = f.verifyNativeStart(fullRepo('alpha'), 91)
  assert.equal(f.controller.calls.prompted.filter(call => call.sessionId === alpha.sessionId).length, 1)
  assert.equal(f.intakeStore.getActiveConfirmationSkip({ spaceId: f.spaceId, issueKey: keyOf('alpha', 91) }) ?? null, null, 'exception consumed once against the real delivery')
  assert.equal(firstUser.sessionId, alpha.sessionId)

  // A late formal receipt for the other ticket is the only new evidence and
  // must auto-start its single executor without any manual capacity tick.
  await f.speak(batch.result, 'beta', 'beta 正式接单。', { 92: { result: 'accepted' } })
  await f.waitStarted(['service-alpha#91', 'service-beta#92'])
  const beta = f.executionStore.getByIssue(fullRepo('beta'), 92)
  f.verifyNativeStart(fullRepo('beta'), 92)
  assert.equal(f.controller.calls.prompted.filter(call => call.sessionId === beta.sessionId).length, 1)
  assert.equal(f.executionStore.list().length, 2)

  f.emit(MAIN, 'turn/start', { turn: 121 })
  f.emit(MAIN, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '再次推进' }] })
  f.emit(MAIN, 'turn/end', { turn: 121, reason: { kind: 'completed' } })
  await f.settleNudge(400)
  assert.equal(f.controller.calls.prompted.filter(call => call.sessionId === alpha.sessionId).length, 1)
  assert.equal(f.controller.calls.prompted.filter(call => call.sessionId === beta.sessionId).length, 1)
  assert.equal(f.executionStore.list().length, 2)
})

test('#163 dependency gate: an authorized confirmed dependent creates no executor while its prerequisite is deferred; a real supplemental acceptance auto-starts each single executor', async t => {
  const f = await setup(t, { mode: 'full', issues: ref => ref.number === 81 ? { blockedBy: [{ key: keyOf('alpha', 80), number: 80, title: '前置交付' }] } : {} })
  const upstreamKey = keyOf('alpha', 80)
  const batch = await f.runCoordinate(['acme-org/service-alpha#80', 'acme-org/service-alpha#81'], '制定迭代计划：acme-org/service-alpha#80 acme-org/service-alpha#81，并开工，协商')
  // The owner formally accepts the dependent #81 but defers its real
  // prerequisite #80. Authorization and confirmation for #81 are both present,
  // yet the dependency gate still blocks creation of any executor.
  await f.speak(batch.result, 'alpha', '先接 81，前置 80 暂缓。', { 80: { result: 'deferred' }, 81: { result: 'accepted' } })
  f.completeTurn(batch.turn)
  await f.settleNudge(500)
  assert.deepEqual(f.executionStore.list(), [], 'confirmed dependent creates no executor order while prerequisite is deferred')
  assert.deepEqual(f.startedTickets(), [])

  // A supplemental formal receipt accepts only the prerequisite. The reply
  // route itself must trigger re-evaluation and dispatch both eligible orders
  // exactly once, with no manual capacity tick.
  await f.speak(batch.result, 'alpha', '补充接单前置 80。', { 80: { result: 'accepted' } }, [upstreamKey])
  await f.waitStarted(['service-alpha#80', 'service-alpha#81'])
  for (const number of [80, 81]) {
    const record = f.executionStore.getByIssue(fullRepo('alpha'), number)
    assert.ok(record?.sessionId, 'executor created for #' + number + ' after dependency satisfied')
    assert.equal(record.seats.length, 1)
    assert.equal(f.controller.calls.prompted.filter(call => call.sessionId === record.sessionId).length, 1, 'one first action for #' + number)
    const firstUser = f.verifyNativeStart(fullRepo('alpha'), number)
    assert.equal(firstUser.sessionId, record.sessionId)
  }
  assert.equal(f.executionStore.list().length, 2)
})
test('a turn ending during a slow seat scan gets one fresh quiescence check after the retry window', async t => {
  const f = await setup(t, { capacity: 1 })
  const refs = ['acme-org/service-alpha#95']
  const batch = await f.runCoordinate(refs, '制定迭代计划：' + refs.join(' ') + '，并开工，协商')
  f.controller.behavior.holdFor = request => f.executionStore.list().some(record => record.sessionId === request.sessionId)
  await f.speak(batch.result, 'alpha', '正式接单。', { 95: { result: 'accepted' } })
  f.completeTurn(batch.turn)
  await f.waitStarted(['service-alpha#95'])
  const read = () => f.executionStore.getByIssue(fullRepo('alpha'), 95)
  const { sessionId } = read()
  const state = f.controller.state.bind(f.controller)
  let blocked = false
  f.controller.state = async request => {
    const snapshot = await state(request)
    if (!blocked && request.sessionId === sessionId && snapshot.running) {
      blocked = true
      assert.ok(f.controller.finishTurn(sessionId))
      await sleep(650) // the stale read outlives both the event and its 400ms retry
    }
    return snapshot
  }
  f.emit(sessionId, 'step/end', { turn: 1, step: 1 })
  for (let i = 0; i < 40 && read().seats.at(-1).status === 'held'; i++) await sleep(100)
  assert.equal(blocked, true)
  assert.equal(read().seats.at(-1).status, 'released')
  assert.equal(read().seats.at(-1).releaseCount, 1)
  assert.equal(f.controller.calls.prompted.filter(p => p.sessionId === sessionId).length, 1)
})

test('declared exclusive resource serializes only its holders and releases on native settlement', async t => {
  const f = await setup(t, { capacity: 2, issues: {
    95: { bodyExcerpt: '互斥资源：text-maintainer' },
    96: { labels: ['resource:text-maintainer'] },
    97: { bodyExcerpt: '```\n互斥资源：text-maintainer\n```' },
  } })
  const refs = [95, 96, 97].map(n => 'acme-org/service-alpha#' + n)
  const batch = await f.runCoordinate(refs, '制定迭代计划：' + refs.join(' ') + '，并开工，协商')
  f.controller.behavior.holdFor = request => f.executionStore.list().some(record => record.sessionId === request.sessionId)
  const record = number => f.executionStore.getByIssue(fullRepo('alpha'), number)
  await f.speak(batch.result, 'alpha', '三单正式接单。', { 95: { result: 'accepted' }, 96: { result: 'accepted' }, 97: { result: 'accepted' } })
  f.completeTurn(batch.turn)
  await f.waitStarted(['service-alpha#95', 'service-alpha#97'], 5000)
  assert.equal(record(96) ?? null, null)
  assert.equal(record(95).seats.at(-1).resources.length, 1)
  assert.deepEqual(record(97).seats.at(-1).resources, [])
  assert.ok(f.controller.finishTurn(record(95).sessionId))
  await f.waitStarted(['service-alpha#95', 'service-alpha#96', 'service-alpha#97'])
  assert.equal(record(95).seats.at(-1).status, 'released')
  assert.deepEqual(record(96).seats.at(-1).resources, record(95).seats.at(-1).resources)
  assert.equal(record(97).seats.at(-1).status, 'held')
})

test('#163 capacity, idle sessions and re-entry: one held seat caps a capacity-1 pool, idle sessions consume nothing, and recovery re-entry keeps the same incumbent', async t => {
  const f = await setup(t, { mode: 'full', capacity: 1 })
  const space = f.store.getSpace(f.spaceId)
  const alphaRepo = space.businessRepos.find(repo => repo.repoName === 'service-alpha')
  assert.ok(alphaRepo?.workspacePath)
  // An unrelated idle native session in the same repository workspace is not a
  // Hive execution order and must never occupy a development seat.
  const idle = await f.controller.create({ workspaceId: 'ws-alpha', cwd: alphaRepo.workspacePath })
  assert.equal(f.executionStore.getByIssue(fullRepo('alpha'), 95) ?? null, null)

  const refs = ['acme-org/service-alpha#95', 'acme-org/service-alpha#96']
  const batch = await f.runCoordinate(refs, '制定迭代计划：' + refs.join(' ') + '，并开工，协商')
  // Keep both execution turns open; this makes occupancy observable rather than
  // letting fast fake turns release before assertions.
  f.controller.behavior.holdFor = request => f.executionStore.list().some(record => record.sessionId === request.sessionId)
  await f.speak(batch.result, 'alpha', '两单正式接单。', { 95: { result: 'accepted' }, 96: { result: 'accepted' } })
  f.completeTurn(batch.turn)
  await f.waitStarted(['service-alpha#95'])
  const first = f.executionStore.getByIssue(fullRepo('alpha'), 95)
  assert.ok(first?.sessionId)
  assert.equal(first.seats.at(-1).status, 'held')
  assert.equal(f.executionStore.getByIssue(fullRepo('alpha'), 96) ?? null, null, 'capacity-1 second ticket creates no executor while the only seat is held')
  assert.equal(f.executionStore.list().length, 1)
  assert.notEqual(first.sessionId, idle.sessionId, 'idle native session is never adopted as the executor')
  assert.equal(f.controller.calls.prompted.filter(call => call.sessionId === idle.sessionId).length, 0, 'idle session receives no dispatch')

  // Re-entry through the real one-shot startup recovery path: the incumbent is
  // still running and validly holds the only seat, so nothing is re-requested,
  // recreated or re-prompted.
  await f.capacityService.recoverOnStartup()
  const recovered = f.executionStore.getByIssue(fullRepo('alpha'), 95)
  assert.equal(recovered.id, first.id)
  assert.equal(recovered.sessionId, first.sessionId)
  assert.equal(recovered.seats.length, 1, 'already-held seat is not re-applied on recovery re-entry')
  assert.equal(f.executionStore.list().length, 1)
  assert.equal(f.controller.calls.prompted.filter(call => call.sessionId === first.sessionId).length, 1)
  assert.equal(f.executionStore.getByIssue(fullRepo('alpha'), 96) ?? null, null)

  // Completing the first native turn releases the seat through the real settle
  // listener and auto-backfills exactly the waiting second ticket.
  const ended = f.controller.finishTurn(first.sessionId)
  assert.ok(ended)
  await f.waitStarted(['service-alpha#95', 'service-alpha#96'])
  const releasedFirst = f.executionStore.getByIssue(fullRepo('alpha'), 95)
  const second = f.executionStore.getByIssue(fullRepo('alpha'), 96)
  assert.equal(releasedFirst.seats.at(-1).status, 'released')
  assert.ok(second?.sessionId)
  assert.equal(second.seats.at(-1).status, 'held')
  assert.equal(f.executionStore.list().length, 2)
  assert.equal(f.controller.calls.prompted.filter(call => call.sessionId === first.sessionId).length, 1)
  assert.equal(f.controller.calls.prompted.filter(call => call.sessionId === second.sessionId).length, 1)
  assert.equal(f.capacityService.settings().occupied, 1)

  // Repeated source request while second is held creates neither a third order
  // nor a fresh seat for the incumbent.
  f.emit(MAIN, 'turn/start', { turn: 122 })
  f.emit(MAIN, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续推进' }] })
  f.emit(MAIN, 'turn/end', { turn: 122, reason: { kind: 'completed' } })
  await f.settleNudge(500)
  const secondAgain = f.executionStore.getByIssue(fullRepo('alpha'), 96)
  assert.equal(secondAgain.id, second.id)
  assert.equal(secondAgain.sessionId, second.sessionId)
  assert.equal(secondAgain.seats.length, 1)
  assert.equal(f.executionStore.list().length, 2)
  assert.equal(f.controller.calls.prompted.filter(call => call.sessionId === second.sessionId).length, 1)
})

test('#163 production wiring: routed owner replies notify the same capacity service used by intake mutations', () => {
  const src = fs.readFileSync(new URL('../../plugin/dsh-ghost-hive/index.js', import.meta.url), 'utf8')
  const match = src.match(/const consult = createConsultService\(\{[\s\S]*?\n  \}\)/)
  assert.ok(match, 'index.js creates the consult service')
  assert.match(match[0], /onReplyRouted:\s*\(\)\s*=>\s*\{\s*capacity\.capacityService\?\.notifyIntakeMutation\?\.\(\)\s*\}/, 'late routed receipt nudges the one production capacity service')
})
