import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openInspectionHistoryStore, summarizeRawInspectionHistory, INSPECTION_HISTORY_LIMIT } from '../plugin/dsh-ghost-hive/lib/inspection-history.js'
import { createSupervisionService } from '../plugin/dsh-ghost-hive/lib/supervision-service.js'

const REPO = 'github.com/acme-org/service'

function itemOf(spaceId, number, index, overrides = {}) {
  return {
    spaceId, issueKey: `${REPO}#${number}`, role: 'executor', status: 'online',
    at: new Date(Date.parse('2026-12-21T12:00:00.000Z') + index * 1000).toISOString(),
    reason: null, advice: `result-${spaceId}-${index}`, adviceFull: `result-${spaceId}-${index}`,
    native: { status: 'aligned', verdict: 'aligned', reason: null, findings: [], evidence: { found: ['src/feature.js'], missing: [] }, sessionId: `supervisor-${spaceId}`, compression: { compacted: true } },
    error: null, changes: [], triggers: ['manual'], findings: [], selection: { provider: 'magpie-responses', model: 'codex/gpt-6-luna' },
    ...overrides,
  }
}

test('inspection history keeps 1000 records per space: the 1001st evicts only the earliest record of its own space', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive120-history-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'inspection-history.json')
  const store = openInspectionHistoryStore(file)
  // Native session logs live outside this ledger; eviction never touches them.
  const nativeSessions = new Map([['supervisor-a', [{ seq: 1, type: 'user/message', data: { message: { content: 'inspect' } } }, { seq: 2, type: 'assistant/message', data: { message: { content: 'VERDICT=aligned' } } }]]])
  for (let i = 1; i <= INSPECTION_HISTORY_LIMIT; i += 1) store.append(itemOf('space-a', 22, i))
  for (let i = 1; i <= 500; i += 1) store.append(itemOf('space-b', 33, i))
  assert.equal(store.count('space-a'), 1000, 'space A holds exactly its capacity')
  assert.equal(store.count('space-b'), 500, 'space B is independent')
  assert.equal(store.list().find(record => record.spaceId === 'space-a').seq, 1, 'earliest A record is initially first')
  const appended = store.append(itemOf('space-a', 22, 1001))
  assert.equal(appended.evicted.length, 1)
  assert.equal(appended.evicted[0].spaceId, 'space-a')
  assert.equal(appended.evicted[0].seq, 1, 'only the earliest record of space A is evicted')
  assert.equal(store.count('space-a'), 1000)
  assert.equal(store.count('space-b'), 500, 'space B is not evicted by A overflow')
  const aRecords = store.query({ spaceId: 'space-a', limit: 200 }).records
  assert.equal(aRecords.length, 200)
  assert.equal(aRecords[0].seq, 1501, 'newest record is first')
  const allA = store.list().filter(record => record.spaceId === 'space-a')
  assert.equal(Math.min(...allA.map(record => record.seq)), 2, 'A now starts at second-oldest record')
  const bAll = store.list().filter(record => record.spaceId === 'space-b')
  assert.equal(bAll[0].seq, 1001, 'B earliest record untouched')
  assert.equal(bAll.at(-1).seq, 1500)
  assert.equal(store.get('inspection-1'), undefined, 'evicted summary is gone from the ledger')
  assert.equal(store.query({}).evictedBySpace['space-a'], 1)
  assert.equal(store.query({}).evictedBySpace['space-b'] ?? 0, 0, 'space B has no eviction')
  assert.equal(nativeSessions.get('supervisor-a')?.length, 2, 'native session log survives ledger eviction')
  // Reload proves the per-space bound is persisted, not only in memory.
  const reloaded = openInspectionHistoryStore(file)
  assert.equal(reloaded.count('space-a'), 1000)
  assert.equal(reloaded.count('space-b'), 500)
  assert.equal(reloaded.get('inspection-1'), undefined)
})

test('inspection history filters by space, status, verdict, role, text and time while preserving canonical order', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive120-filter-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openInspectionHistoryStore(path.join(root, 'inspection-history.json'))
  store.append(itemOf('space-a', 1, 1, { adviceFull: 'missing automated test', native: { status: 'deviation', verdict: 'deviation', findings: ['REQ-001 lacks a test'], evidence: { found: ['src/a.js'] }, sessionId: 'sup-a1' } }))
  store.append(itemOf('space-b', 2, 2, { status: 'unavailable', adviceFull: null, reason: 'supervisor-turn-timeout', error: { code: 'timeout', message: 'supervisor turn timed out' }, native: { status: 'unavailable', reason: 'supervisor-turn-timeout', sessionId: 'sup-b2' } }))
  store.append(itemOf('space-b', 3, 3, { role: 'review', native: { status: 'aligned', verdict: 'aligned', evidence: { found: ['src/b.js'] }, sessionId: 'sup-b3' } }))
  assert.deepEqual(store.query({ spaceId: 'space-b' }).records.map(r => r.issueKey), [`${REPO}#3`, `${REPO}#2`])
  assert.deepEqual(store.query({ status: 'unavailable' }).records.map(r => r.id), ['inspection-2'])
  assert.deepEqual(store.query({ verdict: 'deviation' }).records.map(r => r.id), ['inspection-1'])
  assert.deepEqual(store.query({ role: 'review' }).records.map(r => r.id), ['inspection-3'])
  assert.deepEqual(store.query({ query: 'lacks a test' }).records.map(r => r.id), ['inspection-1'])
  assert.deepEqual(store.query({ query: 'timed out' }).records.map(r => r.id), ['inspection-2'])
  assert.deepEqual(store.query({ from: '2026-12-21T12:00:02.000Z', to: '2026-12-21T12:00:03.000Z' }).records.map(r => r.id), ['inspection-2'])
  assert.equal(store.query({ spaceId: 'space-a', status: 'unavailable' }).total, 0)
  const page = store.query({ limit: 1, offset: 1 })
  assert.equal(page.total, 3)
  assert.deepEqual(page.records.map(r => r.id), ['inspection-2'])
})

test('raw inspection history projection keeps original user and assistant messages and tool names without config noise', () => {
  const raw = summarizeRawInspectionHistory([
    { seq: 1, type: 'request/context', time: 't1', data: { apiKey: 'secret-must-not-leak', huge: 'x'.repeat(1000) } },
    { seq: 2, type: 'user/message', time: 't2', data: { message: { content: [{ type: 'text', text: 'continue checking REQ-1' }] } } },
    { seq: 3, type: 'assistant/message', time: 't3', data: { message: { content: 'I re-read src/a.js and confirm VERDICT=aligned.' } } },
    { seq: 4, type: 'tool/call', data: { name: 'read' } },
    { seq: 5, type: 'tool/result', data: { result: 'file text' } },
    { seq: 6, type: 'compaction/summary', data: { summary: { content: 'Earlier patrol summary' } } },
  ])
  assert.deepEqual(raw.messages.map(m => [m.seq, m.role, m.text]), [[2, 'user', 'continue checking REQ-1'], [3, 'assistant', 'I re-read src/a.js and confirm VERDICT=aligned.']])
  assert.deepEqual(raw.toolCalls, [{ seq: 4, name: 'read' }])
  assert.equal(raw.compactions[0].text, 'Earlier patrol summary')
  assert.equal(raw.eventCount, 6)
  assert.equal(raw.firstSeq, 1)
  assert.equal(raw.lastSeq, 6)
  assert.ok(!JSON.stringify(raw).includes('secret-must-not-leak'), 'request/context is not copied into the raw transcript')
})

function supervisionFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive120-scan-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const targets = [
    { spaceId: 'space-a', number: 22, session: 'exec-a', supervisor: 'supervisor-a', path: path.join(root, 'a') },
    { spaceId: 'space-b', number: 33, session: 'exec-b', supervisor: 'supervisor-b', path: path.join(root, 'b') },
  ]
  for (const target of targets) { fs.mkdirSync(path.join(target.path, 'src'), { recursive: true }); fs.writeFileSync(path.join(target.path, 'src/feature.js'), 'export const ok = true\n') }
  const workspaces = targets.map(target => ({ id: `ws-${target.spaceId}`, path: target.path, sessionIds: [target.session] }))
  const registry = { list: () => workspaces, get: id => workspaces.find(item => item.id === id) ?? null }
  const records = targets.map(target => ({ id: `exec-${target.spaceId}`, spaceId: target.spaceId, repoKey: REPO, number: target.number, issueKey: `${REPO}#${target.number}`, status: 'running', seats: [{ id: 'seat', status: 'held', acquiredAt: '2026-12-21T10:00:00.000Z' }], sessions: [{ sessionId: target.session, reason: 'initial', workspaceId: `ws-${target.spaceId}` }], sessionId: target.session, originalSessionId: target.session, worktreePath: target.path, branch: `issue/${target.number}`, baseCommit: 'a'.repeat(40), deliveries: [{ id: 'delivery', sessionId: target.session, status: 'accepted', endKind: null, endSeq: null }], compaction: { count: 0 }, tests: [], lastError: null }))
  const intakes = targets.map(target => ({ id: `intake-${target.spaceId}`, spaceId: target.spaceId, repoKey: REPO, number: target.number, url: `https://github.com/acme-org/service/issues/${target.number}`, title: `Deliver ${target.number}`, issueState: 'OPEN', bodyExcerpt: 'REQ-001: delivered code must include a test.', bodyTruncated: false }))
  const worktrees = targets.map(target => ({ repoKey: REPO, number: target.number, path: target.path, branch: `issue/${target.number}`, baseCommit: 'a'.repeat(40), initialization: { status: 'done' } }))
  const calls = []
  let failNext = false
  const observer = {
    observe: async target => {
      calls.push({ id: target.id, role: target.role })
      const targetRecord = records.find(record => record.issueKey === target.id)
      const supervisor = targets.find(item => item.number === targetRecord.number).supervisor
      if (failNext) { failNext = false; return { status: 'unavailable', reason: 'supervisor-turn-timeout', sessionId: supervisor, prompted: true } }
      return { status: 'aligned', rawVerdict: 'aligned', findings: [], response: `VERDICT=aligned\nEVIDENCE=read src/feature.js for ${target.id}`, evidence: { found: ['src/feature.js'], missing: [] }, sessionId: supervisor, reused: true, compression: { compacted: true }, targetUnchangedDuringCompaction: true }
    },
  }
  const service = createSupervisionService({
    stateDir: path.join(root, 'state'),
    intakeStore: { listTakeovers: () => intakes },
    executionStore: { list: () => records, getById: id => records.find(record => record.id === id) ?? null, getByIssue: (repoKey, number) => records.find(record => record.repoKey === repoKey && record.number === number) ?? null, update() { throw new Error('no mutation') } },
    worktreeStore: { getByIssue: (repoKey, number) => worktrees.find(item => item.repoKey === repoKey && item.number === number) ?? null },
    nativeServices: { workspaceRegistry: registry, agents: { get: () => null } },
    supervisionSessions: observer,
    config: { enabled: true, provider: 'magpie-responses', model: 'codex/gpt-6-luna', timeoutMs: 500 },
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
    now: () => Date.parse('2026-12-21T12:00:00.000Z'),
  })
  return { root, service, calls, observer, failOnNext: () => { failNext = true } }
}

test('production supervision scan appends one bounded record per real check into the cross-space inspection ledger', async t => {
  const f = supervisionFixture(t)
  const result = await f.service.scan('manual')
  assert.equal(result.checked.length, 2)
  const snapshot = f.service.inspectionHistory.query({})
  assert.equal(snapshot.total, 2)
  assert.deepEqual(snapshot.records.map(record => [record.spaceId, record.issueKey, record.status, record.verdict]), [
    ['space-b', `${REPO}#33`, 'online', 'aligned'],
    ['space-a', `${REPO}#22`, 'online', 'aligned'],
  ])
  const first = snapshot.records[0]
  assert.equal(first.sessionId, 'supervisor-b')
  assert.equal(first.role, 'executor')
  assert.equal(first.selection.provider, 'magpie-responses')
  assert.equal(first.selection.model, 'codex/gpt-6-luna')
  assert.deepEqual(first.evidence, { found: ['src/feature.js'], missing: [] })
  assert.ok(first.advice.includes('VERDICT=aligned'))
  assert.equal(f.service.entries().length, 2)
})

test('unavailable patrol results are retained with their real reason and never reported as online', async t => {
  const f = supervisionFixture(t)
  f.failOnNext()
  const result = await f.service.scan('manual')
  assert.equal(result.checked.length, 2)
  const offline = f.service.inspectionHistory.query({ status: 'unavailable' })
  assert.equal(offline.total, 1)
  assert.equal(offline.records[0].reason, 'supervisor-turn-timeout')
  assert.equal(offline.records[0].verdict, 'unavailable')
  assert.equal(offline.records[0].status, 'unavailable')
  assert.equal(f.service.inspectionHistory.query({ status: 'online' }).total, 1)
})
