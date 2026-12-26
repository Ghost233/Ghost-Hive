import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openIntegrationMergeStore } from '../plugin/dsh-ghost-hive/lib/integration-merge-store.js'
import { openIntegrationSettleStore, IntegrationSettleStoreError } from '../plugin/dsh-ghost-hive/lib/integration-settle-store.js'
import { openDownstreamReworkStore } from '../plugin/dsh-ghost-hive/lib/downstream-rework-store.js'
import { settleIntegrationMerge, integrationSettleGate, IntegrationSettleError } from '../plugin/dsh-ghost-hive/lib/integration-settle.js'

const execFileAsync = promisify(execFile)

const SHA = index => String(index).padStart(40, '0')

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-settle-'))
}

async function makeWorkspace(root) {
  const dir = path.join(root, 'checkout')
  fs.mkdirSync(dir, { recursive: true })
  await execFileAsync('git', ['init', '-b', 'main', dir])
  await git(dir, ['config', 'user.email', 'hive@example.test'])
  await git(dir, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'initial'])
  await git(dir, ['remote', 'add', 'origin', 'https://github.com/acme-org/service.git'])
  return fs.realpathSync(dir)
}

function makeSpace(workspacePath) {
  return {
    id: 'space-1',
    name: 'Alpha 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1',
      workspaceTitle: 'checkout',
      workspacePath,
      repoName: 'service',
      displayName: 'service',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    },
  }
}

function makeIntake(overrides = {}) {
  return {
    repoKey: 'github.com/acme-org/service',
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number: 21,
    parentKey: 'github.com/acme-org/service#14',
    ...overrides,
  }
}

/** Stub of the trusted parent/child ledger (#19/#28 intake store): records keyed by repoKey+number. */
function makeIntakeLedger(entries = {}) {
  return {
    getTakeover({ repoKey, number }) {
      const record = entries[`${repoKey}#${number}`]
      return record ? structuredClone(record) : undefined
    },
  }
}

function trustedRecord(overrides = {}) {
  return {
    spaceId: 'space-1',
    repoKey: 'github.com/acme-org/service',
    number: 21,
    parentKey: 'github.com/acme-org/service#14',
    takeover: { state: 'taken-over' },
    ...overrides,
  }
}

/** Default trusted root (#14) with a plan covering the fixture children. */
function rootRecord(overrides = {}) {
  return {
    spaceId: 'space-1',
    repoKey: 'github.com/acme-org/service',
    number: 14,
    parentKey: null,
    takeover: { state: 'taken-over' },
    plan: {
      version: 1,
      items: [
        { key: 'github.com/acme-org/service#14', role: 'root', included: true },
        { key: 'github.com/acme-org/service#21', role: 'child', included: true },
        { key: 'github.com/acme-org/service#22', role: 'child', included: true },
        { key: 'github.com/acme-org/other#14', role: 'child', included: true },
      ],
    },
    ...overrides,
  }
}

/** Iteration store stub: every iteration belongs to the service#14 main identity. */
function makeIterationLedger() {
  return {
    getById(id) {
      if (id !== 'iteration-1') return undefined
      return { id, mainKey: 'github.com/acme-org/service', mainNumber: 14 }
    },
  }
}

function registerMerged(mergeStore, input = {}) {
  const { record } = mergeStore.register({
    spaceId: 'space-1',
    issueKey: 'github.com/acme-org/service#21',
    repoKey: 'github.com/acme-org/service',
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number: 21,
    executionId: 'execution-1',
    reviewId: 'review-1',
    iterationId: 'iteration-1',
    executionPrId: 'execution-pr-1',
    worktreePath: '/tmp/worktree',
    branch: 'hive/21',
    baseBranch: 'hive/main-14',
    candidateCommit: SHA(2),
    pr: { number: 101, url: 'https://github.com/acme-org/service/pull/101' },
    ...input,
  })
  return mergeStore.update(record.id, next => {
    next.expectedBaseTip = SHA(1)
    next.expectedChecks = { rerun: [], reused: [{ command: 'true', source: 'review', reason: 'fixture' }], affectedBy: [], affectedFiles: ['module.js'] }
    next.status = 'merged'
    next.merge = {
      commit: SHA(3),
      baseTipBefore: SHA(1),
      baseTipAfter: SHA(3),
      method: 'merge',
      mergedAt: new Date().toISOString(),
      readBackAt: new Date().toISOString(),
    }
    next.checks = { rerun: [], reused: [{ command: 'true', source: 'review', reason: 'fixture' }], affectedBy: [], affectedFiles: ['module.js'] }
    next.prMerge = null
  })
}

function makeAdapter(overrides = {}) {
  const calls = { close: [], reads: 0 }
  const state = { issueState: 'open', issueClosedAt: null, eventId: 100, events: [], ...overrides.state }
  const nextEventId = () => String(state.eventId += 1)
  const adapter = {
    calls,
    async authenticate() { calls.reads += 1; return { login: 'alice' } },
    async readPr() {
      calls.reads += 1
      return {
        number: 101, merged: true, mergeCommitSha: SHA(3),
        base: { owner: 'acme-org', repo: 'service' }, baseRefName: 'hive/main-14',
        head: { owner: 'acme-org', repo: 'service' }, headRefName: 'hive/21', headSha: SHA(2),
        ...overrides.pr,
      }
    },
    async readIntegrationState() {
      calls.reads += 1
      return {
        tip: SHA(4), containsMerge: true, parents: [SHA(1), SHA(2)],
        affectedPaths: [{ path: 'module.js', prevPath: null, status: 'modified' }],
        revertedPaths: [], modifiedPaths: [],
        ...overrides.integrationState,
      }
    },
    async readIssue({ number }) {
      calls.reads += 1
      if (overrides.issueError) throw overrides.issueError
      return { number, state: state.issueState, closedAt: state.issueClosedAt, url: `https://github.com/acme-org/service/issues/${number}`, isPullRequest: false }
    },
    async readIssueEvents() {
      calls.reads += 1
      if (overrides.eventsError && calls.close.length > 0) throw overrides.eventsError
      return structuredClone(state.events).map(entry => ({ ...entry, id: String(entry.id) }))
    },
    async closeIssue({ number }) {
      calls.close.push(number)
      if (overrides.closeError) throw overrides.closeError
      // A caller-supplied reply models a reply that does NOT reflect reality; state stays open.
      if (overrides.closeReply) return overrides.closeReply
      state.issueState = 'closed'
      state.issueClosedAt = '2026-12-22T04:00:00.000Z'
      state.events.push({ id: nextEventId(), event: 'closed', actor: 'alice', at: state.issueClosedAt })
      return { number, state: 'closed', closedAt: state.issueClosedAt }
    },
  }
  return adapter
}

async function makeScene(t, ledgerEntries) {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const workspacePath = await makeWorkspace(root)
  const mergeStore = openIntegrationMergeStore(path.join(root, 'merges.json'))
  const settleStore = openIntegrationSettleStore(path.join(root, 'settles.json'))
  const iterationStore = makeIterationLedger()
  const intakeStore = makeIntakeLedger(ledgerEntries ?? {
    'github.com/acme-org/service#21': trustedRecord(),
    'github.com/acme-org/service#14': rootRecord(),
  })
  return { root, workspacePath, mergeStore, settleStore, intakeStore, iterationStore, space: makeSpace(workspacePath), intake: makeIntake() }
}

function settleCall(scene, overrides = {}) {
  const merged = overrides.merged ?? registerMerged(scene.mergeStore, overrides.mergeInput)
  return {
    merged,
    run: adapter => settleIntegrationMerge({
      space: scene.space,
      intake: overrides.intake ?? scene.intake,
      intakeStore: scene.intakeStore,
      iterationStore: scene.iterationStore,
      mergeStore: scene.mergeStore,
      settleStore: scene.settleStore,
      settleAdapter: adapter,
      mergeRecordId: overrides.mergeRecordId ?? merged.id,
      reworkStore: overrides.reworkStore ?? null,
      exec: execFileAsync,
      env: process.env,
      beforeClose: overrides.beforeClose ?? null,
    }),
  }
}

test('store: register/update/persist round-trip, string watermark and one-settle-per-merge uniqueness', () => {
  const root = tempDir()
  const store = openIntegrationSettleStore(path.join(root, 'settles.json'))
  const first = store.register({
    spaceId: 'space-1', issueKey: 'github.com/acme-org/service#21', repoKey: 'github.com/acme-org/service', number: 21,
    integrationMergeId: 'merge-1', iterationId: 'iteration-1', executionPrId: 'execution-pr-1',
    candidateCommit: SHA(2), mergeCommit: SHA(3), branch: 'hive/main-14', eventWatermark: '7',
  })
  assert.equal(first.created, true)
  assert.equal(first.record.eventWatermark, '7')
  const dup = store.register({ ...first.record, integrationMergeId: 'merge-1' })
  assert.equal(dup.created, false)
  const updated = store.update(first.record.id, next => {
    next.status = 'closed'
    next.close = { state: 'closed', closedAt: '2026-12-22T04:00:00.000Z', readBackAt: '2026-12-22T04:00:01.000Z', eventId: '9', actor: 'alice' }
  })
  assert.equal(updated.close.eventId, '9')
  const reopened = openIntegrationSettleStore(path.join(root, 'settles.json'))
  assert.equal(reopened.findByMerge('merge-1').close.actor, 'alice')
  assert.throws(() => store.remove(first.record.id), error => error instanceof IntegrationSettleStoreError && error.code === 'SETTLE_NOT_PENDING')
  fs.rmSync(root, { recursive: true, force: true })
})

test('settle: verified receipts + attributable close event settle the sub-issue with the event receipt', async t => {
  const scene = await makeScene(t)
  const { run } = settleCall(scene)
  const adapter = makeAdapter({ state: { events: [{ id: '1', event: 'labeled', actor: 'alice', at: '2026-12-21T00:00:00Z' }] } })
  const result = await run(adapter)
  assert.equal(result.closed, true)
  assert.equal(result.record.status, 'closed')
  assert.equal(result.record.close.eventId, '101')
  assert.equal(result.record.close.actor, 'alice')
  assert.equal(result.record.eventWatermark, '1')
  assert.deepEqual(adapter.calls.close, [21])
  const reloaded = openIntegrationSettleStore(path.join(scene.root, 'settles.json'))
  assert.equal(reloaded.findByMerge(result.record.integrationMergeId).status, 'closed')
})

test('#216 integration: real merge success waits for its archived receipt, then closes once without replaying merge', async t => {
  const scene = await makeScene(t)
  let receiptReady = false
  const { run, merged } = settleCall(scene, { beforeClose: async () => receiptReady ? { allow: true } : { allow: false, reason: 'DELIVERY_RECEIPT_REQUIRED', gap: '回执待补。', readiness: { ready: false } } })
  const adapter = makeAdapter({ state: { events: [{ id: '1', event: 'labeled', actor: 'alice', at: '2026-12-21T00:00:00Z' }] } })
  const pending = await run(adapter)
  assert.equal(pending.held, true); assert.equal(pending.settled, false); assert.equal(pending.closed, false)
  assert.equal(pending.reason, 'DELIVERY_RECEIPT_REQUIRED'); assert.equal(pending.archivePending, undefined)
  assert.equal(pending.record.id, merged.id); assert.equal(pending.record.status, 'merged')
  assert.deepEqual(adapter.calls.close, [])
  assert.equal(scene.settleStore.findByMerge(merged.id), undefined)
  receiptReady = true
  const resumed = await run(adapter)
  assert.equal(resumed.closed, true); assert.equal(resumed.record.status, 'closed')
  assert.deepEqual(adapter.calls.close, [21])
})

test('settle: trusted ledger decides main vs sub — same number in another repo is a sub-issue', async t => {
  const scene = await makeScene(t, {
    'github.com/acme-org/other#14': trustedRecord({ repoKey: 'github.com/acme-org/other', number: 14, parentKey: 'github.com/acme-org/service#14' }),
    'github.com/acme-org/service#14': rootRecord(),
  })
  scene.space.repo = {
    ...scene.space.repo,
    workspacePath: scene.workspacePath,
    remote: { name: 'origin', url: 'https://github.com/acme-org/other.git', host: 'github.com', owner: 'acme-org', repo: 'other' },
  }
  await git(scene.workspacePath, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/other.git'])
  const otherIntake = makeIntake({ repoKey: 'github.com/acme-org/other', owner: 'acme-org', repo: 'other', number: 14, parentKey: 'github.com/acme-org/service#14' })
  const merged = registerMerged(scene.mergeStore, {
    issueKey: 'github.com/acme-org/other#14', repoKey: 'github.com/acme-org/other', owner: 'acme-org', repo: 'other', number: 14,
    branch: 'hive/14',
  })
  const adapter = makeAdapter({
    pr: {
      base: { owner: 'acme-org', repo: 'other' }, baseRefName: 'hive/main-14',
      head: { owner: 'acme-org', repo: 'other' }, headRefName: 'hive/14', headSha: SHA(2),
    },
  })
  const result = await settleIntegrationMerge({
    space: scene.space, intake: otherIntake, intakeStore: scene.intakeStore, iterationStore: scene.iterationStore,
    mergeStore: scene.mergeStore, settleStore: scene.settleStore, settleAdapter: adapter,
    mergeRecordId: merged.id, exec: execFileAsync, env: process.env,
  })
  assert.equal(result.closed, true)
  assert.deepEqual(adapter.calls.close, [14])
})

test('settle: missing, cancelled and drifted scope refuse with zero remote calls', async t => {
  const scene = await makeScene(t, {}) // empty ledger
  const adapter = makeAdapter()
  await assert.rejects(settleCall(scene).run(adapter), error => error instanceof IntegrationSettleError && error.code === 'SCOPE_NOT_TRUSTED')
  const cancelled = await makeScene(t, { 'github.com/acme-org/service#21': trustedRecord({ takeover: { state: 'cancelled' } }) })
  await assert.rejects(settleCall(cancelled).run(makeAdapter()), error => error instanceof IntegrationSettleError && error.code === 'SCOPE_CANCELLED')
  // #28 shape: takeover stays taken-over alongside scope.state='cancelled'
  const cancelled28 = await makeScene(t, {
    'github.com/acme-org/service#21': trustedRecord({ scope: { state: 'cancelled' } }),
    'github.com/acme-org/service#14': rootRecord(),
  })
  await assert.rejects(settleCall(cancelled28).run(makeAdapter()), error => error instanceof IntegrationSettleError && error.code === 'SCOPE_CANCELLED')
  const drifted = await makeScene(t, { 'github.com/acme-org/service#21': trustedRecord() })
  await assert.rejects(settleIntegrationMerge({
    space: drifted.space, intake: makeIntake({ parentKey: null }), intakeStore: drifted.intakeStore, iterationStore: drifted.iterationStore,
    mergeStore: drifted.mergeStore, settleStore: drifted.settleStore, settleAdapter: makeAdapter(),
    mergeRecordId: 'unused', exec: execFileAsync, env: process.env,
  }), error => error instanceof IntegrationSettleError && error.code === 'SCOPE_DRIFT')
  const mainScene = await makeScene(t, { 'github.com/acme-org/service#14': trustedRecord({ number: 14, parentKey: null }) })
  await assert.rejects(settleIntegrationMerge({
    space: mainScene.space, intake: makeIntake({ number: 14, parentKey: null }), intakeStore: mainScene.intakeStore, iterationStore: mainScene.iterationStore,
    mergeStore: mainScene.mergeStore, settleStore: mainScene.settleStore, settleAdapter: makeAdapter(),
    mergeRecordId: 'unused', exec: execFileAsync, env: process.env,
  }), error => error instanceof IntegrationSettleError && error.code === 'NOT_A_SUBISSUE')
  assert.equal(adapter.calls.reads, 0)
  assert.deepEqual(adapter.calls.close, [])
})

test('settle: root-plan applicability and root identity refuse with zero writes (#28 multi-iteration shapes)', async t => {
  // plan item cancelled
  const cancelledItem = await makeScene(t, {
    'github.com/acme-org/service#21': trustedRecord(),
    'github.com/acme-org/service#14': rootRecord({
      plan: { version: 1, items: [{ key: 'github.com/acme-org/service#14', role: 'root', included: true }, { key: 'github.com/acme-org/service#21', role: 'child', included: true, cancelled: true }] },
    }),
  })
  await assert.rejects(settleCall(cancelledItem).run(makeAdapter()), error => error instanceof IntegrationSettleError && error.code === 'SCOPE_CANCELLED')
  // plan item included=false
  const excludedItem = await makeScene(t, {
    'github.com/acme-org/service#21': trustedRecord(),
    'github.com/acme-org/service#14': rootRecord({
      plan: { version: 1, items: [{ key: 'github.com/acme-org/service#14', role: 'root', included: true }, { key: 'github.com/acme-org/service#21', role: 'child', included: false }] },
    }),
  })
  await assert.rejects(settleCall(excludedItem).run(makeAdapter()), error => error instanceof IntegrationSettleError && error.code === 'SCOPE_CANCELLED')
  // not in the applicable root plan at all
  const outOfPlan = await makeScene(t, {
    'github.com/acme-org/service#21': trustedRecord(),
    'github.com/acme-org/service#14': rootRecord({ plan: { version: 1, items: [{ key: 'github.com/acme-org/service#14', role: 'root', included: true }] } }),
  })
  await assert.rejects(settleCall(outOfPlan).run(makeAdapter()), error => error instanceof IntegrationSettleError && error.code === 'SCOPE_OUT_OF_PLAN')
  // parent has no trusted root record
  const rootUnknown = await makeScene(t, { 'github.com/acme-org/service#21': trustedRecord() })
  await assert.rejects(settleCall(rootUnknown).run(makeAdapter()), error => error instanceof IntegrationSettleError && error.code === 'SCOPE_ROOT_UNKNOWN')
  // parent points at ANOTHER main than the merge registration's iteration root
  const rootMismatch = await makeScene(t, {
    'github.com/acme-org/service#21': trustedRecord({ parentKey: 'github.com/acme-org/other#20' }),
    'github.com/acme-org/other#20': trustedRecord({ repoKey: 'github.com/acme-org/other', number: 20, parentKey: null }),
  })
  await assert.rejects(
    settleCall(rootMismatch, { intake: makeIntake({ parentKey: 'github.com/acme-org/other#20' }) }).run(makeAdapter()),
    error => error instanceof IntegrationSettleError && error.code === 'SCOPE_ROOT_MISMATCH')
})

test('settle: the main issue itself is unreachable even with a matching merge record', async t => {
  const scene = await makeScene(t, { 'github.com/acme-org/service#14': trustedRecord({ number: 14, parentKey: 'github.com/acme-org/service#14' }) })
  const merged = registerMerged(scene.mergeStore, { issueKey: 'github.com/acme-org/service#14', number: 14 })
  const adapter = makeAdapter()
  await assert.rejects(settleIntegrationMerge({
    space: scene.space, intake: makeIntake({ number: 14, parentKey: 'github.com/acme-org/service#14' }), intakeStore: scene.intakeStore,
    iterationStore: scene.iterationStore, mergeStore: scene.mergeStore, settleStore: scene.settleStore, settleAdapter: adapter,
    mergeRecordId: merged.id, exec: execFileAsync, env: process.env,
  }), error => error instanceof IntegrationSettleError && error.code === 'MAIN_ISSUE_NOT_CLOSEABLE')
  assert.equal(adapter.calls.reads, 0)
  assert.deepEqual(adapter.calls.close, [])
})

test('settle: not-merged, identity mismatch, empty integration result and PR-typed issue refuse before any write', async t => {
  const scene = await makeScene(t)
  const adapter = makeAdapter()
  await assert.rejects(settleCall(scene, { mergeRecordId: 'missing' }).run(adapter), error => error instanceof IntegrationSettleError && error.code === 'MERGE_RECORD_NOT_FOUND')
  const pending = registerMerged(scene.mergeStore)
  const markedPending = scene.mergeStore.update(pending.id, next => { next.status = 'pending-verification'; next.merge = null; next.checks = null })
  await assert.rejects(settleCall(scene, { mergeRecordId: markedPending.id, merged: markedPending }).run(adapter), error => error instanceof IntegrationSettleError && error.code === 'NOT_MERGED')
  const merged = registerMerged(scene.mergeStore)
  await assert.rejects(settleCall(scene, { merged, intake: makeIntake({ number: 22 }) }).run(adapter), error => error instanceof IntegrationSettleError && error.code === 'SCOPE_NOT_TRUSTED')
  const empty = await makeScene(t)
  await assert.rejects(settleCall(empty).run(makeAdapter({ integrationState: { affectedPaths: [] } })), error => error instanceof IntegrationSettleError && error.code === 'INTEGRATION_RESULT_EMPTY')
  const prTyped = await makeScene(t)
  const prError = Object.assign(new Error('#21 是 PR'), { code: 'ISSUE_IS_PULL_REQUEST' })
  await assert.rejects(settleCall(prTyped).run(makeAdapter({ issueError: prError })), error => error instanceof IntegrationSettleError && error.code === 'ISSUE_IS_PULL_REQUEST')
  assert.equal(adapter.calls.close.length, 0)
})

test('settle: rewritten branch, full revert and in-scope drift refuse with close-flavored codes', async t => {
  const scene = await makeScene(t)
  const rewritten = registerMerged(scene.mergeStore)
  await assert.rejects(settleCall(scene, { merged: rewritten }).run(makeAdapter({ integrationState: { containsMerge: false, parents: [], affectedPaths: [] } })),
    error => error instanceof IntegrationSettleError && error.code === 'INTEGRATION_REWRITTEN')
  const revertedScene = await makeScene(t)
  await assert.rejects(settleCall(revertedScene).run(makeAdapter({ integrationState: { revertedPaths: ['module.js'] } })),
    error => error instanceof IntegrationSettleError && error.code === 'INTEGRATION_REVERTED')
  const modifiedScene = await makeScene(t)
  await assert.rejects(settleCall(modifiedScene).run(makeAdapter({ integrationState: { modifiedPaths: ['module.js'] } })),
    error => error instanceof IntegrationSettleError && error.code === 'INTEGRATION_MODIFIED')
  assert.equal(scene.settleStore.list().length, 0)
})

test('settle: fresh PR truth is verified — wrong base repo, base branch, head branch or candidate SHA refuses', async t => {
  const cases = [
    ['PR_RECEIPT_MISMATCH', { pr: { base: { owner: 'evil', repo: 'service' } } }],
    ['PR_RECEIPT_MISMATCH', { pr: { baseRefName: 'main' } }],
    ['PR_RECEIPT_MISMATCH', { pr: { headRefName: 'hive/other', headSha: SHA(2) } }],
    ['PR_RECEIPT_MISMATCH', { pr: { headSha: SHA(9) } }],
    ['MERGE_RECEIPT_LOST', { pr: { merged: false } }],
    ['MERGE_RECEIPT_LOST', { pr: { mergeCommitSha: SHA(9) } }],
  ]
  for (const [code, override] of cases) {
    const scene = await makeScene(t)
    await assert.rejects(settleCall(scene).run(makeAdapter(override)), error => error instanceof IntegrationSettleError && error.code === code)
    assert.equal(scene.settleStore.list().length, 0)
  }
})

test('settle: close failure is recorded as a close failure and stays pending (no receipt, no settle)', async t => {
  const scene = await makeScene(t)
  const failing = makeAdapter({ closeError: Object.assign(new Error('gh: boom'), { code: 'CLOSE_UNKNOWN', phase: 'close' }) })
  await assert.rejects(settleCall(scene).run(failing), error => error instanceof IntegrationSettleError && error.code === 'CLOSE_UNVERIFIED')
  const merged = registerMerged(scene.mergeStore)
  const pending = scene.settleStore.findByMerge(merged.id)
  assert.equal(pending.status, 'pending-verification')
  assert.equal(pending.lastError.code, 'CLOSE_UNKNOWN')
  assert.equal(pending.lastWritePhase, 'close')
  assert.equal(pending.lastCloseReceipt, null)
  assert.match(pending.lastError.message, /关单结果未知/)
})

test('settle: saved write receipt + momentarily unreadable events — pending, then read-only retry settles', async t => {
  const scene = await makeScene(t)
  const eventsDown = Object.assign(new Error('gh: HTTP 500'), { code: 'ISSUE_EVENTS_UNREADABLE' })
  const first = makeAdapter({ eventsError: eventsDown })
  await assert.rejects(settleCall(scene).run(first), error => error instanceof IntegrationSettleError && error.code === 'CLOSE_EVENTS_UNREADABLE')
  const merged = registerMerged(scene.mergeStore)
  const pending = scene.settleStore.findByMerge(merged.id)
  assert.equal(pending.status, 'pending-verification')
  assert.equal(pending.lastCloseReceipt.number, 21)
  assert.equal(pending.lastCloseReceipt.state, 'closed')
  assert.equal(typeof pending.lastCloseReceipt.closedAt, 'string')
  assert.equal(pending.lastError.code, 'CLOSE_EVENTS_UNREADABLE')
  assert.deepEqual(first.calls.close, [21])
  // events come back: the saved receipt + the matching latest close event settle read-only.
  const recovering = makeAdapter({ state: { issueState: 'closed', issueClosedAt: '2026-12-22T04:00:00.000Z', events: [{ id: '101', event: 'closed', actor: 'alice', at: '2026-12-22T04:00:00.000Z' }] } })
  const result = await settleCall(scene, { merged }).run(recovering)
  assert.equal(result.closed, true)
  assert.equal(result.record.close.eventId, '101')
  assert.deepEqual(recovering.calls.close, [])
})

test('settle: a same-account MANUAL close with no saved write receipt is never impersonated (lead repro)', async t => {
  const scene = await makeScene(t)
  const failing = makeAdapter({ closeError: Object.assign(new Error('gh: boom'), { code: 'CLOSE_UNKNOWN', phase: 'close' }) })
  await assert.rejects(settleCall(scene).run(failing), error => error instanceof IntegrationSettleError && error.code === 'CLOSE_UNVERIFIED')
  const merged = registerMerged(scene.mergeStore)
  // The SAME bound account closed it exactly once by hand — still not the Hive receipt.
  const manual = makeAdapter({ state: { issueState: 'closed', issueClosedAt: '2026-12-22T04:06:00.000Z', events: [{ id: '500', event: 'closed', actor: 'alice', at: '2026-12-22T04:06:00.000Z' }] } })
  await assert.rejects(settleCall(scene, { merged }).run(manual), error => error instanceof IntegrationSettleError && error.code === 'CLOSE_ATTRIBUTION_UNKNOWN')
  const pending = scene.settleStore.findByMerge(merged.id)
  assert.equal(pending.status, 'pending-verification')
  assert.match(pending.lastError.message, /没有已保存的成功写回执/)
  assert.deepEqual(manual.calls.close, [])
})

test('settle: a human closure by another account stays unattributed', async t => {
  const scene = await makeScene(t)
  const failing = makeAdapter({ closeError: Object.assign(new Error('gh: boom'), { code: 'CLOSE_UNKNOWN', phase: 'close' }) })
  await assert.rejects(settleCall(scene).run(failing), error => error instanceof IntegrationSettleError && error.code === 'CLOSE_UNVERIFIED')
  const merged = registerMerged(scene.mergeStore)
  const humanClosed = makeAdapter({ state: { issueState: 'closed', issueClosedAt: '2026-12-22T04:06:00.000Z', events: [{ id: '500', event: 'closed', actor: 'mallory', at: '2026-12-22T04:06:00.000Z' }] } })
  await assert.rejects(settleCall(scene, { merged }).run(humanClosed), error => error instanceof IntegrationSettleError && error.code === 'CLOSE_ATTRIBUTION_UNKNOWN')
  const pending = scene.settleStore.findByMerge(merged.id)
  assert.equal(pending.status, 'pending-verification')
  assert.match(pending.lastError.message, /来源待核实/)
  assert.deepEqual(humanClosed.calls.close, [])
})

test('settle: close/reopen/close by others with a saved receipt still never settles', async t => {
  const scene = await makeScene(t)
  const eventsDown = Object.assign(new Error('gh: HTTP 500'), { code: 'ISSUE_EVENTS_UNREADABLE' })
  await assert.rejects(settleCall(scene).run(makeAdapter({ eventsError: eventsDown })), error => error instanceof IntegrationSettleError && error.code === 'CLOSE_EVENTS_UNREADABLE')
  const merged = registerMerged(scene.mergeStore)
  const messy = makeAdapter({
    state: {
      issueState: 'closed', issueClosedAt: '2026-12-22T04:07:00.000Z',
      events: [
        { id: '300', event: 'closed', actor: 'mallory', at: '2026-12-22T04:06:00.000Z' },
        { id: '301', event: 'reopened', actor: 'mallory', at: '2026-12-22T04:06:30.000Z' },
        { id: '302', event: 'closed', actor: 'alice', at: '2026-12-22T04:07:00.000Z' },
      ],
    },
  })
  await assert.rejects(settleCall(scene, { merged }).run(messy), error => error instanceof IntegrationSettleError && error.code === 'CLOSE_ATTRIBUTION_UNKNOWN')
  assert.deepEqual(messy.calls.close, [])
})

test('settle: a paginated event stream missing the watermark page is incomplete — never settles, never re-sends', async t => {
  const scene = await makeScene(t)
  const eventsDown = Object.assign(new Error('gh: HTTP 500'), { code: 'ISSUE_EVENTS_UNREADABLE' })
  // Pre-write stream holds a watermark event ('50'); the paginated retry loses its page.
  await assert.rejects(
    settleCall(scene).run(makeAdapter({ eventsError: eventsDown, state: { events: [{ id: '50', event: 'labeled', actor: 'alice', at: '2026-12-21T00:00:00Z' }] } })),
    error => error instanceof IntegrationSettleError && error.code === 'CLOSE_EVENTS_UNREADABLE')
  const merged = registerMerged(scene.mergeStore)
  const pending = scene.settleStore.findByMerge(merged.id)
  assert.equal(pending.eventWatermark, '50')
  // The stream lost the page holding the pre-write watermark event: completeness check fires.
  const hole = makeAdapter({
    state: {
      issueState: 'closed', issueClosedAt: '2026-12-22T04:00:00.000Z',
      events: [{ id: '101', event: 'closed', actor: 'alice', at: '2026-12-22T04:00:00.000Z' }],
    },
  })
  await assert.rejects(settleCall(scene, { merged }).run(hole), error => error instanceof IntegrationSettleError && error.code === 'ISSUE_EVENTS_INCOMPLETE')
  const after = scene.settleStore.findByMerge(merged.id)
  assert.equal(after.status, 'pending-verification')
  assert.equal(after.lastError.code, 'ISSUE_EVENTS_INCOMPLETE')
  assert.deepEqual(hole.calls.close, [])
})

test('settle: a close reply that does not read back closed stays pending and never re-closes on retry', async t => {
  const scene = await makeScene(t)
  const lying = makeAdapter({ closeReply: { number: 21, state: 'closed', closedAt: '2026-12-22T04:00:00.000Z' } })
  await assert.rejects(settleCall(scene).run(lying), error => error instanceof IntegrationSettleError && error.code === 'CLOSE_UNVERIFIED')
  const merged = registerMerged(scene.mergeStore)
  assert.equal(scene.settleStore.findByMerge(merged.id).status, 'pending-verification')
  const stillOpen = makeAdapter()
  await assert.rejects(settleCall(scene, { merged }).run(stillOpen), error => error instanceof IntegrationSettleError && error.code === 'CLOSE_UNVERIFIED')
  assert.deepEqual(stillOpen.calls.close, [])
})

test('settle: concurrent attempts of one issue are sealed — exactly one PATCH for the whole host', async t => {
  const scene = await makeScene(t)
  const adapter = makeAdapter()
  const { run } = settleCall(scene)
  const [first, second] = await Promise.all([run(adapter), run(adapter)])
  assert.equal(first.settled, true)
  assert.equal(second.settled, true)
  assert.deepEqual(adapter.calls.close, [21])
  const { merged } = settleCall(scene)
  assert.equal(scene.settleStore.findByMerge(merged.id).status, 'closed')
})

test('settle: idempotent re-entry confirms read-only; a reopened issue is reported, never re-closed', async t => {
  const scene = await makeScene(t)
  const first = makeAdapter()
  const { run, merged } = settleCall(scene)
  const initial = await run(first)
  const again = makeAdapter({ state: { issueState: 'closed', issueClosedAt: initial.record.close.closedAt, events: [{ id: initial.record.close.eventId, event: 'closed', actor: 'alice', at: initial.record.close.closedAt }] } })
  const reentry = await settleCall(scene, { merged }).run(again)
  assert.equal(reentry.closed, false)
  assert.equal(reentry.settled, true)
  assert.deepEqual(again.calls.close, [])
  const reopened = makeAdapter({
    state: {
      issueState: 'open', issueClosedAt: null,
      events: [
        { id: initial.record.close.eventId, event: 'closed', actor: 'alice', at: initial.record.close.closedAt },
        { id: '999', event: 'reopened', actor: 'mallory', at: '2026-12-22T04:08:00.000Z' },
      ],
    },
  })
  await assert.rejects(settleCall(scene, { merged }).run(reopened), error => error instanceof IntegrationSettleError && error.code === 'CLOSE_STATE_UNKNOWN')
  assert.deepEqual(reopened.calls.close, [])
})

test('settle: account mismatch refuses before the issue is read or closed', async t => {
  const scene = await makeScene(t)
  const adapter = {
    async authenticate() { return { login: 'mallory' } },
    async readPr() { throw new Error('must not be reached') },
    async readIntegrationState() { throw new Error('must not be reached') },
    async readIssue() { throw new Error('must not be reached') },
    async readIssueEvents() { throw new Error('must not be reached') },
    async closeIssue() { throw new Error('must not be reached') },
  }
  await assert.rejects(settleCall(scene).run(adapter), error => error instanceof IntegrationSettleError && error.code === 'ACCOUNT_MISMATCH')
})

test('gate: a closed settle record settles but authorizes nothing beyond it', () => {
  assert.equal(integrationSettleGate(null).settled, false)
  assert.equal(integrationSettleGate({ status: 'pending-verification' }).settled, false)
  const closed = integrationSettleGate({ status: 'closed' })
  assert.equal(closed.settled, true)
  assert.equal(closed.allowed, false)
})

test('settle: persistent downstream-rework gate refuses before any close write', async t => {
  const scene = await makeScene(t)
  const reworkStore = openDownstreamReworkStore(path.join(scene.root, 'rework.json'))
  reworkStore.register({
    originKey: 'github.com/acme-org/service#14', originRevision: 2, downstreamKey: 'github.com/acme-org/service#21',
    spaceId: scene.space.id, cause: 'missed-verification', decision: 'reopen-original', status: 'pending-reopen',
    invalidatedEvidence: [{ id: 'stale-merged-result' }], preservedEvidence: [], replacementEvidence: [],
  })
  const adapter = makeAdapter()
  const { run } = settleCall(scene, { reworkStore })
  await assert.rejects(run(adapter), error => error instanceof IntegrationSettleError && error.code === 'DOWNSTREAM_REWORK_GATE')
  assert.equal(scene.settleStore.list().length, 0)
})
