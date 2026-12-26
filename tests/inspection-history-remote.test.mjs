import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { openInspectionHistoryStore } from '../plugin/dsh-ghost-hive/lib/inspection-history.js'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({ resolve(specifier, context, nextResolve) { if (specifier.startsWith('@deepseek-ai/')) { try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) } } return nextResolve(specifier, context) } })
const { HiveRemoteService } = await import('../plugin/dsh-ghost-hive/lib/service.js')

function fixture(t, { eventsFor = () => [], knownSessions = ['supervisor-a', 'supervisor-b'], sessions = [{ id: 'space-a', name: '工作' }, { id: 'space-b', name: '个人' }], archived = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive120-remote-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const history = openInspectionHistoryStore(path.join(root, 'inspection-history.json'))
  history.append({ spaceId: 'space-a', issueKey: 'github.com/acme-org/alpha#22', role: 'executor', status: 'online', at: '2026-12-21T12:00:00.000Z', adviceFull: 'VERDICT=aligned\nEVIDENCE=read src/feature.js', native: { status: 'aligned', verdict: 'aligned', findings: [], evidence: { found: ['src/feature.js'], missing: [] }, sessionId: 'supervisor-a', compression: { compacted: true } }, selection: { provider: 'magpie-responses', model: 'codex/gpt-6-luna' } })
  history.append({ spaceId: 'space-b', issueKey: 'github.com/acme-org/beta#33', role: 'review', status: 'unavailable', at: '2026-12-21T12:01:00.000Z', reason: 'supervisor-turn-timeout', error: { code: 'timeout', message: 'supervisor turn timed out' }, native: { status: 'unavailable', reason: 'supervisor-turn-timeout', sessionId: 'supervisor-b' }, selection: { provider: 'magpie-responses', model: 'codex/gpt-6-luna' } })
  const calls = []
  const controller = { events: async request => { const sessionId = request.address.sessionId; calls.push({ sessionId, request }); const events = eventsFor(sessionId); if (events instanceof Error) throw events; return { records: events.map(event => ({ type: 'event', event })), hasMore: false } } }
  const store = { listSpaces: () => sessions }
  const supervision = { inspectionHistory: history, inspectionSessionIds: scope => knownSessions.filter(id => !scope || scope.includes(id.replace('supervisor-', 'space-'))) }
  const ctx = { get: name => name === 'sessionController' ? controller : null }
  const service = Object.assign(Object.create(HiveRemoteService.prototype), { store, supervision, ctx, registry: { list: () => [] } })
  return { root, history, service, calls, controller }
}

test('remote inspection history endpoint projects visible spaces, counts, filters and eviction totals without leaking archived spaces', t => {
  const f = fixture(t, { sessions: [{ id: 'space-a', name: '工作' }, { id: 'space-b', name: '个人' }] })
  const all = f.service.inspectionHistory({})
  assert.equal(all.available, true)
  assert.equal(all.capacity, 1000)
  assert.equal(all.total, 2)
  assert.deepEqual(all.spaces.map(space => [space.id, space.name, space.retained, space.evicted, space.capacity]), [['space-a', '工作', 1, 0, 1000], ['space-b', '个人', 1, 0, 1000]])
  assert.deepEqual(all.records.map(record => [record.id, record.spaceName, record.issueKey, record.status]), [['inspection-2', '个人', 'github.com/acme-org/beta#33', 'unavailable'], ['inspection-1', '工作', 'github.com/acme-org/alpha#22', 'online']])
  const filtered = f.service.inspectionHistory({ spaceId: 'space-a', status: 'online', query: 'aligned' })
  assert.equal(filtered.total, 1)
  assert.equal(filtered.records[0].issueKey, 'github.com/acme-org/alpha#22')
  assert.equal(f.service.inspectionHistory({ spaceId: 'space-b', status: 'online' }).total, 0)
  assert.equal(f.service.inspectionHistory({ limit: 1, offset: 0 }).records.length, 1)
  // Hidden/archived space is excluded from view and its records are not returned.
  f.service.store = { listSpaces: () => [{ id: 'space-a', name: '工作' }] }
  const visible = f.service.inspectionHistory({})
  assert.equal(visible.total, 1)
  assert.deepEqual(visible.records.map(record => record.spaceId), ['space-a'])
})

test('inspectionSession resolves a retained result to its recorded native supervision session and reads raw user/assistant history', async t => {
  const f = fixture(t, { eventsFor: sessionId => sessionId === 'supervisor-a' ? [
    { seq: 1, type: 'user/message', time: '2026-12-21T12:00:00.000Z', data: { message: { content: [{ type: 'text', text: 'inspect the target read-only' }] } } },
    { seq: 2, type: 'tool/call', data: { name: 'read' } },
    { seq: 3, type: 'assistant/message', time: '2026-12-21T12:00:03.000Z', data: { message: { content: 'VERDICT=aligned\nEVIDENCE=read src/feature.js' } } },
    { seq: 4, type: 'request/context', data: { secret: 'not-in-history' } },
  ] : [] })
  const result = await f.service.inspectionSession({ id: 'inspection-1' })
  assert.equal(result.ok, true)
  assert.equal(result.recordId, 'inspection-1')
  assert.equal(result.sessionId, 'supervisor-a')
  assert.equal(result.issueKey, 'github.com/acme-org/alpha#22')
  assert.deepEqual(result.raw.messages.map(message => [message.role, message.text]), [['user', 'inspect the target read-only'], ['assistant', 'VERDICT=aligned\nEVIDENCE=read src/feature.js']])
  assert.deepEqual(result.raw.toolCalls, [{ seq: 2, name: 'read' }])
  assert.equal(result.raw.eventCount, 4)
  assert.deepEqual(f.calls.map(call => call.sessionId), ['supervisor-a'])
  assert.equal(JSON.stringify(result).includes('not-in-history'), false, 'raw config/context events are never projected')
})

test('a supervisor session id cannot bypass space visibility before or during a native read', async t => {
  const f = fixture(t)
  const visible = [{ id: 'space-a' }]
  f.service.store.listSpaces = () => visible
  const hidden = error => error.code === 'hive/inspection-not-found'
  await assert.rejects(f.service.inspectionSession({ sessionId: 'supervisor-b' }), hidden)
  const empty = f.history.append({ spaceId: 'space-a', issueKey: 'github.com/acme-org/alpha#22', role: 'executor', status: 'unavailable' })
  await assert.rejects(f.service.inspectionSession({ id: empty.record.id, sessionId: 'supervisor-b' }), error => error.code === 'hive/session-mismatch')
  assert.equal(f.calls.length, 0)
  f.controller.events = async () => { visible.length = 0; return { records: [], hasMore: false } }
  await assert.rejects(f.service.inspectionSession({ id: 'inspection-1' }), hidden)
})

test('inspectionSession can read a known native supervision session by id after its summary was evicted, while the evicted record id is gone', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive120-raw-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const history = openInspectionHistoryStore(path.join(root, 'inspection-history.json'), { limit: 1 })
  const base = { spaceId: 'space-a', issueKey: 'github.com/acme-org/alpha#22', role: 'executor', status: 'online', at: '2026-12-21T12:00:00.000Z', adviceFull: 'first', native: { status: 'aligned', verdict: 'aligned', findings: [], evidence: {}, sessionId: 'supervisor-a' } }
  history.append(base)
  history.append({ ...base, at: '2026-12-21T12:01:00.000Z', adviceFull: 'second' })
  assert.equal(history.get('inspection-1'), undefined, 'earliest summary was evicted at limit 1')
  const rawEvents = [{ seq: 1, type: 'user/message', data: { message: { content: 'initial patrol' } } }, { seq: 2, type: 'assistant/message', data: { message: { content: 'VERDICT=aligned' } } }]
  const controller = { events: async () => ({ records: rawEvents.map(event => ({ type: 'event', event })), hasMore: false }) }
  const service = Object.assign(Object.create(HiveRemoteService.prototype), { store: { listSpaces: () => [{ id: 'space-a', name: '工作' }] }, supervision: { inspectionHistory: history, inspectionSessionIds: () => ['supervisor-a'] }, ctx: { get: name => name === 'sessionController' ? controller : null }, registry: { list: () => [] } })
  await assert.rejects(service.inspectionSession({ id: 'inspection-1' }), error => error.code === 'hive/inspection-not-found')
  const raw = await service.inspectionSession({ sessionId: 'supervisor-a' })
  assert.equal(raw.ok, true)
  assert.equal(raw.sessionId, 'supervisor-a')
  assert.equal(raw.raw.messages.length, 2)
  assert.equal(raw.raw.messages[0].text, 'initial patrol', 'native session history survives summary eviction')
})

test('inspectionSession fails closed for unknown ids, mismatched sessions, unregistered sessions and unavailable native history', async t => {
  const f = fixture(t, { eventsFor: sessionId => sessionId === 'supervisor-a' ? new Error('session/not-found: native session unavailable') : [] })
  await assert.rejects(f.service.inspectionSession({ id: 'inspection-missing' }), error => error.code === 'hive/inspection-not-found')
  await assert.rejects(f.service.inspectionSession({ id: 'inspection-1', sessionId: 'supervisor-b' }), error => error.code === 'hive/session-mismatch')
  await assert.rejects(f.service.inspectionSession({ sessionId: 'ordinary-user-session' }), error => error.code === 'hive/inspection-session-unverified')
  await assert.rejects(f.service.inspectionSession({}), error => error.code === 'hive/inspection-session-missing')
  await assert.rejects(f.service.inspectionSession({ id: 'inspection-1' }), error => error.code === 'hive/session-unavailable')
  assert.deepEqual(f.calls.map(call => call.sessionId), ['supervisor-a'], 'unknown session ids never reach native session storage')
  // Missing native controller or unavailable production history report honestly.
  f.service.ctx = { get: () => null }
  await assert.rejects(f.service.inspectionSession({ id: 'inspection-1' }), error => error.code === 'hive/session-unavailable')
  f.service.supervision = null
  assert.equal(f.service.inspectionHistory({}).available, false)
})
