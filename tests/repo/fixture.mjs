import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { createConsultService } from '../../plugin/dsh-ghost-hive/lib/consult.js'
import { createRepoDescriptionService } from '../../plugin/dsh-ghost-hive/lib/repo/index.js'
import { authorizeReportCaller } from '../../plugin/dsh-ghost-hive/lib/report.js'
import { REPO_NOTE_MARKER } from '../../plugin/dsh-ghost-hive/lib/owner/repo-note.js'

export function sampleNote(overrides = {}) {
  return {
    summary: '统一支付网关与对账服务，支撑多业务线收款、退款和日终资金核对。',
    responsibilities: '负责支付下单、渠道适配、退款、对账与结算单生成。',
    boundaries: '不管理用户账户余额，不承载前端页面与风控决策。',
    contracts: '对外提供 REST 支付与退款接口；渠道回调需验签并幂等。',
    keyBusiness: '收款、退款、分账与日终对账是核心业务链路。',
    resources: ['README.md：架构与启动说明', 'docs/openapi.yaml：公共接口契约'],
    ...overrides,
  }
}

function repoFacts(root, workspaceId, repoName) {
  return {
    gitRoot: path.join(root, workspaceId),
    repoName,
    remote: { name: 'origin', url: `https://github.com/acme-org/${repoName}.git`, host: 'github.com', owner: 'acme-org', repo: repoName },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
  }
}

function workspace(root, id, members) {
  return { id, title: `${id} 工作区`, path: path.join(root, id), sessionIds: members }
}

export function readerAgent(sessionId, cwd) {
  return { id: sessionId, session: { id: sessionId, header: { cwd, parentSession: null, origin: 'user', delegationDepth: 0 } } }
}

export function createHarness({ mode = 'single', readVersion = undefined, now = undefined } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-repo-desc-'))
  const stateDir = path.join(root, 'state')
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  const workspaces = new Map()
  let seq = 0
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId)?.push(event)
    for (const listener of [...(ctx._listeners ?? [])]) listener({ id: sessionId }, event)
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    workspaceRegistry: {
      get(id) { const ws = workspaces.get(id); return ws ? { ...ws, sessionIds: [...ws.sessionIds] } : undefined },
      list() { return [...workspaces.values()].map(ws => ({ ...ws, sessionIds: [...ws.sessionIds] })) },
    },
    sessionController: {
      async create({ workspaceId }) {
        calls.push({ type: 'create', workspaceId })
        const target = workspaces.get(workspaceId)
        if (!target) throw new Error(`unknown workspace ${workspaceId}`)
        const sessionId = `session-owner-${String(events.size + 1).padStart(3, '0')}`
        events.set(sessionId, [])
        target.sessionIds.add(sessionId)
        liveSessions.set(sessionId, {
          id: sessionId,
          append(type, data) { emit(sessionId, type, data) },
          snapshotEvents() { return events.get(sessionId) ?? [] },
        })
        agents.set(sessionId, {
          id: sessionId,
          status: 'idle',
          injected: [],
          inject(message) { this.injected.push(message); calls.push({ type: 'inject', sessionId, message }) },
        })
        return { sessionId }
      },
      async rename({ sessionId, title }) { calls.push({ type: 'rename', sessionId, title }); return { title, seq: 1 } },
      async prompt(request) {
        calls.push({ type: 'prompt', request })
        return { accepted: true }
      },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
    },
    agents: { get(sessionId) { return agents.get(sessionId) } },
    sessions: {
      get(sessionId) { return liveSessions.get(sessionId) },
      values() { return [...liveSessions.values()] },
    },
    permissionPresets: {
      set(session, preset) {
        calls.push({ type: 'preset', sessionId: session.id, preset })
        session.append('permission/preset', { preset })
        session.append('sandbox/mode', { mode: preset === 'read-only' ? 'read-only' : 'workspace-write' })
      },
    },
    on(name, fn) {
      if (name !== 'session/event') return () => {}
      ctx._listeners ??= []
      ctx._listeners.push(fn)
      return () => { const index = ctx._listeners.indexOf(fn); if (index >= 0) ctx._listeners.splice(index, 1) }
    },
    _disposers: [],
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') ctx._disposers.push(dispose) },
  }

  let spaceId
  if (mode === 'single') {
    workspaces.set('ws-main', workspace(root, 'ws-main', new Set(['session-asker'])))
    const space = store.createSpace({ name: 'Alpha' })
    store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-main', title: 'main', path: path.join(root, 'ws-main') }, repoFacts: repoFacts(root, 'ws-main', 'service-main') })
    spaceId = space.id
  } else {
    workspaces.set('ws-coord', workspace(root, 'ws-coord', new Set(['session-manager'])))
    workspaces.set('ws-pay', workspace(root, 'ws-pay', new Set(['session-pay-dev'])))
    workspaces.set('ws-web', workspace(root, 'ws-web', new Set(['session-web-dev', 'session-bystander'])))
    const space = store.createSpace({ name: 'Hub', multiRepoMode: true })
    store.enableMultiRepo({ spaceId: space.id, workspace: { id: 'ws-coord', title: 'coord', path: path.join(root, 'ws-coord') }, repoFacts: repoFacts(root, 'ws-coord', 'coordination-hub') })
    store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-pay', title: 'pay', path: path.join(root, 'ws-pay') }, repoFacts: repoFacts(root, 'ws-pay', 'payments') })
    store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-web', title: 'web', path: path.join(root, 'ws-web') }, repoFacts: repoFacts(root, 'ws-web', 'web-console') })
    spaceId = space.id
  }

  const authorizeRead = ({ space, agent }) => authorizeReportCaller({
    spaceId: space.id, agent, spaces: [space], workspaceRegistry: ctx.workspaceRegistry, intakes: [], executions: [],
  })
  const consult = createConsultService({ ctx, store, stateDir, memoryServiceProvider: () => null })
  const baseService = createRepoDescriptionService({
    ctx, store, stateDir, consult, authorizeRead,
    assertCoordinator: (id, sessionId) => id === spaceId && sessionId === 'session-manager',
    canAct: () => store.getSpace(spaceId) !== null,
    ...(readVersion ? { readVersion } : {}),
    ...(now ? { now } : {}),
  })
  const reader = mode === 'single'
    ? readerAgent('session-asker', path.join(root, 'ws-main'))
    : readerAgent('session-manager', path.join(root, 'ws-coord'))
  const service = {
    ...baseService,
    listProjectMap: args => baseService.listProjectMap({ ...args, agent: args?.agent ?? reader }),
    readRepositoryDescription: args => baseService.readRepositoryDescription({ ...args, agent: args?.agent ?? reader }),
  }

  function replyNote(ownerSessionId, payload) {
    const raw = typeof payload === 'string' ? REPO_NOTE_MARKER + ' ' + payload : REPO_NOTE_MARKER + ' ' + JSON.stringify(payload)
    emit(ownerSessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: raw }] } })
  }

  return {
    root, stateDir, store, ctx, consult, service, calls, events, agents, workspaces, authorizeRead, readerAgent: reader,
    spaces: { spaceId, managerAgent: readerAgent('session-manager', path.join(root, 'ws-coord')), askerAgent: readerAgent('session-asker', path.join(root, 'ws-main')) },
    replyNote,
    emit,
    async flush() { await new Promise(resolve => setTimeout(resolve, 15)) },
  }
}
