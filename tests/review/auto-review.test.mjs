import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { openReviewStore } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { deliverReviewBriefing } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { openReviewPool } from '../../plugin/dsh-ghost-hive/lib/scheduler.js'
import { createAutoReviewCoordinator } from '../../plugin/dsh-ghost-hive/lib/review/auto-review.js'

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

function makeRepo(root, name, baseLabel) {
  const repo = path.join(root, name)
  fs.mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 'fixture@example.invalid')
  git(repo, 'config', 'user.name', 'Hive Fixture')
  fs.writeFileSync(path.join(repo, 'README.md'), baseLabel + '\n')
  git(repo, 'add', 'README.md')
  git(repo, 'commit', '-q', '-m', 'base')
  const baseCommit = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'checkout', '-q', '-b', 'issue/fixture')
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'candidate 1\n')
  git(repo, 'add', 'feature.txt')
  git(repo, 'commit', '-q', '-m', 'candidate 1')
  const first = git(repo, 'rev-parse', 'HEAD')
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'candidate 2\n')
  git(repo, 'add', 'feature.txt')
  git(repo, 'commit', '-q', '-m', 'candidate 2')
  const second = git(repo, 'rev-parse', 'HEAD')
  return { repo, baseCommit, first, second }
}

function fixture(t, { capacity = 2, repos = null, managerSessionId = null, extraSpaces = [], extraTakeovers = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-auto-review-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const specs = repos ?? [{ name: 'alpha', issue: 42, label: '独立单' }]
  const items = specs.map(spec => {
    const gitRepo = makeRepo(root, spec.name, spec.label)
    const repoKey = 'github.com/acme/' + spec.name
    const repo = gitRepo.repo
    const id = 'exec-' + spec.name
    const exec = {
      id, spaceId: 'space-a', issueKey: repoKey + '#' + spec.issue, repoKey, number: spec.issue,
      host: 'github.com', owner: 'acme', repo: spec.name, worktreePath: repo, branch: 'issue/fixture',
      baseCommit: gitRepo.baseCommit, sessionId: 'dev-' + spec.name, originalSessionId: 'dev-' + spec.name,
      sessions: [], seats: [], deliveries: [], status: 'settled',
    }
    return { ...spec, ...gitRepo, repoKey, execId: id, execution: exec, workspaceId: 'ws-' + spec.name }
  })
  const executions = new Map(items.map(item => [item.execId, item.execution]))
  const clone = value => value === undefined ? undefined : structuredClone(value)
  const executionStore = {
    getById: id => clone(executions.get(id)),
    getByIssue: (repoKey, number) => clone([...executions.values()].find(item => item.repoKey === repoKey && item.number === number)),
    list: () => [...executions.values()].map(clone),
  }
  const bindings = items.map(item => ({
    workspaceId: item.workspaceId, workspacePath: item.repo, displayName: 'acme/' + item.name, repoName: item.name,
    remote: { host: 'github.com', owner: 'acme', repo: item.name },
    owner: { id: 'owner-' + item.name, sessionId: 'owner-' + item.name },
  }))
  const space = { id: 'space-a', name: 'Fixture Space', multiRepoMode: true, coordinationRepo: bindings[0], businessRepos: bindings.slice(1), lifecycle: { state: 'active' }, ...(managerSessionId ? { managerSessionId } : {}) }
  const allSpaces = [space, ...extraSpaces]
  const store = { getSpace: id => id === 'space-a' ? structuredClone(space) : null, listSpaces: ({ includeArchived = false } = {}) => structuredClone(allSpaces.filter(item => includeArchived || (item.lifecycle?.state ?? 'active') !== 'archived')) }
  const takeovers = [...items.map(item => ({
    repoKey: item.repoKey, number: item.issue, host: 'github.com', owner: 'acme', repo: item.name, spaceId: 'space-a',
    mainSessionId: 'manager-1', takeover: { sessionId: 'manager-1' }, sessionId: 'dev-' + item.name, parentKey: item.issue === 43 ? 'github.com/acme/alpha#42' : null,
  })), ...structuredClone(extraTakeovers)]
  const intakeStore = {
    getTakeover: ref => takeovers.find(item => item.repoKey === ref.repoKey && item.number === ref.number),
    listTakeovers: () => structuredClone(takeovers),
  }
  const reviewStore = openReviewStore(path.join(root, 'reviews.json'))
  const rows = new Map([
    ['manager-1', { sessionId: 'manager-1', cwd: items[0].repo, running: false, parentSessionId: null }],
    ['owner-alpha', { sessionId: 'owner-alpha', cwd: items[0].repo, running: false, parentSessionId: null }],
    ...items.flatMap(item => [
      ['dev-' + item.name, { sessionId: 'dev-' + item.name, cwd: item.repo, running: false, parentSessionId: null }],
      ['owner-' + item.name, { sessionId: 'owner-' + item.name, cwd: item.repo, running: false, parentSessionId: null }],
    ]),
  ])
  const liveSessions = new Map()
  const permissions = []
  let createdCount = 0
  let failModel = false
  let failModelSelect = false
  const createReviewer = async ({ workspaceId }) => {
    if (!createEnabled) throw new Error('create unavailable')
    const binding = bindings.find(item => item.workspaceId === workspaceId)
    if (!binding) throw new Error('unknown workspace')
    const sessionId = 'reviewer-' + (++createdCount)
    rows.set(sessionId, { sessionId, cwd: binding.workspacePath, running: false, parentSessionId: undefined })
    liveSessions.set(sessionId, { id: sessionId })
    return { sessionId }
  }
  let createEnabled = true
  const sessionController = {
    async list() { return { items: [...rows.values()].map(row => ({ ...row })) } },
    async state({ sessionId }) {
      const state = { running: rows.get(sessionId)?.running === true, pendingInput: [] }
      return state
    },
    create: createReviewer,
    async rename() { return {} },
    async resolveAgent(sessionId) { return { agent: { model: { select(selection) { modelSelections.push({ sessionId, selection }); if (failModelSelect) throw new Error('review model selection temporarily unavailable') } } } } },
  }
  const modelSelections = []
  const registry = {
    list: () => bindings.map(binding => ({ id: binding.workspaceId, title: binding.displayName, path: binding.workspacePath })),
    environments: { mainDirectory: () => items[0].repo },
  }
  const deliveryCalls = []
  const outcomes = []
  const deliver = async ({ sessionId, deliveryId, instruction, previousOutcome }) => {
    const probe = previousOutcome === 'unknown'
    deliveryCalls.push({ sessionId, deliveryId, instruction, probe })
    return { sessionId, outcome: probe ? (outcomes.shift() ?? 'observed') : (outcomes.shift() ?? 'accepted'), detail: probe ? 'probe' : 'accepted in fixture' }
  }
  let coordinator = null
  const pool = openReviewPool({ capacity, start: async entry => entry.auto === true ? coordinator.startEntry(entry) : { accepted: true } })
  coordinator = createAutoReviewCoordinator({
    store, intakeStore, executionStore, reviewStore, reviewPool: pool,
    sessionController, liveSessions, workspaceRegistry: registry,
    setPermission: (live, preset) => permissions.push({ sessionId: live.id, preset }),
    modelForRole: async () => { if (failModel) throw new Error('review role model temporarily unavailable'); return { source: 'fixture', selection: { provider: 'fixture', model: 'reviewer' } } },
    canActInSpace: () => true, logger: null,
    deliverBriefing: ({ reviewId }) => deliverReviewBriefing({ reviewStore, reviewId, deliver }),
    readRequirements: async ({ execution }) => ({
      source: `https://github.com/acme/${execution.repo}/issues/${execution.number}`,
      title: `原始需求 ${execution.issueKey}`,
      body: `完整原始正文 ${execution.issueKey}`,
    }),
  })
  const release = (item, { seat = 'seat-1', releasedAt = '2026-01-01T00:00:00.000Z', deliveryId = 'delivery-1', reason = 'settled:latest-root-turn-ended+no-background-activity+native-quiescence' } = {}) => {
    const exec = executions.get(item.execId)
    exec.seats.push({ id: seat, status: 'released', releaseReason: reason, releasedAt, deliveryId })
    exec.deliveries.push({ id: deliveryId, status: 'observed', superseded: null })
  }
  return { root, items, executions, executionStore, store, intakeStore, reviewStore, sessionController, liveSessions, permissions, modelSelections, registry, deliveryCalls, outcomes, pool, coordinator, release, addRow(row) { rows.set(row.sessionId, row) }, setModelFailure(value) { failModel = value === true }, setModelSelectFailure(value) { failModelSelect = value === true }, setCreateEnabled(value) { createEnabled = value; if (value) sessionController.create = createReviewer; else delete sessionController.create } }
}

test('an idle independent historical reviewer with the same workspace is reused before creating a new session', async t => {
  const f = fixture(t, { repos: [{ name: 'alpha', issue: 42, label: '复用合格审查者' }] })
  const item = f.items[0]
  const axes = Object.fromEntries(['requirements', 'scope', 'acceptance-evidence', 'standards', 'duplicate-implementation', 'regression'].map(key => [key, { checked: true, evidence: 'fixture evidence' }]))
  const old = f.reviewStore.start({
    space: { id: 'space-a', name: 'Fixture Space' },
    intake: { repoKey: item.repoKey, number: 99 },
    executionId: 'exec-history', executorSessionId: 'dev-history', worktreePath: item.repo, branch: 'issue/fixture',
    baseCommit: item.baseCommit, requirements: { source: 'https://github.com/acme/alpha/issues/99', title: '历史工单', body: '历史原始正文' },
    reviewer: { sessionId: 'rev-history' }, candidateCommit: item.second,
  })
  const passed = f.reviewStore.submitRound(old.id, { reviewerSessionId: 'rev-history', axes, findings: [], tests: [{ command: 'node --test', exitCode: 0, native: { sessionId: 'dev-history', seq: 1, head: item.second, cwd: item.repo } }] })
  assert.equal(passed.record.status, 'passed')
  f.addRow({ sessionId: 'rev-history', cwd: item.repo, running: false, parentSessionId: null })
  f.liveSessions.set('rev-history', { id: 'rev-history' })
  f.release(item)
  const arrived = await f.coordinator.noteSettled(item.execId)
  assert.equal(arrived.status, 'queued')
  const current = f.reviewStore.list().find(review => review.executionId === item.execId)
  assert.equal(current.reviewer.sessionId, 'rev-history')
  assert.equal(current.status, 'in-review')
  assert.equal(f.permissions.filter(entry => entry.sessionId === 'rev-history' && entry.preset === 'read-only').length, 1, 'reused history reviewer is forced read-only before delivery')
  assert.equal(f.modelSelections.filter(entry => entry.selection.model === 'reviewer').length, 1, 'latest review role model is applied to a reused reviewer')
  assert.equal(f.deliveryCalls.length, 1)
  assert.equal(f.deliveryCalls[0].sessionId, 'rev-history')
})

test('a dirty settled worktree keeps durable pending review with its reason and auto-starts once clean', async t => {
  const f = fixture(t, { repos: [{ name: 'alpha', issue: 42, label: '脏工作树待审' }] })
  const item = f.items[0]
  f.release(item)
  fs.appendFileSync(path.join(item.repo, 'feature.txt'), 'uncommitted change\n')
  const arrived = await f.coordinator.noteSettled(item.execId)
  assert.notEqual(arrived.status, 'ignored')
  assert.equal(arrived.status, 'queued')
  assert.equal(arrived.deferred, true)
  assert.equal(arrived.reasonCode, 'WORKTREE_DIRTY')
  assert.equal(f.coordinator.hasPendingCandidate(item.execution, item.second), false, 'an unverified dirty checkout cannot block ordinary work forever')
  const workKey = 'review:' + item.execution.issueKey
  const pending = f.pool.snapshot()
  assert.equal(pending.occupancy, 0)
  const entry = pending.entries.find(candidate => candidate.workKey === workKey && candidate.auto === true)
  assert.equal(entry.status, 'queued')
  assert.equal(entry.deferReasonCode, 'WORKTREE_DIRTY')
  assert.ok(pending.waiting.includes(workKey))
  const reason = pending.waitingDetail.find(candidate => candidate.workKey === workKey)
  assert.equal(reason.reasonCode, 'WORKTREE_DIRTY')
  assert.match(reason.reason, /未提交改动/)
  assert.equal(f.reviewStore.list().length, 0)
  assert.equal(f.deliveryCalls.length, 0)
  git(item.repo, 'checkout', '--', 'feature.txt')
  await f.coordinator.retryPending()
  const review = f.reviewStore.list().find(candidate => candidate.executionId === item.execId)
  assert.ok(review, 'cleaned worktree resumes the same pending work')
  assert.equal(review.currentCandidate.commit, item.second)
  assert.equal(f.pool.snapshot().occupancy, 1)
  assert.equal(f.pool.snapshot().waiting.includes(workKey), false)
  assert.equal(f.deliveryCalls.length, 1)
})

test('a branch-mismatched settled worktree retains pending reason and resumes once the registered branch returns', async t => {
  const f = fixture(t, { repos: [{ name: 'alpha', issue: 42, label: '分支不符待审' }] })
  const item = f.items[0]
  f.release(item)
  git(item.repo, 'checkout', '-q', '-b', 'wrong/branch')
  const arrived = await f.coordinator.noteSettled(item.execId)
  assert.equal(arrived.status, 'queued')
  assert.equal(arrived.deferred, true)
  assert.equal(arrived.reasonCode, 'WORKTREE_BRANCH_MISMATCH')
  const workKey = 'review:' + item.execution.issueKey
  const pending = f.pool.snapshot()
  assert.ok(pending.waiting.includes(workKey))
  assert.equal(pending.waitingDetail.find(candidate => candidate.workKey === workKey).reasonCode, 'WORKTREE_BRANCH_MISMATCH')
  assert.equal(f.reviewStore.list().length, 0)
  assert.equal(f.deliveryCalls.length, 0)
  git(item.repo, 'checkout', '-q', 'issue/fixture')
  await f.coordinator.retryPending()
  const review = f.reviewStore.list().find(candidate => candidate.executionId === item.execId)
  assert.equal(review.currentCandidate.commit, item.second)
  assert.equal(f.pool.snapshot().occupancy, 1)
  assert.equal(f.deliveryCalls.length, 1)
})

test('a temporarily unavailable review model reuses the one created session across retries and never leaks orphans', async t => {
  const f = fixture(t, { repos: [{ name: 'alpha', issue: 42, label: '模型暂不可用' }] })
  const item = f.items[0]
  f.release(item)
  f.setModelFailure(true)
  await f.coordinator.noteSettled(item.execId)
  const workKey = 'review:' + item.execution.issueKey
  for (let attempt = 0; attempt < 3; attempt += 1) await f.coordinator.retryPending()
  const listed = await f.sessionController.list()
  const generated = listed.items.filter(row => row.sessionId.startsWith('reviewer-'))
  assert.equal(generated.length, 0, 'model resolution failure happens before any session creation')
  const waiting = f.pool.snapshot().waitingDetail.find(candidate => candidate.workKey === workKey)
  assert.equal(waiting.reasonCode, 'reviewer-model-unavailable')
  assert.equal(f.reviewStore.list().length, 0)
  f.setModelFailure(false)
  // A failure after creation must reuse the pending read-only session on retry.
  f.setModelSelectFailure(true)
  await f.coordinator.retryPending()
  for (let attempt = 0; attempt < 2; attempt += 1) await f.coordinator.retryPending()
  const generatedAfterCreate = (await f.sessionController.list()).items.filter(row => row.sessionId.startsWith('reviewer-'))
  assert.equal(generatedAfterCreate.length, 1, 'three post-create failures must reuse one pending reviewer')
  assert.equal(generatedAfterCreate[0].sessionId, 'reviewer-1')
  assert.equal(f.pool.snapshot().waitingDetail.find(candidate => candidate.workKey === workKey).reasonCode, 'reviewer-model-unavailable')
  assert.equal(f.reviewStore.list().length, 0)
  f.setModelSelectFailure(false)
  await f.coordinator.retryPending()
  const review = f.reviewStore.list().find(candidate => candidate.executionId === item.execId)
  assert.equal(review.reviewer.sessionId, 'reviewer-1')
  assert.ok(f.modelSelections.filter(entry => entry.sessionId === 'reviewer-1' && entry.selection.model === 'reviewer').length >= 2)
  assert.equal(f.permissions.filter(entry => entry.sessionId === 'reviewer-1' && entry.preset === 'read-only').length >= 4, true)
  assert.equal(f.deliveryCalls.length, 1)
  assert.equal(f.pool.snapshot().occupancy, 1)
})

async function seedPassedHistory(f, item, { reviewer, issue, candidate, execution }) {
  const axes = Object.fromEntries(['requirements', 'scope', 'acceptance-evidence', 'standards', 'duplicate-implementation', 'regression'].map(key => [key, { checked: true, evidence: 'fixture evidence' }]))
  const started = f.reviewStore.start({
    space: { id: 'space-a', name: 'Fixture Space' }, intake: { repoKey: item.repoKey, number: issue },
    executionId: execution, executorSessionId: 'dev-' + execution, worktreePath: item.repo, branch: 'issue/fixture',
    baseCommit: item.baseCommit, requirements: { source: 'https://github.com/acme/' + item.name + '/issues/' + issue, title: '历史工单', body: '历史原始正文' },
    reviewer: { sessionId: reviewer }, candidateCommit: candidate,
  })
  const passed = f.reviewStore.submitRound(started.id, { reviewerSessionId: reviewer, axes, findings: [], tests: [{ command: 'node --test', exitCode: 0, native: { sessionId: 'dev-' + execution, seq: 1, head: candidate, cwd: item.repo } }] })
  assert.equal(passed.record.status, 'passed')
}

test('a fresh settled seat after a pass sends only the new descendant for independent review once', async t => {
  const f = fixture(t)
  const item = f.items[0]
  f.release(item)
  await seedPassedHistory(f, item, { reviewer: 'prior-reviewer', issue: item.issue, candidate: item.first, execution: item.execId })
  const prior = f.reviewStore.getByExecution(item.execId)
  assert.equal((await f.coordinator.noteSettled(item.execId)).status, 'already-reviewed')
  const acquired = Date.parse(prior.rounds[0].reviewedAt) + 1000
  f.release(item, { seat: 'seat-ci', releasedAt: new Date(acquired + 1000).toISOString(), deliveryId: 'hive-ci-42-check' })
  const seat = item.execution.seats.at(-1)
  seat.acquiredAt = new Date(acquired).toISOString()
  const delivery = item.execution.deliveries.at(-1)
  Object.assign(delivery, { sessionId: item.execution.sessionId, endKind: 'completed' })
  for (const [row, key, bad] of [[seat, 'acquiredAt', '2020-01-01T00:00:00Z'], [delivery, 'endKind', 'aborted'],
    [delivery, 'superseded', true], [delivery, 'sessionId', 'unrelated'], [item.execution, 'status', 'active']]) {
    const original = row[key]
    row[key] = bad
    const result = await f.coordinator.noteSettled(item.execId)
    if (key === 'superseded') assert.equal(result.reasonCode, 'superseded-round')
    else assert.equal(result.status, 'already-reviewed')
    assert.equal(f.deliveryCalls.length, 0)
    row[key] = original
  }
  await Promise.all([f.coordinator.noteSettled(item.execId), f.coordinator.noteSettled(item.execId)])
  const next = f.reviewStore.getByExecution(item.execId)
  assert.notEqual(next.id, prior.id)
  assert.equal(next.currentCandidate.commit, item.second)
  assert.equal(next.status, 'in-review')
  assert.equal(f.reviewStore.getById(prior.id).status, 'passed')
  assert.equal(f.deliveryCalls.length, 1)
})

test('a completed follow-up on the same commit does not duplicate a passing review', async t => {
  const f = fixture(t)
  const item = f.items[0]
  f.release(item)
  await seedPassedHistory(f, item, { reviewer: 'prior-reviewer', issue: item.issue, candidate: item.second, execution: item.execId })
  const prior = f.reviewStore.getByExecution(item.execId)
  const at = Date.parse(prior.rounds[0].reviewedAt)
  f.release(item, { seat: 'later', deliveryId: 'second', releasedAt: new Date(at + 2000).toISOString() })
  const seat = item.execution.seats.at(-1)
  const delivery = item.execution.deliveries.at(-1)
  Object.assign(delivery, { sessionId: item.execution.sessionId, endKind: 'completed' })
  seat.acquiredAt = new Date(at + 1000).toISOString()
  assert.equal((await f.coordinator.noteSettled(item.execId)).status, 'already-reviewed')
  assert.equal(f.reviewStore.list().length, 1)
  assert.equal(f.deliveryCalls.length, 0)
})

test('space managers and owners of every space, including archived spaces, are never selected as reviewers', async t => {
  const archivedSpace = { id: 'space-old', name: 'Archived Space', multiRepoMode: false, repo: { workspaceId: 'ws-old', workspacePath: '/tmp/archived-old', owner: { id: 'owner-old', sessionId: 'owner-archived' } }, lifecycle: { state: 'archived' } }
  const f = fixture(t, { repos: [{ name: 'alpha', issue: 42, label: '排除主管与归档负责人' }], managerSessionId: 'sess-space-mgr', extraSpaces: [archivedSpace] })
  const item = f.items[0]
  await seedPassedHistory(f, item, { reviewer: 'rev-history', issue: 90, candidate: item.first, execution: 'exec-history' })
  await seedPassedHistory(f, item, { reviewer: 'owner-archived', issue: 91, candidate: item.first, execution: 'exec-archived-owner' })
  await seedPassedHistory(f, item, { reviewer: 'sess-space-mgr', issue: 92, candidate: item.first, execution: 'exec-manager' })
  for (const sessionId of ['rev-history', 'owner-archived', 'sess-space-mgr']) {
    f.addRow({ sessionId, cwd: item.repo, running: false, parentSessionId: null })
    f.liveSessions.set(sessionId, { id: sessionId })
  }
  f.release(item)
  const arrived = await f.coordinator.noteSettled(item.execId)
  assert.equal(arrived.status, 'queued')
  const review = f.reviewStore.list().find(candidate => candidate.executionId === item.execId)
  assert.equal(review.reviewer.sessionId, 'rev-history')
  assert.equal(f.deliveryCalls.some(call => ['sess-space-mgr', 'owner-archived'].includes(call.sessionId)), false)
  assert.equal(f.permissions.filter(entry => entry.sessionId === 'rev-history' && entry.preset === 'read-only').length, 1)
  assert.equal(f.modelSelections.length, 1)
})

test('archive owner and manager rows remain excluded even when only they are available as historical reviewers', async t => {
  const archivedSpace = { id: 'space-old', name: 'Archived Space', multiRepoMode: false, repo: { workspaceId: 'ws-old', workspacePath: '/tmp/archived-old', owner: { id: 'owner-old', sessionId: 'owner-archived' } }, lifecycle: { state: 'archived' }, managerSessionId: 'archived-manager' }
  const f = fixture(t, { repos: [{ name: 'alpha', issue: 42, label: '仅归档成员时新建' }], extraSpaces: [archivedSpace] })
  const item = f.items[0]
  await seedPassedHistory(f, item, { reviewer: 'owner-archived', issue: 91, candidate: item.first, execution: 'exec-archived-owner' })
  await seedPassedHistory(f, item, { reviewer: 'archived-manager', issue: 92, candidate: item.first, execution: 'exec-archived-manager' })
  for (const sessionId of ['owner-archived', 'archived-manager']) {
    f.addRow({ sessionId, cwd: item.repo, running: false, parentSessionId: null })
    f.liveSessions.set(sessionId, { id: sessionId })
  }
  f.release(item)
  const arrived = await f.coordinator.noteSettled(item.execId)
  assert.equal(arrived.status, 'queued')
  const review = f.reviewStore.list().find(candidate => candidate.executionId === item.execId)
  assert.equal(review.reviewer.sessionId, 'reviewer-1')
  assert.equal(f.deliveryCalls.some(call => ['owner-archived', 'archived-manager'].includes(call.sessionId)), false)
})

test('independent single and iteration child settled candidates auto-start a real read-only independent review without manager or owner action', async t => {
  const f = fixture(t, { repos: [{ name: 'alpha', issue: 42, label: '独立单' }, { name: 'beta', issue: 43, label: '迭代子单' }] })
  f.release(f.items[0])
  f.release(f.items[1])
  const single = await f.coordinator.noteSettled(f.items[0].execId)
  const child = await f.coordinator.noteSettled(f.items[1].execId)
  assert.equal(single.status, 'queued')
  assert.equal(child.status, 'queued')
  assert.equal(f.reviewStore.list().length, 2)
  for (const item of f.items) {
    const review = f.reviewStore.list().find(entry => entry.executionId === item.execId)
    assert.equal(review.status, 'in-review')
    assert.equal(review.currentCandidate.commit, item.second)
    assert.equal(review.executorSessionId, 'dev-' + item.name)
    assert.equal(review.reviewer.sessionId, 'reviewer-' + (item.name === 'alpha' ? 1 : 2))
    assert.notEqual(review.reviewer.sessionId, 'manager-1')
    assert.notEqual(review.reviewer.sessionId, 'owner-' + item.name)
    assert.deepEqual(review.requirements, { source: `https://github.com/acme/${item.name}/issues/${item.issue}`, title: `原始需求 ${item.execution.issueKey}`, body: `完整原始正文 ${item.execution.issueKey}` })
    const call = f.deliveryCalls.find(entry => entry.sessionId === review.reviewer.sessionId)
    assert.equal(call.probe, false)
    assert.match(call.deliveryId, new RegExp('^hive-review-' + review.id + '-1-' + item.second))
    assert.match(call.instruction, new RegExp('原始需求 ' + item.execution.issueKey))
    assert.match(call.instruction, new RegExp('完整原始正文 ' + item.execution.issueKey))
    assert.match(call.instruction, new RegExp(item.second))
  }
  assert.equal(f.deliveryCalls.some(call => ['manager-1', 'owner-alpha', 'owner-beta'].includes(call.sessionId)), false)
  assert.equal(f.permissions.filter(entry => entry.preset === 'read-only').length, 2)
  const snap = f.pool.snapshot()
  assert.equal(snap.occupancy, 2)
  assert.equal(snap.entries.filter(entry => entry.auto === true && entry.status === 'running').length, 2)
  // Duplicate arrival of the same candidate never opens another round or resends.
  const again = await f.coordinator.noteSettled(f.items[0].execId)
  assert.equal(again.status, 'already-reviewed')
  assert.equal(f.reviewStore.list().length, 2)
  assert.equal(f.deliveryCalls.length, 2)
})

test('first delivery with unknown receipt keeps one review pending; retry probes and never starts a second round', async t => {
  const f = fixture(t, { capacity: 1, repos: [{ name: 'gamma', issue: 44, label: '未知回执' }] })
  f.release(f.items[0])
  f.outcomes.push('unknown', 'observed')
  const arrived = await f.coordinator.noteSettled(f.items[0].execId)
  assert.equal(arrived.status, 'queued')
  assert.equal(f.reviewStore.list().length, 1)
  assert.equal(f.deliveryCalls.filter(call => !call.probe).length, 1)
  let snap = f.pool.snapshot()
  assert.equal(snap.occupancy, 0)
  assert.equal(snap.entries.find(entry => entry.auto === true).status, 'queued')
  assert.equal(snap.entries.find(entry => entry.auto === true).deferReasonCode, 'briefing-unconfirmed')
  assert.equal(snap.waitingDetail[0].reasonCode, 'briefing-unconfirmed')
  assert.match(snap.waitingDetail[0].reason, /先核实，不另开一轮/)
  // Another arrival for the same candidate while pending is not a second review.
  const duplicate = await f.coordinator.noteSettled(f.items[0].execId)
  assert.equal(duplicate.status, 'already-reviewed')
  assert.equal(f.reviewStore.list().length, 1)
  assert.equal(f.deliveryCalls.length, 1)
  // Conditions recover: probe returns observed; no new round and no resend of a new delivery.
  await f.coordinator.retryPending()
  assert.equal(f.reviewStore.list().length, 1)
  assert.equal(f.deliveryCalls.length, 2)
  assert.equal(f.deliveryCalls[1].probe, true)
  assert.equal(f.deliveryCalls[1].deliveryId, f.deliveryCalls[0].deliveryId)
  snap = f.pool.snapshot()
  assert.equal(snap.occupancy, 1)
  assert.equal(snap.entries.find(entry => entry.auto === true).status, 'running')
  assert.equal(snap.entries.find(entry => entry.auto === true).startReceipt.reviewId, f.reviewStore.list()[0].id)
  assert.equal(f.reviewStore.list()[0].briefings.at(-1).outcome, 'observed')
})

test('full review capacity retains pending work with a reason and starts exactly once when a slot settles', async t => {
  const f = fixture(t, { capacity: 1, repos: [{ name: 'alpha', issue: 42, label: '占位' }, { name: 'delta', issue: 45, label: '等待名额' }] })
  f.release(f.items[0])
  f.release(f.items[1])
  assert.equal((await f.coordinator.noteSettled(f.items[0].execId)).status, 'queued')
  assert.equal(f.pool.snapshot().occupancy, 1)
  assert.equal((await f.coordinator.noteSettled(f.items[1].execId)).status, 'queued')
  let snap = f.pool.snapshot()
  assert.equal(snap.occupancy, 1)
  assert.equal(f.reviewStore.list().some(review => review.executionId === f.items[1].execId), false)
  assert.equal(snap.entries.find(entry => entry.executionId === f.items[1].execId).status, 'queued')
  assert.equal(f.coordinator.hasPendingCandidate(f.items[1].execution, f.items[1].second), true)
  assert.equal(f.coordinator.hasPendingCandidate(f.items[1].execution, 'a'.repeat(40)), false, 'another commit is not held by an old pending review')
  const waiting = snap.waitingDetail.find(item => item.workKey === 'review:' + f.items[1].execution.issueKey)
  assert.equal(waiting.reasonCode, 'review-capacity-full')
  assert.match(waiting.reason, /审查名额已满/)
  const settled = await f.pool.settle('review:' + f.items[0].execution.issueKey, { outcome: 'pass' })
  assert.deepEqual(settled.started, ['review:' + f.items[1].execution.issueKey])
  snap = f.pool.snapshot()
  assert.equal(snap.occupancy, 1)
  const childReview = f.reviewStore.list().find(review => review.executionId === f.items[1].execId)
  assert.equal(childReview.status, 'in-review')
  assert.equal(childReview.currentCandidate.commit, f.items[1].second)
  assert.equal(f.reviewStore.list().filter(review => review.executionId === f.items[1].execId).length, 1)
  assert.equal(f.deliveryCalls.filter(call => !call.probe).length, 2)
  await f.coordinator.retryPending()
  assert.equal(f.reviewStore.list().filter(review => review.executionId === f.items[1].execId).length, 1)
})

test('no eligible independent session keeps work pending with reason and starts once after a qualified reviewer can be created', async t => {
  const f = fixture(t, { capacity: 2, repos: [{ name: 'epsilon', issue: 46, label: '无合格会话' }] })
  f.release(f.items[0])
  f.setCreateEnabled(false)
  const arrived = await f.coordinator.noteSettled(f.items[0].execId)
  assert.equal(arrived.status, 'queued')
  assert.equal(f.reviewStore.list().length, 0)
  const snap = f.pool.snapshot()
  assert.equal(snap.occupancy, 0)
  const entry = snap.entries.find(entry => entry.auto === true)
  assert.equal(entry.status, 'queued')
  assert.equal(entry.deferReasonCode, 'no-eligible-reviewer')
  assert.match(entry.deferReason, /没有空闲且独立的合格审查会话/)
  assert.equal(snap.waitingDetail[0].reasonCode, 'no-eligible-reviewer')
  assert.equal(snap.waitingDetail[0].candidateCommit, f.items[0].second)
  // No busy/occupied qualified reviewer exists; the manager/owner/dev sessions cannot be chosen.
  f.setCreateEnabled(true)
  await f.coordinator.retryPending()
  assert.equal(f.reviewStore.list().length, 1)
  const review = f.reviewStore.list()[0]
  assert.equal(review.reviewer.sessionId, 'reviewer-1')
  assert.deepEqual(f.permissions.find(entry => entry.sessionId === 'reviewer-1'), { sessionId: 'reviewer-1', preset: 'read-only' })
  assert.equal(f.pool.snapshot().occupancy, 1)
  assert.equal(f.deliveryCalls.filter(call => !call.probe).length, 1)
  await f.coordinator.retryPending()
  assert.equal(f.reviewStore.list().length, 1)
  assert.equal(f.deliveryCalls.filter(call => !call.probe).length, 1)
})

test('a newer settled candidate replaces queued pending work, and an old candidate arriving later cannot replace the newer one', async t => {
  const f = fixture(t, { capacity: 2, repos: [{ name: 'zeta', issue: 47, label: '候选先后' }] })
  const item = f.items[0]
  f.setCreateEnabled(false)
  f.release(item, { seat: 'seat-old', releasedAt: '2026-01-01T00:00:00.000Z', deliveryId: 'delivery-old' })
  git(item.repo, 'reset', '--hard', item.first)
  const first = await f.coordinator.noteSettled(item.execId)
  assert.equal(first.status, 'queued')
  assert.equal(f.pool.snapshot().entries.find(entry => entry.auto === true).candidate.commit, item.first)
  // The executor advances and settles a newer candidate while the old one waits.
  git(item.repo, 'reset', '--hard', item.second)
  f.release(item, { seat: 'seat-new', releasedAt: '2026-01-01T00:01:00.000Z', deliveryId: 'delivery-new' })
  const newer = await f.coordinator.noteSettled(item.execId)
  assert.equal(newer.status, 'replaced')
  let active = f.pool.snapshot().entries.filter(entry => entry.auto === true && ['queued', 'starting', 'running'].includes(entry.status))
  assert.equal(active.length, 1)
  assert.equal(active[0].candidate.commit, item.second)
  // Delayed arrival of the old candidate must leave the newer queued candidate untouched.
  git(item.repo, 'reset', '--hard', item.first)
  f.release(item, { seat: 'seat-late-old', releasedAt: '2026-01-01T00:00:30.000Z', deliveryId: 'delivery-late-old' })
  const stale = await f.coordinator.noteSettled(item.execId)
  assert.equal(stale.status, 'stale-candidate')
  active = f.pool.snapshot().entries.filter(entry => entry.auto === true && ['queued', 'starting', 'running'].includes(entry.status))
  assert.equal(active.length, 1)
  assert.equal(active[0].candidate.commit, item.second)
  assert.equal(f.reviewStore.list().length, 0)
  // Restore the real newer HEAD and recover conditions: only the newer candidate is reviewed, once.
  git(item.repo, 'reset', '--hard', item.second)
  f.setCreateEnabled(true)
  await f.coordinator.retryPending()
  assert.equal(f.reviewStore.list().length, 1)
  assert.equal(f.reviewStore.list()[0].currentCandidate.commit, item.second)
  assert.equal(f.deliveryCalls.filter(call => !call.probe).length, 1)
})

test('unverifiable dirty or partial worktree is retained with reason and never passed to a reviewer', async t => {
  const f = fixture(t, { capacity: 2, repos: [{ name: 'eta', issue: 48, label: '不可核验' }] })
  const item = f.items[0]
  f.release(item)
  fs.writeFileSync(path.join(item.repo, 'feature.txt'), 'uncommitted drift\n')
  const dirty = await f.coordinator.noteSettled(item.execId)
  assert.equal(dirty.status, 'queued')
  assert.equal(dirty.deferred, true)
  assert.equal(dirty.reasonCode, 'WORKTREE_DIRTY')
  const pending = f.pool.snapshot()
  assert.equal(pending.entries.length, 1)
  assert.equal(pending.entries[0].status, 'queued')
  assert.ok(pending.waiting.includes('review:' + item.execution.issueKey))
  assert.equal(pending.waitingDetail.find(candidate => candidate.workKey === 'review:' + item.execution.issueKey).reasonCode, 'WORKTREE_DIRTY')
  assert.equal(f.reviewStore.list().length, 0)
  assert.equal(f.deliveryCalls.length, 0)
})

const archivedMissingManager = { id: 'space-archived-missing', name: 'Archived Missing Manager', multiRepoMode: false, managerSessionId: 'sess-deleted-archived-mgr', repo: { workspaceId: 'ws-archived-missing', workspacePath: '/tmp/archived-missing', owner: { id: 'owner-archived-missing', sessionId: 'sess-deleted-archived-owner' } }, lifecycle: { state: 'archived' } }
const archivedMissingTakeover = { repoKey: 'github.com/acme/old', number: 7, host: 'github.com', owner: 'acme', repo: 'old', spaceId: 'space-archived-missing', mainSessionId: 'sess-deleted-archived-mgr', takeover: { sessionId: 'sess-deleted-archived-mgr' }, sessionId: 'sess-deleted-old-dev', parentKey: null }

test('archived managers and old takeovers missing from the native list do not block an independent historical reviewer', async t => {
  const f = fixture(t, { repos: [{ name: 'alpha', issue: 42, label: '归档缺失主管复用' }], extraSpaces: [archivedMissingManager], extraTakeovers: [archivedMissingTakeover] })
  const item = f.items[0]
  await seedPassedHistory(f, item, { reviewer: 'rev-history', issue: 90, candidate: item.first, execution: 'exec-history' })
  f.addRow({ sessionId: 'rev-history', cwd: item.repo, running: false, parentSessionId: null })
  f.liveSessions.set('rev-history', { id: 'rev-history' })
  f.release(item)
  const arrived = await f.coordinator.noteSettled(item.execId)
  assert.equal(arrived.status, 'queued')
  const review = f.reviewStore.list().find(candidate => candidate.executionId === item.execId)
  assert.equal(review.reviewer.sessionId, 'rev-history')
  assert.equal((await f.sessionController.list()).items.some(row => row.sessionId.startsWith('reviewer-')), false, 'a qualified idle history reviewer is reused instead of creating a replacement')
  assert.equal(f.permissions.filter(entry => entry.sessionId === 'rev-history' && entry.preset === 'read-only').length, 1)
  assert.equal(f.modelSelections.filter(entry => entry.sessionId === 'rev-history' && entry.selection.model === 'reviewer').length, 1)
  assert.equal(f.deliveryCalls.length, 1)
  assert.equal(f.deliveryCalls[0].sessionId, 'rev-history')
})

test('pendingReviewerSessionId recovers after a temporary model failure even when an unrelated archived manager is absent', async t => {
  const f = fixture(t, { repos: [{ name: 'alpha', issue: 42, label: '归档缺失主管待启用恢复' }], extraSpaces: [archivedMissingManager], extraTakeovers: [archivedMissingTakeover] })
  const item = f.items[0]
  const workKey = 'review:' + item.execution.issueKey
  f.release(item)
  f.setModelSelectFailure(true)
  const arrived = await f.coordinator.noteSettled(item.execId)
  assert.equal(arrived.status, 'queued')
  const created = f.pool.snapshot().entries.find(entry => entry.workKey === workKey)
  assert.equal(created.pendingReviewerSessionId, 'reviewer-1')
  await f.coordinator.retryPending()
  await f.coordinator.retryPending()
  let snap = f.pool.snapshot()
  assert.equal((await f.sessionController.list()).items.filter(row => row.sessionId.startsWith('reviewer-')).length, 1, 'temporary model failure never creates an orphan replacement')
  assert.equal(snap.waitingDetail.find(candidate => candidate.workKey === workKey).reasonCode, 'reviewer-model-unavailable', 'the pending session is retained for the real temporary reason')
  assert.equal(f.reviewStore.list().length, 0)
  f.setModelSelectFailure(false)
  await f.coordinator.retryPending()
  const review = f.reviewStore.list().find(candidate => candidate.executionId === item.execId)
  assert.ok(review, 'recovery starts the review instead of being blocked by an unrelated missing session')
  assert.equal(review.reviewer.sessionId, 'reviewer-1')
  assert.equal((await f.sessionController.list()).items.filter(row => row.sessionId.startsWith('reviewer-')).length, 1)
  assert.equal(f.permissions.filter(entry => entry.sessionId === 'reviewer-1' && entry.preset === 'read-only').length >= 2, true)
  assert.equal(f.modelSelections.filter(entry => entry.sessionId === 'reviewer-1' && entry.selection.model === 'reviewer').length >= 2, true)
  assert.equal(f.deliveryCalls.length, 1)
  assert.equal(f.pool.snapshot().occupancy, 1)
  assert.equal(f.pool.snapshot().waitingDetail.length, 0)
})

test('a historical reviewer whose parent is an archived manager is rejected even when that manager row is missing', async t => {
  const f = fixture(t, { repos: [{ name: 'alpha', issue: 42, label: '归档主管子代理' }], extraSpaces: [archivedMissingManager], extraTakeovers: [archivedMissingTakeover] })
  const item = f.items[0]
  await seedPassedHistory(f, item, { reviewer: 'child-of-archived-manager', issue: 90, candidate: item.first, execution: 'exec-history' })
  f.addRow({ sessionId: 'child-of-archived-manager', cwd: item.repo, running: false, parentSessionId: 'sess-deleted-archived-mgr' })
  f.liveSessions.set('child-of-archived-manager', { id: 'child-of-archived-manager' })
  f.release(item)
  const arrived = await f.coordinator.noteSettled(item.execId)
  assert.equal(arrived.status, 'queued')
  const review = f.reviewStore.list().find(candidate => candidate.executionId === item.execId)
  assert.notEqual(review.reviewer.sessionId, 'child-of-archived-manager')
  assert.equal(review.reviewer.sessionId, 'reviewer-1')
  assert.equal(f.deliveryCalls.some(call => call.sessionId === 'child-of-archived-manager'), false)
  assert.equal(f.permissions.some(entry => entry.sessionId === 'child-of-archived-manager'), false, 'rejected candidate is never made ready')
})
