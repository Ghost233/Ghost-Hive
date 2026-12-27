import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSupervisionService } from '../plugin/dsh-ghost-hive/lib/supervision-service.js'

const REPO = 'github.com/acme-org/service'
const LIMIT = 1000

test('production supervision scans keep 1000 results per space: the 1001st scan for space A evicts only A earliest summary', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive120-scale-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const targets = [{ key: 'space-a', number: 22, session: 'exec-a', supervisor: 'supervisor-a' }, { key: 'space-b', number: 33, session: 'exec-b', supervisor: 'supervisor-b' }]
  for (const target of targets) { target.path = path.join(root, target.key); fs.mkdirSync(path.join(target.path, 'src'), { recursive: true }); fs.writeFileSync(path.join(target.path, 'src/feature.js'), 'export const ok = true\n') }
  const workspaces = targets.map(target => ({ id: `ws-${target.key}`, path: target.path, sessionIds: [target.session] }))
  const registry = { list: () => workspaces, get: id => workspaces.find(item => item.id === id) ?? null }
  const records = targets.map(target => ({ id: `exec-${target.key}`, spaceId: target.key, repoKey: REPO, number: target.number, issueKey: `${REPO}#${target.number}`, status: 'running', seats: [{ id: 'seat', status: 'held', acquiredAt: '2026-12-21T10:00:00.000Z' }], sessions: [{ sessionId: target.session, reason: 'initial', workspaceId: `ws-${target.key}` }], sessionId: target.session, originalSessionId: target.session, worktreePath: target.path, branch: `issue/${target.number}`, baseCommit: 'a'.repeat(40), deliveries: [{ id: 'delivery', sessionId: target.session, status: 'accepted', endKind: null, endSeq: null }], compaction: { count: 0 }, tests: [], lastError: null }))
  const intakes = targets.map(target => ({ id: `intake-${target.key}`, spaceId: target.key, repoKey: REPO, number: target.number, url: `https://github.com/acme-org/service/issues/${target.number}`, title: `Deliver ${target.number}`, issueState: 'OPEN', bodyExcerpt: 'REQ-001: delivered code must include a test.', bodyTruncated: false }))
  const worktrees = targets.map(target => ({ repoKey: REPO, number: target.number, path: target.path, branch: `issue/${target.number}`, baseCommit: 'a'.repeat(40), initialization: { status: 'done' } }))
  const tasks = targets.map((target, index) => ({ record: records[index], intake: intakes[index], worktree: worktrees[index] }))
  // Native session logs live in a fake Host log outside Hive's bounded summary ledger.
  const nativeLog = new Map([['supervisor-a', [{ seq: 1, type: 'user/message', data: { message: { content: 'patrol target A' } } }, { seq: 2, type: 'assistant/message', data: { message: { content: 'VERDICT=aligned' } } }]], ['supervisor-b', [{ seq: 1, type: 'user/message', data: { message: { content: 'patrol target B' } } }]]])
  const observeCounts = new Map()
  const observer = { observe: async target => { const current = (observeCounts.get(target.id) ?? 0) + 1; observeCounts.set(target.id, current); const targetRecord = records.find(record => record.issueKey === target.id); const supervisor = targets.find(item => item.number === targetRecord.number).supervisor; return { status: 'aligned', rawVerdict: 'aligned', findings: [], response: `VERDICT=aligned\nEVIDENCE=read src/feature.js (${current})`, evidence: { found: ['src/feature.js'], missing: [] }, sessionId: supervisor, reused: current > 1, compression: { compacted: true }, targetUnchangedDuringCompaction: true } } }
  let tick = 0
  const service = createSupervisionService({
    stateDir: path.join(root, 'state'),
    intakeStore: { listTakeovers: () => intakes },
    executionStore: { list: () => records, getById: id => records.find(record => record.id === id) ?? null, getByIssue: (repoKey, number) => records.find(record => record.repoKey === repoKey && record.number === number) ?? null, update() { throw new Error('no mutation') } },
    worktreeStore: { getByIssue: (repoKey, number) => worktrees.find(item => item.repoKey === repoKey && item.number === number) ?? null },
    nativeServices: { workspaceRegistry: registry, agents: { get: () => null } },
    supervisionSessions: observer,
    config: { enabled: true, provider: 'magpie-responses', model: 'codex/gpt-6-luna', timeoutMs: 500 },
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
    now: () => Date.parse('2026-12-21T12:00:00.000Z') + (tick += 1000),
  })
  try {
    for (let i = 0; i < 500; i += 1) { for (const record of records) record.compaction.count += 1; const result = await service.scan('manual', { tasks }); assert.equal(result.checked.length, 2) }
    assert.equal(service.inspectionHistory.count('space-a'), 500)
    assert.equal(service.inspectionHistory.count('space-b'), 500)
    for (let i = 0; i < 500; i += 1) { records[0].compaction.count += 1; const result = await service.scan('manual', { tasks: [tasks[0]] }); assert.equal(result.checked.length, 1) }
    assert.equal(service.inspectionHistory.count('space-a'), 1000, 'space A is exactly full before its 1001st scan')
    assert.equal(service.inspectionHistory.count('space-b'), 500, 'space B stays at 500')
    assert.equal(service.inspectionHistory.query({ limit: 1 }).evictedBySpace['space-a'] ?? 0, 0)
    const before = service.inspectionHistory.query({ spaceId: 'space-a', limit: 1, offset: 999 }).records[0]
    assert.equal(before.seq, 1, 'earliest A record is still retained while A has 1000')
    records[0].compaction.count += 1
    const last = await service.scan('manual', { tasks: [tasks[0]] })
    assert.equal(last.checked.length, 1)
    assert.equal(service.inspectionHistory.count('space-a'), 1000, 'the 1001st A result keeps A at its bound')
    assert.equal(service.inspectionHistory.count('space-b'), 500, 'B is never evicted by A overflow')
    const snapshot = service.inspectionHistory.query({ limit: 1 })
    assert.equal(snapshot.evictedBySpace['space-a'], 1)
    assert.equal(snapshot.evictedBySpace['space-b'] ?? 0, 0)
    assert.equal(snapshot.records[0].seq, 1501, 'the new A record is newest and retained')
    assert.equal(snapshot.records[0].sessionId, 'supervisor-a')
    assert.equal(service.inspectionHistory.get('inspection-1'), undefined, 'only A earliest summary (seq 1) was evicted')
    const oldestA = service.inspectionHistory.query({ spaceId: 'space-a', limit: 1, offset: 999 }).records[0]
    const oldestB = service.inspectionHistory.query({ spaceId: 'space-b', limit: 1, offset: 499 }).records[0]
    assert.equal(oldestA.seq, 3, 'A now begins at its second-oldest record')
    assert.equal(oldestB.seq, 2, 'B earliest record is still retained')
    assert.equal(service.inspectionHistory.get('inspection-2')?.spaceId, 'space-b')
    assert.deepEqual(observeCounts.get(`${REPO}#22`), 1001)
    assert.deepEqual(observeCounts.get(`${REPO}#33`), 500)
    assert.equal(nativeLog.get('supervisor-a')?.length, 2, 'native supervisor session log is external and still queryable')
    // Restart: reload the same state directory and verify the persisted per-space bound.
    const reloaded = createSupervisionService({ stateDir: path.join(root, 'state'), config: { enabled: false, provider: '', model: '' }, timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} } })
    assert.equal(reloaded.inspectionHistory.count('space-a'), 1000)
    assert.equal(reloaded.inspectionHistory.count('space-b'), 500)
    assert.equal(reloaded.inspectionHistory.get('inspection-1'), undefined)
    reloaded.dispose()
  } finally { service.dispose() }
})
