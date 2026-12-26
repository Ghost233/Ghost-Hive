import test from 'node:test'
import assert from 'node:assert/strict'
import { collectDiagnostics, createRedactor, renderDiagnosticText } from '../plugin/dsh-ghost-hive/lib/diagnostics.js'

const NOW = '2026-12-22T00:00:00.000Z'
const SECRET = 'probe-SYNTHETIC-secret-0123456789'
const SESSION = '11111111-2222-3333-4444-555555555555'
const WORKTREE = '/Volumes/External/MultiRepo/worktrees/hive-80'
const WORKSPACE = '/Users/someone/PrivateProject'

function space(accountStatus = 'verified') {
  return {
    id: 'space-1', name: 'Demo', multiRepoMode: true,
    coordinationRepo: { workspaceId: 'ws-1', workspacePath: WORKSPACE, remote: { url: 'https://user:pass@github.com/acme/service.git?token=' + SECRET, owner: 'acme', repo: 'service' }, account: { status: accountStatus, login: 'acme', host: 'github.com', reason: accountStatus === 'verified' ? null : '无法读取认证' }, devBranch: { name: 'dev' } },
    businessRepos: [],
  }
}

function execution(overrides = {}) {
  return {
    id: 'execution-1', spaceId: 'space-1', repoKey: 'github.com/acme/service', issueKey: 'github.com/acme/service#22',
    number: 22, sessionId: SESSION, originalSessionId: SESSION, sessions: [{ sessionId: SESSION, reason: 'initial', replaces: null }],
    worktreePath: WORKTREE, status: 'active',
    seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', deliveryId: 'delivery-1' }],
    deliveries: [{ id: 'delivery-1', status: 'observed', error: null }],
    compaction: { count: 0, lastError: null }, lastError: null,
    createdAt: NOW, updatedAt: NOW, ...overrides,
  }
}

function input(overrides = {}) {
  return {
    now: NOW,
    spaces: [space()],
    executions: [execution()],
    worktrees: [{ id: 'worktree-1', repoKey: 'github.com/acme/service', number: 22, path: WORKTREE, repoIdentity: WORKTREE + '/.git', status: 'ready', initialization: { status: 'done' }, lastError: null, updatedAt: NOW }],
    supervision: [{ issueKey: 'github.com/acme/service#22', enabled: true, status: 'online', lastError: null, updatedAt: NOW }],
    native: { available: true, rows: [{ sessionId: SESSION, running: true }], error: null },
    capacity: { available: true, limit: 10, snapshot: { capacity: 10 }, error: null },
    ...overrides,
  }
}

test('aggregates real counts per capability from existing records', () => {
  const snapshot = collectDiagnostics(input())
  assert.equal(snapshot.counts.executions, 1)
  assert.equal(snapshot.counts.heldSeats, 1)
  assert.equal(snapshot.counts.capacityLimit, 10)
  assert.equal(snapshot.counts.nativeSessions, 1)
  assert.equal(snapshot.counts.runningSessions, 1)
  assert.equal(snapshot.counts.repositories, 1)
  assert.equal(snapshot.counts.verifiedAccounts, 1)
  assert.equal(snapshot.counts.supervision, 1)
  assert.equal(snapshot.counts.worktrees, 1)
  assert.equal(snapshot.counts.pendingRecovery, 0)
  assert.deepEqual(snapshot.capabilities.map(item => item.id), ['scheduler', 'native-sessions', 'remote', 'supervision', 'worktrees', 'recovery'])
})

test('an unreadable source stays unknown instead of being reported as zero', () => {
  const snapshot = collectDiagnostics(input({ native: { available: false, rows: [], error: '原生会话服务不可用' } }))
  const native = snapshot.capabilities.find(item => item.id === 'native-sessions')
  const recovery = snapshot.capabilities.find(item => item.id === 'recovery')
  assert.equal(native.status, 'unavailable')
  assert.equal(native.value, null)
  assert.equal(recovery.status, 'unknown')
  assert.equal(recovery.value, null)
  assert.equal(snapshot.counts.nativeSessions, null)
  assert.equal(snapshot.counts.pendingRecovery, null)
  assert.match(snapshot.copyText, /待恢复.*未知|数量未知/)
})

test('unverified remote accounts and missing capacity stay unknown and do not fail other capabilities', () => {
  const snapshot = collectDiagnostics(input({ spaces: [space('unknown')], capacity: { available: false, limit: null, error: '容量服务未接入' } }))
  assert.equal(snapshot.capabilities.find(item => item.id === 'remote').status, 'unknown')
  assert.equal(snapshot.capabilities.find(item => item.id === 'scheduler').status, 'degraded')
  assert.equal(snapshot.capabilities.find(item => item.id === 'scheduler').value, 1)
  assert.equal(snapshot.capabilities.find(item => item.id === 'native-sessions').status, 'ok')
  assert.equal(snapshot.capabilities.find(item => item.id === 'worktrees').status, 'ok')
  assert.ok(snapshot.sources.some(source => source.id === 'capacity' && source.status === 'unknown'))
})

test('pending recovery comes from held seats without a running native session and from unconfirmed deliveries', () => {
  const held = execution({ id: 'execution-2', sessionId: 'other-session', deliveries: [{ id: 'delivery-2', status: 'unknown' }] })
  const snapshot = collectDiagnostics(input({ executions: [held], native: { available: true, rows: [{ sessionId: 'other-session', running: false }], error: null } }))
  assert.equal(snapshot.counts.pendingRecovery, 1)
  assert.equal(snapshot.capabilities.find(item => item.id === 'recovery').status, 'degraded')
  assert.ok(snapshot.recentErrors.some(entry => entry.source.includes('待恢复')))
})

test('synthetic credentials, credential-bearing URLs, home directories, session ids and session text never reach the snapshot or the copied text', () => {
  const synthetic = {
    spaces: [space('unknown')],
    executions: [execution({ lastError: { code: 'AUTH', message: 'auth failed for Bearer ' + SECRET + ' at ' + WORKTREE + ' with ' + SESSION + ' and sk-live-ABCDEFGH12345678' }, deliveries: [{ id: 'delivery-1', status: 'unknown', error: { code: 'X', message: 'url https://alice:' + SECRET + '@github.com/acme/service token=' + SECRET } }] })],
    worktrees: [{ id: 'worktree-1', repoKey: 'github.com/acme/service', number: 22, path: WORKTREE, repoIdentity: WORKTREE + '/.git', status: 'failed', initialization: { status: 'failed', lastOutput: 'hook printed ' + SECRET + ' from ' + WORKTREE }, lastError: { message: 'failed in ' + WORKTREE }, updatedAt: NOW }],
    supervision: [{ issueKey: 'github.com/acme/service#22', enabled: true, status: 'unavailable', lastError: { code: 'RATE_LIMIT', message: 'provider said ' + SECRET }, updatedAt: NOW }],
    native: { available: true, rows: [{ sessionId: SESSION, running: false }], error: null },
    sourceErrors: [{ source: 'spaces.json', message: 'cannot read ' + WORKSPACE + ' with ' + SECRET }],
  }
  const snapshot = collectDiagnostics(synthetic)
  const serialized = JSON.stringify(snapshot)
  const copied = snapshot.copyText
  for (const value of [SECRET, 'sk-live-ABCDEFGH12345678', WORKTREE, WORKSPACE, SESSION, 'alice:', 'Bearer ' + SECRET]) {
    assert.equal(serialized.includes(value), false, 'snapshot leaks ' + value)
    assert.equal(copied.includes(value), false, 'copy leaks ' + value)
  }
  assert.match(copied, /UNCLASSIFIED/)
  assert.match(copied, /未分类错误/)
})

test('an unknown error code is classified, never echoed', () => {
  const unknownCode = 'PRIVATE_CODE_' + SECRET
  const snapshot = collectDiagnostics(input({ executions: [execution({ lastError: { code: unknownCode, message: 'raw ' + SECRET } })] }))
  assert.equal(JSON.stringify(snapshot).includes(unknownCode), false)
  assert.equal(snapshot.copyText.includes(unknownCode), false)
  assert.ok(snapshot.recentErrors.some(entry => entry.code === 'UNCLASSIFIED'))
})

test('a no-prefix sensitive value in any raw field is never projected', () => {
  const opaque = 'Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0Lm'
  const snapshot = collectDiagnostics(input({
    executions: [execution({ lastError: { code: opaque, message: 'opaque ' + opaque } })],
    supervision: [{ issueKey: 'github.com/acme/service#9', enabled: true, status: 'unavailable', lastError: { code: opaque, message: opaque }, updatedAt: NOW }],
    worktrees: [{ id: 'w', repoKey: 'github.com/acme/service', number: 9, path: WORKTREE, repoIdentity: WORKTREE + '/.git', status: 'failed', initialization: { status: 'failed', lastOutput: opaque }, lastError: { message: opaque }, updatedAt: NOW }],
    sourceErrors: [{ source: 'spaces', message: opaque + ' at ' + WORKSPACE }],
  }))
  assert.equal(JSON.stringify(snapshot).includes(opaque), false)
  assert.equal(snapshot.copyText.includes(opaque), false)
})

test('native rows with missing fields are counted without inventing values', () => {
  const snapshot = collectDiagnostics(input({ native: { available: true, rows: [{}], error: null } }))
  assert.equal(snapshot.counts.nativeSessions, 1)
  assert.equal(snapshot.counts.runningSessions, null)
  assert.equal(snapshot.counts.pendingRecovery, null)
  assert.equal(snapshot.capabilities.find(item => item.id === 'native-sessions').status, 'unknown')
})

test('a native read failure keeps every dependent number unknown', () => {
  const snapshot = collectDiagnostics(input({ native: { available: true, rows: [], error: 'permission denied at ' + WORKSPACE } }))
  assert.equal(snapshot.counts.nativeSessions, null)
  assert.equal(snapshot.counts.pendingRecovery, null)
  assert.equal(snapshot.capabilities.find(item => item.id === 'native-sessions').status, 'unavailable')
  assert.equal(snapshot.copyText.includes(WORKSPACE), false)
})

test('failed durable sources do not report zero or export raw source labels', () => {
  const sourceErrors = ['spaces', 'executions', 'worktrees', 'supervision', 'INTERNAL_PERSONAL_NAME'].map(source => ({ source }))
  const snapshot = collectDiagnostics(input({ sourceErrors }))
  for (const id of ['remote', 'scheduler', 'recovery', 'worktrees', 'supervision']) {
    const item = snapshot.capabilities.find(entry => entry.id === id)
    assert.equal(item.status, 'unknown')
    assert.equal(item.value, null)
  }
  assert.equal(snapshot.counts.worktrees, null)
  assert.equal(snapshot.counts.heldSeats, null)
  assert.equal(snapshot.counts.pendingRecovery, null)
  assert.equal(JSON.stringify(snapshot).includes('INTERNAL_PERSONAL_NAME'), false)
})

test('redactor removes generic tokens, paths and private URL paths even when they were not declared', () => {
  const redact = createRedactor()
  const output = redact('token=ghp_ABCDEFGH12345678 path /Users/name/project/sub error Bearer abcdefgh12345678')
  assert.equal(output.includes('ghp_ABCDEFGH12345678'), false)
  assert.equal(output.includes('/Users/name/project/sub'), false)
  assert.equal(output.includes('abcdefgh12345678'), false)
  const unknownVendor = redact('provider rejected hive-SYNTHETIC-0123456789abcdef')
  assert.equal(unknownVendor.includes('hive-SYNTHETIC-0123456789abcdef'), false)
  const privateUrl = redact('see https://example.com/Users/name/private/report?token=abcdef for details')
  assert.equal(privateUrl.includes('/Users/name/private/report'), false)
  assert.equal(privateUrl.includes('abcdef'), false)
  assert.match(privateUrl, /https:\/\/example\.com\/<路径>/)
})

test('the log and the error list are bounded and the copied text stays bounded', () => {
  const executions = Array.from({ length: 80 }, (_value, index) => execution({ id: 'execution-' + index, issueKey: 'github.com/acme/service#' + (100 + index), number: 100 + index, lastError: 'boom ' + index }))
  const snapshot = collectDiagnostics(input({ executions }))
  assert.ok(snapshot.log.length <= 50)
  assert.ok(snapshot.recentErrors.length <= 20)
  assert.ok(snapshot.copyText.length <= 8192)
})

test('rendering a snapshot is deterministic and keeps impact and suggestion text', () => {
  const snapshot = collectDiagnostics(input({ capacity: { available: false, limit: null, error: '容量服务未接入' } }))
  assert.equal(renderDiagnosticText(snapshot), snapshot.copyText)
  assert.match(snapshot.copyText, /影响：/)
})
