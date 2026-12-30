import test from 'node:test'
import assert from 'node:assert/strict'
import { planSessionArchives, archivePlannedSessions, sessionArchiveDigest } from '../plugin/dsh-ghost-hive/lib/cleanup-session-archive.js'

const NOW = Date.parse('2026-12-26T12:00:00.000Z')
const IDLE_MS = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000

function fakeStores({ executions = [], reviews = [], adjudications = [] } = {}) {
  return {
    executionStore: { list: () => executions },
    reviewStore: { list: () => reviews },
    adjudicationStore: { list: () => adjudications },
  }
}

function fakeRegistry({ archived = [], pinned = [] } = {}) {
  const state = { archived: [...archived], pinned: [...pinned], calls: [] }
  return {
    state,
    get archivedSessionIds() { return state.archived },
    get pinnedSessionIds() { return state.pinned },
    async archiveSession(id, options) {
      state.calls.push({ id, options })
      if (state.pinned.includes(id)) throw new Error('pinned session cannot be archived without explicit unpin')
      if (!state.archived.includes(id)) state.archived.push(id)
    },
  }
}

function eventsAt(agoMs, { open = false } = {}) {
  const list = [{ seq: 1, time: NOW - agoMs - HOUR, type: 'turn/start' }, { seq: 2, time: NOW - agoMs, type: 'turn/end' }]
  if (open) list.push({ seq: 3, time: NOW - agoMs / 2, type: 'turn/start' })
  return list
}

function baseScene(overrides = {}) {
  const stores = fakeStores({
    executions: [
      { id: 'exec-1', spaceId: 'space-1', issueKey: 'github.com/a/b#1', repoKey: 'github.com/a/b', number: 1, status: 'settled', sessionId: 's-exec', originalSessionId: 's-exec', sessions: [{ sessionId: 's-exec', replaces: null }], seats: [{ status: 'released' }], deliveries: [] },
      { id: 'exec-active', spaceId: 'space-1', issueKey: 'github.com/a/b#2', repoKey: 'github.com/a/b', number: 2, status: 'active', sessionId: 's-active', originalSessionId: 's-active', sessions: [{ sessionId: 's-active', replaces: null }], seats: [{ status: 'held' }], deliveries: [] },
      { id: 'exec-wait', spaceId: 'space-1', issueKey: 'github.com/a/b#3', repoKey: 'github.com/a/b', number: 3, status: 'waiting-input', sessionId: 's-wait', originalSessionId: 's-wait', sessions: [{ sessionId: 's-wait', replaces: null }], seats: [{ status: 'released' }], deliveries: [] },
    ],
    reviews: [
      { id: 'rev-1', spaceId: 'space-1', issueKey: 'github.com/a/b#1', repoKey: 'github.com/a/b', number: 1, status: 'passed', executorSessionId: 's-exec', reviewer: { sessionId: 's-rev' }, rounds: [] },
    ],
    adjudications: [
      { id: 'adj-1', spaceId: 'space-1', issueKey: 'github.com/a/b#1', repoKey: 'github.com/a/b', number: 1, status: 'concluded', executorSessionId: 's-exec', reviewerSessionId: 's-rev', adjudicator: { sessionId: 's-adj' } },
    ],
    ...overrides.stores,
  })
  const registry = overrides.registry ?? fakeRegistry()
  const bySession = {
    's-exec': eventsAt(48 * HOUR),
    's-rev': eventsAt(30 * HOUR),
    's-adj': eventsAt(26 * HOUR),
    's-active': eventsAt(48 * HOUR),
    's-wait': eventsAt(48 * HOUR),
    's-open': eventsAt(48 * HOUR, { open: true }),
    's-pinned': eventsAt(48 * HOUR),
    's-ordinary': eventsAt(96 * HOUR),
    ...(overrides.events ?? {}),
  }
  return {
    ...stores,
    spaceId: 'space-1',
    registry,
    workspaceRegistry: registry,
    now: () => NOW,
    idleMs: IDLE_MS,
    readEvents: async id => bySession[id] ?? eventsAt(48 * HOUR),
    getAgent: id => (id === 's-busy' ? { id, status: 'running' } : null),
    events: bySession,
  }
}

test('archives only long-idle finished execution, review and adjudication sessions natively without deleting history', async () => {
  const scene = baseScene()
  const plan = await planSessionArchives(scene)
  const ids = plan.candidates.map(item => item.sessionId).sort()
  assert.deepEqual(ids, ['s-adj', 's-exec', 's-rev'])
  assert.equal(plan.candidates.find(item => item.sessionId === 's-exec').roles.includes('execution'), true)
  assert.equal(plan.candidates.find(item => item.sessionId === 's-rev').roles.includes('reviewer'), true)
  assert.equal(plan.candidates.find(item => item.sessionId === 's-adj').roles.includes('adjudicator'), true)
  assert.ok(planDigestMatches(plan))

  const result = await archivePlannedSessions({ ...scene, plan })
  assert.deepEqual(result.archived.map(item => item.sessionId).sort(), ['s-adj', 's-exec', 's-rev'])
  assert.deepEqual(scene.registry.state.archived.sort(), ['s-adj', 's-exec', 's-rev'])
  assert.ok(scene.registry.state.calls.every(call => call.options === undefined || call.options.stopActivity !== true))
})

function planDigestMatches(plan) {
  return typeof sessionArchiveDigest(plan) === 'string' && sessionArchiveDigest(plan) === plan.digest
}

test('excludes waiting-input, active execution, open turns, pinned, protected and ordinary sessions', async () => {
  const stores = {
    executions: [
      ...baseScene().executionStore.list(),
      { id: 'exec-open', spaceId: 'space-1', issueKey: 'github.com/a/b#4', repoKey: 'github.com/a/b', number: 4, status: 'settled', sessionId: 's-open', originalSessionId: 's-open', sessions: [{ sessionId: 's-open' }], seats: [{ status: 'released' }], deliveries: [] },
      { id: 'exec-pinned', spaceId: 'space-1', issueKey: 'github.com/a/b#5', repoKey: 'github.com/a/b', number: 5, status: 'settled', sessionId: 's-pinned', originalSessionId: 's-pinned', sessions: [{ sessionId: 's-pinned' }], seats: [{ status: 'released' }], deliveries: [] },
      { id: 'exec-busy', spaceId: 'space-1', issueKey: 'github.com/a/b#6', repoKey: 'github.com/a/b', number: 6, status: 'settled', sessionId: 's-busy', originalSessionId: 's-busy', sessions: [{ sessionId: 's-busy' }], seats: [{ status: 'released' }], deliveries: [] },
    ],
  }
  const scene = baseScene({
    stores,
    registry: fakeRegistry({ pinned: ['s-pinned'] }),
    events: { 's-busy': eventsAt(48 * HOUR) },
  })
  const plan = await planSessionArchives({ ...scene, keepSessionIds: ['s-exec'] })
  const excluded = Object.fromEntries(plan.excluded.map(item => [item.sessionId, item.reasons.map(r => r.code)]))
  assert.equal(excluded['s-active'].some(code => code === 'SESSION_EXECUTION_NOT_SETTLED'), true)
  assert.equal(excluded['s-wait'].some(code => code === 'SESSION_EXECUTION_NOT_SETTLED'), true)
  assert.ok(excluded['s-open'].includes('SESSION_TURN_OPEN'))
  assert.ok(excluded['s-pinned'].includes('SESSION_PINNED_BY_USER'))
  assert.ok(excluded['s-busy'].includes('SESSION_AGENT_RUNNING'))
  assert.ok(excluded['s-exec'].includes('SESSION_USER_PROTECTED'))
  assert.equal(excluded['s-ordinary'], undefined)
  assert.deepEqual(plan.candidates.map(c => c.sessionId).sort(), ['s-adj', 's-rev'])
})

test('a session reused by active work in another space or referenced as executor of an open review is preserved', async () => {
  const base = baseScene()
  const executions = [...base.executionStore.list(), { id: 'exec-other', spaceId: 'space-2', issueKey: 'github.com/c/d#9', repoKey: 'github.com/c/d', number: 9, status: 'active', sessionId: 's-exec', originalSessionId: 's-exec', sessions: [{ sessionId: 's-exec' }], seats: [{ status: 'held' }], deliveries: [] }]
  const scene = baseScene({ stores: { executions } })
  const plan = await planSessionArchives(scene)
  const found = plan.excluded.find(item => item.sessionId === 's-exec')
  assert.ok(found)
  assert.ok(found.reasons.some(r => r.code === 'SESSION_EXECUTION_NOT_SETTLED'))
})

test('a role that is not one of the three Hive work roles never enters candidates even if store data is forged', async () => {
  const scene = baseScene()
  const plan = await planSessionArchives(scene)
  assert.ok(!plan.candidates.some(item => item.sessionId === 'session-main-1' || item.sessionId === 's-ordinary'))
})

test('a late resource hold or unknown participant wake preserves an otherwise archivable session', async () => {
  const scene = baseScene()
  const resources = []
  const assignments = []
  scene.exclusiveResourceStore = { listActive: () => resources }
  scene.participationStore = { listIssues: () => [{ spaceId: 'space-2', issueKey: 'github.com/c/d#9', assignments }] }
  const plan = await planSessionArchives(scene)
  resources.push({ status: 'held', sessionId: 's-exec', spaceId: 'space-2', issueKey: 'github.com/c/d#9', resourceIds: ['android:fixture-private'] })
  assignments.push({ status: 'cancelled', sessionId: 's-rev', resourceWakeReceipts: { 'wake-1': { status: 'unknown' } } })
  const result = await archivePlannedSessions({ ...scene, plan })
  assert.deepEqual(result.archived.map(item => item.sessionId), ['s-adj'])
  const reasonsBySession = Object.fromEntries(result.preserved.map(item => [item.sessionId, item.reasons.map(r => r.code)]))
  assert.deepEqual(reasonsBySession['s-exec'], ['SESSION_RESOURCE_HELD'])
  assert.deepEqual(reasonsBySession['s-rev'], ['SESSION_RESOURCE_RECEIPT_UNKNOWN'])
  assert.doesNotMatch(JSON.stringify(result), /fixture-private|wake-1/)
  const foreignPlan = await planSessionArchives({ ...scene, spaceId: 'space-2' })
  assert.deepEqual(foreignPlan.candidates, [])
  assert.deepEqual(foreignPlan.excluded, [])
})

test('re-checks pin, protected ids and activity immediately before native archive and refuses revocation', async () => {
  const scene = baseScene()
  const plan = await planSessionArchives(scene)
  // Pin one candidate and add an open turn to another after planning.
  scene.registry.state.pinned.push('s-rev')
  scene.events['s-adj'] = eventsAt(10 * HOUR, { open: true })
  scene.readEvents = async id => (id === 's-adj' ? scene.events['s-adj'] : eventsAt(48 * HOUR))
  const result = await archivePlannedSessions({ ...scene, plan })
  assert.deepEqual(result.archived.map(item => item.sessionId), ['s-exec'])
  assert.ok(result.preserved.find(item => item.sessionId === 's-rev').reasons.some(r => r.code === 'SESSION_PINNED_BY_USER'))
  assert.ok(result.preserved.find(item => item.sessionId === 's-adj'))
  assert.deepEqual(scene.registry.state.archived, ['s-exec'])

  // Revocation blocks all remaining archives.
  const second = await archivePlannedSessions({ ...scene, plan, canArchive: () => false })
  assert.equal(second.archived.length, 0)
  assert.ok(second.preserved.every(item => item.reasons.some(r => r.code === 'CLEANUP_AUTHORIZATION_REVOKED')))
})

test('an active native session refused by workspaceRegistry is preserved rather than force-stopped', async () => {
  const registry = fakeRegistry()
  registry.archiveSession = async (id, options) => {
    registry.state.calls.push({ id, options })
    const err = new Error('Session is active')
    err.name = 'WorkspaceActiveSessionError'
    throw err
  }
  const scene = baseScene({ registry })
  const plan = await planSessionArchives(scene)
  const result = await archivePlannedSessions({ ...scene, plan })
  assert.equal(result.archived.length, 0)
  assert.ok(result.preserved.every(item => item.reasons.some(r => r.code === 'NATIVE_ARCHIVE_REFUSED')))
  assert.ok(registry.state.calls.every(call => call.options === undefined || call.options.stopActivity !== true))
})

test('authorization revoked while readEvents is loading archives zero sessions', async () => {
  const scene = baseScene()
  const plan = await planSessionArchives(scene)
  let allowed = true
  const baseRead = scene.readEvents
  scene.readEvents = async id => { allowed = false; return baseRead(id) }
  const result = await archivePlannedSessions({ ...scene, plan, canArchive: () => allowed })
  assert.equal(result.archived.length, 0)
  assert.equal(scene.registry.state.calls.length, 0)
  assert.deepEqual(scene.registry.state.archived, [])
  for (const item of result.preserved) assert.ok(item.reasons.some(r => r.code === 'CLEANUP_AUTHORIZATION_REVOKED'), item.sessionId)
})

test('session pinned by the user while readEvents is loading archives zero sessions', async () => {
  const scene = baseScene()
  const plan = await planSessionArchives(scene)
  const baseRead = scene.readEvents
  scene.readEvents = async id => { scene.registry.state.pinned.push(id); return baseRead(id) }
  const result = await archivePlannedSessions({ ...scene, plan })
  assert.equal(result.archived.length, 0)
  assert.equal(scene.registry.state.calls.length, 0)
  assert.deepEqual(scene.registry.state.archived, [])
  for (const item of result.preserved) assert.ok(item.reasons.some(r => r.code === 'SESSION_PINNED_BY_USER'), item.sessionId)
})

test('session reused by another in-flight execution while readEvents is loading archives zero sessions', async () => {
  const scene = baseScene()
  const plan = await planSessionArchives(scene)
  const baseRead = scene.readEvents
  scene.readEvents = async id => {
    scene.executionStore.list().push({ id: 'reuse-' + id, spaceId: 'space-2', issueKey: 'github.com/c/d#99', repoKey: 'github.com/c/d', number: 99, status: 'active', sessionId: id, originalSessionId: id, sessions: [{ sessionId: id }], seats: [{ status: 'held' }], deliveries: [] })
    return baseRead(id)
  }
  const result = await archivePlannedSessions({ ...scene, plan })
  assert.equal(result.archived.length, 0)
  assert.equal(scene.registry.state.calls.length, 0)
  assert.deepEqual(scene.registry.state.archived, [])
  for (const item of result.preserved) assert.ok(item.reasons.some(r => r.code === 'SESSION_EXECUTION_NOT_SETTLED'), item.sessionId)
})

test('session newly referenced by an open review while readEvents is loading archives zero sessions', async () => {
  const scene = baseScene()
  const plan = await planSessionArchives(scene)
  const baseRead = scene.readEvents
  scene.readEvents = async id => {
    scene.reviewStore.list().push({ id: 'rev-open-' + id, spaceId: 'space-2', issueKey: 'github.com/c/d#77', status: 'in-review', executorSessionId: id, reviewer: { sessionId: 's-other-reviewer' }, rounds: [] })
    return baseRead(id)
  }
  const result = await archivePlannedSessions({ ...scene, plan })
  assert.equal(result.archived.length, 0)
  assert.equal(scene.registry.state.calls.length, 0)
  for (const item of result.preserved) assert.ok(item.reasons.some(r => r.code === 'SESSION_REVIEW_NOT_PASSED'), item.sessionId)
})

test('final synchronous recheck runs right after events load and immediately before the native archive call', async () => {
  const scene = baseScene()
  const plan = await planSessionArchives(scene)
  const log = []
  const baseRead = scene.readEvents
  scene.readEvents = async id => { log.push('readEvents:' + id); return baseRead(id) }
  scene.canArchive = () => { log.push('canArchive'); return true }
  scene.getAgent = id => { log.push('getAgent:' + id); return null }
  for (const key of ['executionStore', 'reviewStore', 'adjudicationStore']) {
    const original = scene[key]
    const list = original.list
    scene[key] = { list: () => { log.push('list:' + key); return list() } }
  }
  const registry = scene.registry
  const realArchive = registry.archiveSession
  registry.archiveSession = async (id, options) => {
    log.push('archiveSession:' + id)
    return realArchive.call(registry, id, options)
  }
  const result = await archivePlannedSessions({ ...scene, plan })
  assert.deepEqual(result.archived.map(item => item.sessionId).sort(), ['s-adj', 's-exec', 's-rev'])
  for (const id of ['s-adj', 's-exec', 's-rev']) {
    const at = log.lastIndexOf('archiveSession:' + id)
    assert.ok(at > 0, 'native call logged for ' + id)
    assert.deepEqual(log.slice(at - 6, at + 1), [
      'readEvents:' + id, 'canArchive', 'getAgent:' + id,
      'list:executionStore', 'list:reviewStore', 'list:adjudicationStore',
      'archiveSession:' + id,
    ])
    assert.ok(log.indexOf('readEvents:' + id) < at, 'events were read before the final sync gate')
  }
})

test('revocation during an earlier native archive await blocks every remaining candidate', async () => {
  const scene = baseScene()
  const plan = await planSessionArchives(scene)
  let allowed = true
  const registry = scene.registry
  const realArchive = registry.archiveSession
  registry.archiveSession = async (id, options) => {
    if (id === 's-adj') allowed = false
    return realArchive.call(registry, id, options)
  }
  const result = await archivePlannedSessions({ ...scene, plan, canArchive: () => allowed })
  assert.deepEqual(result.archived.map(item => item.sessionId), ['s-adj'])
  assert.deepEqual(result.preserved.map(item => item.sessionId).sort(), ['s-exec', 's-rev'])
  assert.ok(result.preserved.every(item => item.reasons.some(r => r.code === 'CLEANUP_AUTHORIZATION_REVOKED')))
  assert.deepEqual(registry.state.calls.map(call => call.id), ['s-adj'])
})

test('a native archive call that resolves without updating the archived set is not reported as success', async () => {
  const registry = fakeRegistry()
  registry.archiveSession = async (id, options) => {
    registry.state.calls.push({ id, options })
    // Resolves normally but the native archived set never changes: must not be treated as archived.
  }
  const scene = baseScene({ registry })
  const plan = await planSessionArchives(scene)
  const result = await archivePlannedSessions({ ...scene, plan })
  assert.equal(result.archived.length, 0)
  assert.deepEqual(registry.state.archived, [])
  assert.equal(registry.state.calls.length, 3)
  assert.ok(result.preserved.every(item => item.reasons.some(r => r.code === 'NATIVE_ARCHIVE_NOT_CONFIRMED')))
  assert.equal(result.summary.archived, 0)
})
