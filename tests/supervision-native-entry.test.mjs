import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSupervisionService } from '../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { buildManagedSupervisionTarget } from '../plugin/dsh-ghost-hive/lib/supervision-session.js'

const REPO = 'github.com/acme-org/service'
const ISSUE_KEY = REPO + '#22'
const TARGET = 'worktree dir'

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive115-entry-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const targetPath = path.join(root, TARGET)
  fs.mkdirSync(path.join(targetPath, 'src'), { recursive: true })
  fs.writeFileSync(path.join(targetPath, 'src/feature.js'), 'export function delivered() { return "REQ-001 check has no test output" }\n')
  const workspace = { id: 'ws-exec', path: targetPath, sessionIds: ['exec-session'] }
  const registry = { list: () => [workspace], get: id => id === workspace.id ? workspace : null }
  const record = {
    id: 'execution-1', spaceId: 'space-1', repoKey: REPO, number: 22, issueKey: ISSUE_KEY, status: 'running',
    seats: [{ id: 'seat-1', status: 'held', acquiredAt: '2026-12-21T10:00:00.000Z' }],
    sessions: [{ sessionId: 'exec-session', reason: 'initial', workspaceId: workspace.id }],
    sessionId: 'exec-session', originalSessionId: 'exec-session', worktreePath: targetPath,
    branch: 'issue/22', baseCommit: 'a'.repeat(40),
    deliveries: [{ id: 'delivery-1', sessionId: 'exec-session', status: 'accepted', endKind: null, endSeq: null }],
    compaction: { count: 0 }, tests: [], lastError: null,
  }
  const intake = { id: 'intake-1', spaceId: 'space-1', repoKey: REPO, number: 22, url: 'https://github.com/acme-org/service/issues/22', title: 'Deliver the feature', issueState: 'OPEN', bodyExcerpt: 'REQ-001: every delivered check must include a test.', bodyTruncated: false }
  const worktree = { repoKey: REPO, number: 22, path: targetPath, branch: record.branch, baseCommit: record.baseCommit, initialization: { status: 'done' } }
  const calls = { observe: [], legacyStream: [] }
  let observation = { status: 'deviation', rawVerdict: 'deviation', findings: ['REQ-001 conflicts with src/feature.js'], response: 'VERDICT=deviation\nEVIDENCE=read src/feature.js\nFINDING=REQ-001 conflicts with src/feature.js', evidence: { found: ['src/feature.js'], missing: [] }, sessionId: 'supervisor-1', reused: false, compression: { compacted: true }, targetUnchangedDuringCompaction: true }
  const observer = { observe: async (target, observeOptions) => { calls.observe.push({ target, observeOptions }); return typeof observation === 'function' ? observation(target, observeOptions) : observation } }
  const legacyLlm = { stream: async function* (request) { calls.legacyStream.push(request); throw new Error('legacy LLM must never be called by production supervision') } }
  const stateDir = path.join(root, 'state')
  const timers = { setTimeout: () => ({ unref() {} }), clearTimeout() {} }
  const service = createSupervisionService({
    stateDir,
    intakeStore: { listTakeovers: () => [intake] },
    executionStore: { list: () => [record], getById: () => record, getByIssue: () => record, update() { throw new Error('supervisor must not mutate execution') } },
    worktreeStore: { getByIssue: () => worktree },
    nativeServices: { workspaceRegistry: registry },
    supervisionSessions: observer,
    llm: () => legacyLlm,
    config: { enabled: options.enabled !== false, provider: 'local-qwen4', model: 'qwen4-supervision', timeoutMs: 500 },
    timers,
    now: () => Date.parse('2026-12-21T12:00:00.000Z'),
  })
  return { root, targetPath, stateDir, record, intake, worktree, workspace, registry, observer, calls, service, setObservation: value => { observation = value } }
}

test('normal supervision scan uses the read-only native observer and never calls the legacy LLM stream', async t => {
  const f = fixture(t)
  const result = await f.service.scan('manual')
  assert.equal(result.checked.length, 1)
  assert.equal(result.checked[0].status, 'online')
  assert.equal(result.checked[0].native.status, 'deviation')
  assert.deepEqual(result.checked[0].native.findings, ['REQ-001 conflicts with src/feature.js'])
  assert.equal(f.calls.observe.length, 1)
  assert.equal(f.calls.legacyStream.length, 0, 'production scan must not send the same check through llm.stream')
  assert.equal(f.calls.observe[0].target.role, 'executor')
  assert.equal(f.calls.observe[0].target.sessionId, 'exec-session')
  assert.equal(f.calls.observe[0].target.requirement.text, f.intake.bodyExcerpt)
  assert.equal(f.calls.observe[0].target.requirement.source, f.intake.url)
  assert.equal(f.calls.observe[0].target.workspaceId, 'ws-exec')
  assert.equal(f.calls.observe[0].target.path, fs.realpathSync(f.targetPath))
  assert.equal(f.service.store.get(ISSUE_KEY).status, 'online')
})

test('disabled supervision does not observe, prompt or report normal', async t => {
  const f = fixture(t, { enabled: false })
  const result = await f.service.scan('manual')
  assert.equal(result.checked[0].status, 'disabled')
  assert.equal(f.calls.observe.length, 0)
  assert.equal(f.calls.legacyStream.length, 0)
})

test('a per-issue disabled entry skips the native observer after it was switched off', async t => {
  const f = fixture(t)
  await f.service.scan('manual')
  assert.equal(f.calls.observe.length, 1)
  f.service.store.setEnabled(ISSUE_KEY, false)
  f.record.deliveries[0].status = 'observed'
  const result = await f.service.scan('manual')
  assert.deepEqual(result.skipped, [{ issueKey: ISSUE_KEY, reason: 'disabled' }])
  assert.equal(f.service.store.get(ISSUE_KEY).status, 'disabled')
  assert.equal(f.calls.observe.length, 1)
  assert.equal(f.calls.legacyStream.length, 0)
})

test('native timeout records one interruption and retains the reason', async t => {
  const f = fixture(t)
  f.setObservation({ status: 'unavailable', reason: 'supervisor-turn-timeout', sessionId: 'supervisor-1', prompted: true })
  await f.service.scan('manual')
  const entry = f.service.store.get(ISSUE_KEY)
  assert.equal(entry.status, 'unavailable')
  assert.equal(entry.checks.at(-1).error.code, 'timeout')
  assert.ok(entry.checks.at(-1).error.message)
  assert.equal(entry.interruptions.filter(item => item.status === 'open').length, 1)
})

test('unreadable native supervision stays unavailable rather than being projected as normal', async t => {
  const f = fixture(t)
  f.setObservation({ status: 'unreadable', reason: 'required-read-evidence-missing', sessionId: 'supervisor-1', prompted: true })
  const result = await f.service.scan('manual')
  assert.equal(result.checked[0].status, 'unavailable')
  assert.equal(result.checked[0].native.status, 'unreadable')
  assert.equal(result.checked[0].native.reason, 'required-read-evidence-missing')
  assert.equal(f.service.store.get(ISSUE_KEY).status, 'unavailable')
  assert.equal(f.service.store.get(ISSUE_KEY).checks.at(-1).error.code, 'unreadable')
  assert.equal(f.calls.legacyStream.length, 0)
})

test('missing trusted requirement fails conservatively before any native observation', async t => {
  const f = fixture(t)
  f.intake.bodyExcerpt = ''
  const result = await f.service.scan('manual')
  assert.equal(result.checked[0].status, 'unavailable')
  assert.equal(f.calls.observe.length, 0)
  assert.equal(f.calls.legacyStream.length, 0)
  const saved = f.service.store.get(ISSUE_KEY)
  assert.equal(saved.status, 'unavailable')
  assert.equal(saved.checks.at(-1).error.code, 'trusted-target-unavailable')
})

test('a managed worktree registration must not be a symlink, even to the same directory', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive115-link-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const realDir = path.join(root, 'real-worktree')
  const linkedDir = path.join(root, 'linked-worktree')
  fs.mkdirSync(realDir, { recursive: true })
  fs.symlinkSync(realDir, linkedDir, 'dir')
  const record = { issueKey: ISSUE_KEY, repoKey: REPO, number: 22, sessionId: 'exec-session', worktreePath: linkedDir, sessions: [{ workspaceId: 'ws' }] }
  const intake = { repoKey: REPO, number: 22, title: 'Trusted requirement', bodyExcerpt: 'REQ-001 must hold.', bodyTruncated: false }
  const worktree = { repoKey: REPO, number: 22, path: linkedDir }
  const workspace = { id: 'ws', path: realDir, sessionIds: ['exec-session'] }
  const registry = { list: () => [workspace], get: id => id === workspace.id ? workspace : null }
  const built = buildManagedSupervisionTarget({ record, intake, worktree, workspaceRegistry: registry })
  assert.equal(built.error, 'managed-worktree-symlink')
  assert.equal(built.target, null)
})
