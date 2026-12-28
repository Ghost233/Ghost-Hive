import { waitForReconciliation } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { ConsultError } from '../../plugin/dsh-ghost-hive/lib/consult.js'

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

async function bootRegisteredFixture({ intakeManagers = [], registeredManagerSession = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-registered-manager-'))
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = store.createSpace({ name: '注册主管空间', multiRepoMode: true })
  const dirs = { coord: path.join(root, 'coord'), api: path.join(root, 'api') }
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true })
  const facts = (dir, repoName) => ({ gitRoot: dir, repoName, remote: { name: 'origin', url: `https://github.com/acme-org/${repoName}.git`, host: 'github.com', owner: 'acme-org', repo: repoName }, devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' }, account: { status: 'verified', login: 'alice', host: 'github.com' } })
  store.enableMultiRepo({ spaceId: space.id, workspace: { id: 'ws-coord', title: '协调仓', path: dirs.coord }, repoFacts: facts(dirs.coord, 'coord') })
  store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-api', title: 'API-Doc', path: dirs.api }, repoFacts: facts(dirs.api, 'API-Doc') })
  if (registeredManagerSession) store.setManagerSession({ spaceId: space.id, sessionId: registeredManagerSession })
  const members = new Map([['ws-coord', new Set([...intakeManagers, ...(registeredManagerSession ? [registeredManagerSession] : [])])], ['ws-api', new Set(['session-api-user'])]])
  const captured = [], calls = [], events = new Map(), agents = new Map(), liveSessions = new Map()
  let seq = 0
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId)?.push(event)
    for (const listener of ctx._listeners ?? []) listener({ id: sessionId }, event)
  }
  const noop = () => {}
  const stubs = {
    tools: { register: definition => captured.push(definition) },
    commands: { register: noop },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {
      get(id) { const set = members.get(id); return set ? { id, title: id, path: dirs[id === 'ws-coord' ? 'coord' : 'api'], sessionIds: [...set] } : undefined },
      list() { return [...members.keys()].map(id => stubs.workspaceRegistry.get(id)) },
    },
    sessionController: {
      async create({ workspaceId }) {
        calls.push({ type: 'create', workspaceId })
        const sessionId = `session-owner-${++seq}`
        members.get(workspaceId).add(sessionId)
        events.set(sessionId, [])
        liveSessions.set(sessionId, { id: sessionId, snapshotEvents() { return events.get(sessionId) ?? [] } })
        agents.set(sessionId, { id: sessionId, status: 'idle', injected: [], inject(message) { this.injected.push(message); calls.push({ type: 'inject', sessionId, message }) } })
        return { sessionId }
      },
      async rename({ sessionId, title }) { calls.push({ type: 'rename', sessionId, title }); return { title, seq: 1 } },
      async prompt(request) { calls.push({ type: 'prompt', request }); return { accepted: true } },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
    },
    agents: { get: sessionId => agents.get(sessionId) },
    sessions: { get: sessionId => liveSessions.get(sessionId) },
    permissionPresets: { set(session, preset) { calls.push({ type: 'preset', sessionId: session.id, preset }) } },
    llm: {}, jobs: {}, subagents: {}, userQuestions: {},
  }
  const ctx = { ...stubs, get: name => stubs[name], tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, on(name, fn) { if (name === 'session/event') { ctx._listeners ??= []; ctx._listeners.push(fn) } }, effect: noop, emit: noop, reflect: { provide: noop }, inject: (_deps, callback) => callback(ctx) }
  const seedIntake = openIntakeStore(path.join(stateDir, 'intakes.json'))
  for (const [index, mainSessionId] of intakeManagers.entries()) {
    const number = 167 + index
    seedIntake.takeOver({
      space: { id: space.id, name: space.name },
      ref: { host: 'github.com', owner: 'acme-org', repo: 'API-Doc', number, repoKey: 'github.com/acme-org/API-Doc', key: `github.com/acme-org/API-Doc#${number}`, url: `https://github.com/acme-org/API-Doc/issues/${number}` },
      issue: { url: `https://github.com/acme-org/API-Doc/issues/${number}`, title: `模拟工单 ${number}`, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-25T00:00:00.000Z' },
      sessionId: mainSessionId,
      queue: { ready: true, blockers: [], manualPriority: 0 },
    })
  }
  const { hiveRemote } = apply(ctx, { stateDir })
  await waitForReconciliation(captured.find(tool => tool.name === 'hive_lifecycle'))
  const status = await hiveRemote.schedulingStatus()
  assert.equal((await hiveRemote.changeScheduling('resume', status, true)).phase, 'active')
  const hosted = getHostEntry('dsh-ghost-hive')
  return { root, stateDir, store: hosted.store, spaceId: space.id, members, calls, tool: name => captured.find(item => item.name === name) }
}

test('registered hive_consult_owner accepts a unique intake-only manager claim and refuses a manager child session', async () => {
  const fx = await bootRegisteredFixture({ intakeManagers: ['session-legacy-manager'] })
  try {
    const tool = fx.tool('hive_consult_owner')
    assert.equal(fx.store.getSpace(fx.spaceId).managerSessionId, undefined)
    const sent = await tool.execute({ spaceId: fx.spaceId, repository: 'acme-org/API-Doc', consultId: 'registered-legacy-manager-1', question: '先接管工单后咨询本空间业务仓。' }, { agent: { id: 'session-legacy-manager' } })
    assert.equal(sent.delivered, true)
    assert.equal(fx.store.getSpace(fx.spaceId).businessRepos[0].owner.sessionId, sent.ownerSessionId)
    assert.equal(fx.calls.filter(call => call.type === 'preset' && call.preset === 'read-only').length, 1)

    fx.members.get('ws-coord').add('session-legacy-child')
    await assert.rejects(
      tool.execute({ spaceId: fx.spaceId, repository: 'acme-org/API-Doc', consultId: 'registered-child', question: '子代理能否借主管权限？' }, { agent: { id: 'session-legacy-child' } }),
      error => error.code === 'SOURCE_WORKSPACE_MISMATCH',
    )
    const callsBefore = fx.calls.length
    await assert.rejects(
      tool.execute({ spaceId: fx.spaceId, repository: 'acme-org/API-Doc', consultId: 'registered-child-2', question: '子代理能否借主管权限？' }, { agent: { id: 'session-legacy-child' } }),
      error => error instanceof ConsultError && error.code === 'SOURCE_WORKSPACE_MISMATCH',
    )
    assert.equal(fx.calls.length, callsBefore)
    assert.equal(fx.calls.filter(call => call.type === 'create').length, 1)
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})

test('registered hive_consult_owner rejects every cross-repository consultation when registered and intake manager claims conflict', async () => {
  const fx = await bootRegisteredFixture({ intakeManagers: ['session-legacy-manager'], registeredManagerSession: 'session-new-manager' })
  try {
    const tool = fx.tool('hive_consult_owner')
    const ledgerFile = path.join(fx.stateDir, 'consults.json')
    const before = fs.existsSync(ledgerFile) ? fs.readFileSync(ledgerFile) : null
    for (const fromSessionId of ['session-legacy-manager', 'session-new-manager']) {
      await assert.rejects(
        tool.execute({ spaceId: fx.spaceId, repository: 'acme-org/API-Doc', consultId: `conflict-${fromSessionId}`, question: '双主管声明下能否咨询？' }, { agent: { id: fromSessionId } }),
        error => error instanceof ConsultError && error.code === 'MANAGER_SESSION_CONFLICT' && /冲突/.test(error.message),
      )
    }
    assert.deepEqual(fx.calls, [])
    assert.deepEqual(fs.existsSync(ledgerFile) ? fs.readFileSync(ledgerFile) : null, before)
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})
