import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const ALPHA = 'github.com/acme-org/service-alpha'
export const BETA = 'github.com/acme-org/service-beta'
export const T0 = Date.parse('2026-12-22T00:00:00.000Z')

export function makeWorld() {
  const spaces = [
    { id: 'space-alpha', name: 'Alpha 空间', multiRepoMode: false, repo: { workspaceId: 'ws-alpha', workspacePath: '/repo/alpha', remote: { host: 'github.com', owner: 'acme-org', repo: 'service-alpha' } } },
    { id: 'space-beta', name: 'Beta 空间', multiRepoMode: false, repo: { workspaceId: 'ws-beta', workspacePath: '/repo/beta', remote: { host: 'github.com', owner: 'acme-org', repo: 'service-beta' } } },
  ]
  const registry = {
    get: id => ({ 'ws-alpha': { id: 'ws-alpha', path: '/repo/alpha', sessionIds: ['session-main-alpha'] }, 'ws-beta': { id: 'ws-beta', path: '/repo/beta', sessionIds: ['session-main-beta'] } }[id]),
    list: () => [
      { id: 'ws-alpha', path: '/repo/alpha', sessionIds: ['session-main-alpha'] },
      { id: 'ws-beta', path: '/repo/beta', sessionIds: ['session-main-beta'] },
    ],
  }
  const intakes = [{
    id: 'intake-a-1', spaceId: 'space-alpha', spaceName: 'Alpha 空间', mainSessionId: 'session-main-alpha',
    repoKey: ALPHA, number: 1, title: '已有主单', url: 'https://github.com/acme-org/service-alpha/issues/1',
    takeover: { state: 'taken-over' }, startIntent: { requested: false }, createdAt: new Date(T0).toISOString(),
  }, {
    id: 'intake-b-2', spaceId: 'space-beta', spaceName: 'Beta 空间', mainSessionId: 'session-main-beta',
    repoKey: BETA, number: 2, title: 'Beta 主单', url: 'https://github.com/acme-org/service-beta/issues/2',
    takeover: { state: 'taken-over' }, startIntent: { requested: false }, createdAt: new Date(T0).toISOString(),
  }]
  const store = { listSpaces: () => spaces, getSpace: id => spaces.find(space => space.id === id) ?? null }
  return { spaces, registry, intakes, store }
}

export function makeNative(record) {
  const agents = new Map()
  const sessions = new Map()
  function register(sessionId, agent) {
    agents.set(sessionId, agent)
    sessions.set(sessionId, [])
  }
  function agentFor(sessionId, { status = 'idle' } = {}) {
    const agent = {
      session: { id: sessionId },
      status,
      inject(message) {
        const entry = { sessionId, message }
        record.injected.push(entry)
        sessions.get(sessionId).push({ type: 'event', event: { type: 'agent/inbox/spliced', data: { inserted: [message] } } })
      },
    }
    register(sessionId, agent)
    return agent
  }
  const sessionController = {
    async resolveAgent(sessionId) { return agents.get(sessionId) ?? null },
    async events({ address }) { return { records: sessions.get(address.sessionId) ?? [] } },
    async prompt() { record.prompts += 1; throw new Error('discovery must never prompt a session') },
  }
  return { agents, sessionController, agentFor, nativeServices: () => ({ agents, sessionController }) }
}

export function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-discovery-')) }
export function cleanup(dir) { fs.rmSync(dir, { recursive: true, force: true }) }
