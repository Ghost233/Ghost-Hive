// Isolated native Host fixture for #104. Everything lives under a fresh temp
// directory (real Git repo, real stores, fake native session/LLM boundaries).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openStartAuthorizationStore } from '../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { createStartAuthorization } from '../../plugin/dsh-ghost-hive/lib/start/authorization.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { createStartAuthorizationCommandHandler } from '../../plugin/dsh-ghost-hive/lib/start/command.js'

export const REPO = 'github.com/acme/repo'
const REPO_PATH = 'acme/repo'

function git(cwd, args) { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() }

export function createSessionController() {
  const sessions = new Map()
  const calls = { created: [], prompted: [], models: [], events: 0, lists: 0, states: 0, cancelled: [], queueUpdates: [] }
  const behavior = { queuePrompts: false, holdCompletion: false, failQueueRemoval: false, noopQueueRemoval: false }
  let counter = 0
  function push(session, type, data = {}) {
    const seq = session.events.length === 0 ? 1 : session.events.at(-1).seq + 1
    const event = { seq, type, time: Date.now(), data }
    session.events.push(event)
    session.state.cursor = seq
    return event
  }
  function startTurn(session, requestId) {
    const turn = session.events.filter(event => event.type === 'turn/start').length + 1
    push(session, 'turn/start', { turn })
    push(session, 'agent/inbox/spliced', { target: 'next-turn', inserted: [{ source: { kind: 'user', rpcId: requestId }, role: 'user', content: [] }] })
    push(session, 'user/message', { source: { kind: 'user', rpcId: requestId }, content: [] })
    return turn
  }
  const notFound = () => Object.assign(new Error('Session not found'), { name: 'ApiSessionNotFound' })
  function finishTurn(sessionId) {
    const session = sessions.get(sessionId)
    if (!session) throw notFound()
    const openStart = [...session.events].reverse().find(event => event.type === 'turn/start')
    if (!openStart || session.events.slice(session.events.indexOf(openStart)).some(event => event.type === 'turn/end')) return null
    const turn = openStart.data?.turn ?? null
    push(session, 'assistant/message', { turn, message: { content: [{ type: 'text', text: 'held turn completed' }] } })
    const ended = push(session, 'turn/end', { turn, reason: { kind: 'completed' } })
    session.state = { cursor: ended.seq, active: true, running: false, queue: [...session.state.queue], pendingInput: [...session.state.pendingInput] }
    return ended
  }
  const controller = {
    calls, sessions, behavior, finishTurn,
    seedUserTurn(sessionId, text) {
      const session = { id: sessionId, cwd: null, events: [], prompted: new Set(), state: { cursor: 0, active: false, running: false, queue: [], pendingInput: [] } }
      sessions.set(sessionId, session)
      push(session, 'turn/start', { turn: 1 })
      push(session, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
      push(session, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
      session.state = { cursor: session.events.at(-1).seq, active: true, running: false, queue: [], pendingInput: [] }
    },
    async create({ cwd, workspaceId }) {
      const id = `session-${++counter}`
      sessions.set(id, { id, cwd, events: [], prompted: new Set(), state: { cursor: 0, active: false, running: false, queue: [], pendingInput: [] } })
      calls.created.push({ id, cwd, workspaceId })
      return { sessionId: id }
    },
    async prompt(request) {
      calls.prompted.push(request)
      const session = sessions.get(request.sessionId)
      if (!session) throw notFound()
      if (session.prompted.has(request.requestId)) return { accepted: true }
      session.prompted.add(request.requestId)
      if (behavior.queuePrompts) {
        session.state = { ...session.state, active: true, queue: [...session.state.queue, { id: 'queue-' + request.requestId, rpcId: request.requestId }] }
        return { accepted: true }
      }
      const turn = startTurn(session, request.requestId)
      if (behavior.holdCompletion) {
        session.state = { ...session.state, active: true, running: true, queue: [...session.state.queue], pendingInput: [...session.state.pendingInput] }
        return { accepted: true }
      }
      push(session, 'assistant/message', { turn, message: { content: [{ type: 'text', text: 'ok' }] } })
      push(session, 'turn/end', { turn, reason: { kind: 'completed' } })
      session.state = { cursor: session.events.at(-1).seq, active: true, running: false, queue: [], pendingInput: [] }
      return { accepted: true }
    },
    async events({ address, beforeSeq }) {
      calls.events += 1
      const session = sessions.get(address.sessionId)
      if (!session) throw notFound()
      const events = session.events.filter(event => beforeSeq === undefined || event.seq < beforeSeq)
      return { records: events.map(event => ({ type: 'event', event })), hasMore: false, cursor: session.events.at(-1)?.seq ?? 0 }
    },
    async list() {
      calls.lists += 1
      return { items: [...sessions.values()].map(session => ({ sessionId: session.id, cwd: session.header?.cwd ?? session.cwd, running: session.state.running, agentAvailable: true, blank: session.events.length === 0 })) }
    },
    async state({ sessionId }) {
      calls.states += 1
      const session = sessions.get(sessionId)
      if (!session) throw notFound()
      return { ...session.state, queue: [...session.state.queue], pendingInput: [...session.state.pendingInput] }
    },
    async updateQueue({ sessionId, itemId, action }) {
      calls.queueUpdates.push({ sessionId, itemId, action: { ...(action ?? {}) } })
      const session = sessions.get(sessionId)
      if (!session) throw notFound()
      if (action?.kind !== 'remove') return { accepted: false, reason: 'unsupported' }
      if (behavior.failQueueRemoval) return { accepted: false, reason: 'queue-remove-rejected' }
      const index = session.state.queue.findIndex(item => item.id === itemId || item.rpcId === itemId)
      if (index < 0) return { accepted: false, reason: 'not-found' }
      if (behavior.noopQueueRemoval) return { accepted: true }
      session.state = { ...session.state, queue: session.state.queue.filter((_, at) => at !== index) }
      return { accepted: true }
    },
    async cancel({ sessionId }) {
      calls.cancelled.push(sessionId)
      return { ok: true }
    },
    async resolveAgent(sessionId) {
      if (!sessions.has(sessionId)) throw notFound()
      return { agent: { id: sessionId, model: { select(selection) { calls.models.push({ sessionId, selection: { ...selection } }) } } } }
    },
  }
  return controller
}

export function createWorkspaceRegistry() {
  const items = []
  return {
    items,
    list() { return [...items] },
    get(id) { return items.find(item => item.id === id) },
    async create(workspacePath, title) {
      const existing = items.find(item => item.path === workspacePath)
      if (existing) return existing
      const workspace = { id: `workspace-${items.length + 1}`, path: workspacePath, title: title ?? null, sessionIds: [], async attachSession(sessionId) { if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId) } }
      items.push(workspace)
      return workspace
    },
  }
}

/**
 * @param {{mode?:string, model?:Function|null, now?:Function}} options
 */
export function createStartHost(t, { mode = 'manual', model = null, reviewStore = null, now = () => Date.now(), decorateAuthorization = authorization => authorization, native = null, repoWorkspace = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-start-host-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repoPath = path.join(root, 'repo')
  fs.mkdirSync(repoPath, { recursive: true })
  git(repoPath, ['init', '-b', 'dev'])
  git(repoPath, ['config', 'user.email', 'fixture@example.invalid'])
  git(repoPath, ['config', 'user.name', 'Fixture'])
  fs.writeFileSync(path.join(repoPath, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(repoPath, 'README.md'), 'isolated start fixture\n')
  git(repoPath, ['add', '.'])
  git(repoPath, ['commit', '-m', 'initial'])
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const space = {
    id: 'space-1', name: '隔离开工空间', multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1', workspaceTitle: 'fixture', workspacePath: repoPath,
      remote: { name: 'origin', url: 'https://github.com/acme/repo.git', host: 'github.com', owner: 'acme', repo: 'repo' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'fixture owner', sessionId: null },
    },
  }
  const controller = createSessionController()
  if (native) Object.assign(controller.behavior, native)
  const registry = createWorkspaceRegistry()
  const agents = { get(id) { return { id, session: controller.sessions.get(id), status: 'idle', whenIdle: async () => {} } } }
  const workingDirectory = repoWorkspace ? {
    get: session => session.cwd,
    async set(agent, cwd) { agent.session.cwd = cwd },
  } : null
  if (repoWorkspace) {
    const workspace = { id: space.repo.workspaceId, defaultEnvironmentId: 'env', sessionIds: ['owner'], async attachSession(id) { this.sessionIds.push(id) } }
    registry.items.push(workspace)
    registry.environments = { mainDirectory: () => repoPath, get: () => ({ resources: [{ kind: 'dir', path: repoPath }] }) }
    const create = controller.create.bind(controller)
    controller.create = async request => {
      const opened = await create({ ...request, cwd: repoPath })
      controller.sessions.get(opened.sessionId).header = { cwd: repoPath }
      await workspace.attachSession(opened.sessionId)
      return opened
    }
  }
  const subagents = { waitForTreeWork: async () => false }
  const intakeStore = { listTakeovers: () => records }
  const records = []
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const policyStore = openStartAuthorizationStore({ filePath: path.join(stateDir, 'start-authorization.json') })
  let modelCalls = 0
  const authorization = createStartAuthorization({
    store: policyStore,
    executionStore,
    readEvents: async sessionId => controller.sessions.get(sessionId)?.events ?? [],
    authorizeModel: model === null ? null : async input => { modelCalls += 1; return model(input) },
    now,
  })
  if (mode !== 'manual') policyStore.setMode({ scope: 'global' }, mode)
  const listeners = new Map()
  const ctx = {
    get: name => ({ workingDirectory, workspaceRegistry: registry, sessionController: controller, agents, subagents, jobs: null })[name] ?? undefined,
    on: (name, handler) => { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(handler) },
    effect: () => {},
  }
  const emit = (name, ...args) => { for (const handler of listeners.get(name) ?? []) handler(...args) }
  const { capacityService, capacityBackfill } = createCapacityService(ctx, {
    store: { getSpace: () => space }, reviewStore,
    intakeStore, executionStore, worktreeStore, nativeServices: () => ({ sessionController: controller, agents, subagents, jobs: null }),
  }, {
    capacity: 5, capacityResolveSpace: record => space.multiRepoMode ? { ...space, repo: space.businessRepos.find(r => r.workspaceId === record.standalone.workspaceId) } : space, capacitySettingsPath: path.join(stateDir, 'capacity.json'), startAuthorization: decorateAuthorization(authorization),
  })
  const commandHandler = createStartAuthorizationCommandHandler({
    store: policyStore, authorization, intakeStore,
    onChanged: () => { capacityService.notifyStartAuthorizationChanged() },
  })
  function addIssue(number, { text = null, closed = true, source = 'user', requested = true, bindSource = true, endKind = 'completed' } = {}) {
    const key = `${REPO}#${number}`
    const at = new Date(now()).toISOString()
    const sessionId = `session-user-${number}`
    const record = {
      id: `intake-${number}`, spaceId: space.id, spaceName: space.name, mainSessionId: sessionId,
      repoKey: REPO, host: 'github.com', owner: 'acme', repo: 'repo', number, url: `https://${REPO}/issues/${number}`,
      title: `隔离开工工单 ${number}`, issueState: 'OPEN',
      takeover: { state: 'taken-over', takenOverAt: at, sessionId, model: null },
      startIntent: requested ? { requested: true, requestedAt: at, sessionId, model: null, ...(bindSource ? { source: { userSeq: 2, turnSeq: 1, turn: 1 } } : {}) } : { requested: false, requestedAt: null, sessionId: null, model: null }, queue: { ready: true }, activity: [], createdAt: at, updatedAt: at,
    }
    records.push(record)
    if (text !== null) {
      const rows = [
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: source === 'assistant' ? 'assistant/message' : 'user/message', data: source === 'assistant' ? { turn: 1, message: { content: [{ type: 'text', text }] } } : { role: 'user', source: { kind: source }, content: [{ type: 'text', text }] } },
        ...(closed ? [{ seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: endKind } } }] : []),
      ]
      controller.sessions.set(sessionId, { id: sessionId, cwd: null, events: rows, prompted: new Set(), state: { cursor: rows.at(-1).seq, active: true, running: false, queue: [], pendingInput: [] } })
    }
    return { record, key }
  }
  function setSource(text, opts = {}) { controller.seedUserTurn('session-user', text); if (opts.closed === false) { const s = controller.sessions.get('session-user'); s.events = s.events.filter(e => e.type !== 'turn/end'); s.state.cursor = s.events.at(-1).seq } }
  return { root, repoPath, stateDir, space, controller, workingDirectory, registry, policyStore, authorization, capacityService, capacityBackfill, intakeStore, records, executionStore, addIssue, setSource, emit, modelCalls: () => modelCalls, runCommand: rawInput => commandHandler({ rawInput }) }
}
