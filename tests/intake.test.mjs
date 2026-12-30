import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference, analyzeUserInstruction, readGitHubIssue, extractRelatedIssueReferences, IssueIntakeError } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, executeProgressQuery, findCallerRepos } from '../plugin/dsh-ghost-hive/lib/intake.js'
import { verifyStartSource } from '../plugin/dsh-ghost-hive/lib/start/source.js'

import { managerProof } from '../plugin/dsh-ghost-hive/lib/manager-instruction.js'

function expectedSource(turn, number) {
  const key = `acme-org/service-alpha#${number}`
  return { userSeq: turn * 3 - 1, turnSeq: turn * 3 - 2, turn, intentProof: managerProof(`接管 ${key} 并开工`, 'github.com/' + key) }
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-intake-test-'))
}

function boundSpace(overrides = {}) {
  return {
    id: 'space-1',
    name: 'Alpha 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1',
      workspacePath: '/repo/service-alpha',
      repoName: 'service-alpha',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-1', role: 'repo-owner', sessionId: null },
    },
    ...overrides,
  }
}

function registryOf(spaces) {
  const byId = new Map()
  for (const space of spaces) {
    if (!space.repo) continue
    const existing = byId.get(space.repo.workspaceId)
    const sessionIds = space._sessionIds ?? ['session-main-1']
    byId.set(space.repo.workspaceId, {
      id: space.repo.workspaceId,
      path: space.repo.workspacePath,
      title: space.repo.workspaceTitle ?? 'default-workspace',
      sessionIds: existing ? [...existing.sessionIds, ...sessionIds] : [...sessionIds],
    })
  }
  return { get: id => byId.get(id), list: () => [...byId.values()] }
}

function turnEvents(text, { source = { kind: 'user' }, withTurnStart = true, extraEvents = [] } = {}) {
  return [
    ...(withTurnStart ? [{ type: 'turn/start', seq: 1, data: { turn: 1 } }] : []),
    ...extraEvents,
    { type: 'user/message', seq: 2, data: { role: 'user', source, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
}

function fakeAgent({ text = '', parentSession = undefined, model = { provider: 'hive-mock', model: 'mock-echo-2' }, id = 'session-main-1', cwd = '/repo/service-alpha', events } = {}) {
  return {
    session: {
      id,
      header: { id, cwd, parentSession },
      readEvents: async () => events ?? turnEvents(text),
    },
    model: { current: () => model },
  }
}

test('alpha: working directory and exact membership are both required after a workspace migration', () => {
  const space = boundSpace()
  const ws = { id: space.repo.workspaceId, title: 'Demo', defaultEnvironmentId: 'env', sessionIds: ['session-main-1'] }
  let directory = space.repo.workspacePath
  const workspaceRegistry = { get: () => ws, environments: { mainDirectory: () => directory } }
  const resolve = cwd => findCallerRepos({ listSpaces: () => [space], workspaceRegistry, agent: fakeAgent({ cwd }) })
  assert.equal(resolve(directory).length, 1)
  assert.equal(resolve('/repo/extra').length, 0)
  assert.equal(resolve(null).length, 0)
  directory = '/repo/extra'
  assert.equal(resolve(directory).length, 0)
  directory = space.repo.workspacePath
  ws.sessionIds = []
  assert.equal(resolve(directory).length, 0)
})

function openIssue(overrides = {}) {
  return {
    number: 18,
    title: '实现单张 Issue 接管',
    bodyExcerpt: '## 要构建什么\n在原生主会话按完整引用接管一张 GitHub Issue，展示范围和启动条件。',
    bodyTruncated: false,
    state: 'OPEN',
    labels: ['ready-for-agent'],
    url: 'https://github.com/acme-org/service-alpha/issues/18',
    author: 'ghost233',
    updatedAt: '2026-12-21T10:00:00Z',
    ...overrides,
  }
}

const fakeReadIssue = async () => openIssue()

test('parseIssueReference accepts owner/repo#N and full GitHub issue URLs, rejects partial refs', () => {
  const expected = { host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number: 18, repoKey: 'github.com/acme-org/service-alpha', key: 'github.com/acme-org/service-alpha#18', url: 'https://github.com/acme-org/service-alpha/issues/18' }
  assert.deepEqual(parseIssueReference('acme-org/service-alpha#18'), expected)
  assert.deepEqual(parseIssueReference('https://github.com/Acme-Org/Service-Alpha/issues/18'), expected)
  assert.deepEqual(parseIssueReference('https://github.com/acme-org/service-alpha/issues/18/?x=1#c'), expected)
  for (const bad of ['#18', '18', 'acme-org/service-alpha', 'https://github.com/acme-org/service-alpha/pull/18', 'https://gitlab.com/acme-org/service-alpha/issues/18', 'acme-org/service-alpha#0', 'acme-org/service-alpha#abc', '']) {
    assert.throws(() => parseIssueReference(bad), error => error instanceof IssueIntakeError && error.code === 'INVALID_ISSUE_REFERENCE', bad)
  }
})

test('analyzeUserInstruction accepts only direct single-issue takeover commands and immediate start intent', () => {
  // Discussion / question must NOT trigger takeover
  assert.equal(analyzeUserInstruction('请讨论是否应该接管 acme/service#9？').kind, 'discussion')
  assert.equal(analyzeUserInstruction('要不要接管 acme/service#9？').kind, 'discussion')
  // Multi-issue clause: takeover targets #7, not #9
  const multi = analyzeUserInstruction('请接管 acme/service#7，不处理 acme/service#9。')
  assert.equal(multi.kind, 'takeover')
  assert.deepEqual(multi.references.map(r => r.number), [7])
  // Conditional / deferred start must NOT set startRequested
  const conditional = analyzeUserInstruction('接管 acme/service#9，等测试通过以后才能开工。')
  assert.equal(conditional.kind, 'takeover')
  assert.equal(conditional.startRequested, false)
  // Negated start and negated takeover
  assert.equal(analyzeUserInstruction('接管 acme/service#9，先别开工').startRequested, false)
  assert.equal(analyzeUserInstruction('不要接管 acme/service#9').kind, 'not-direct')
  // Direct takeover vs direct takeover + immediate start
  const takeoverOnly = analyzeUserInstruction('接管 acme/service#9')
  assert.equal(takeoverOnly.kind, 'takeover')
  assert.equal(takeoverOnly.startRequested, false)
  const takeoverAndStart = analyzeUserInstruction('接管 https://github.com/acme/service/issues/9 并开工')
  assert.equal(takeoverAndStart.kind, 'takeover')
  assert.equal(takeoverAndStart.startRequested, true)
  assert.deepEqual(takeoverAndStart.references.map(r => r.number), [9])
  // Two takeover targets in one command is ambiguous for single-issue intake
  assert.equal(analyzeUserInstruction('接管 acme/service#7 和 acme/service#9').kind, 'ambiguous')
  // Ordinary chat and publish/label discussion
  assert.equal(analyzeUserInstruction('已发布 acme/service#9 并加上 ready-for-agent 标签').kind, 'not-direct')
  // Reported speech, conditional takeover, and conflicting instructions are not direct commands
  assert.notEqual(analyzeUserInstruction('如果测试能通过才接管 acme/service#9').kind, 'takeover')
  assert.notEqual(analyzeUserInstruction('他原话是：接管 acme/service#9').kind, 'takeover')
  assert.notEqual(analyzeUserInstruction('接管 acme/service#9。等测试通过。暂不接管 acme/service#9').kind, 'takeover')
  assert.equal(analyzeUserInstruction('请再次接管 acme/service#9').kind, 'takeover')
  assert.equal(analyzeUserInstruction('please take over https://github.com/acme/service/issues/9 and start').startRequested, true)
  // Question form is an inquiry, never an authorization
  assert.notEqual(analyzeUserInstruction('接管 acme/service#9？').kind, 'takeover')
  // A negated or contradictory start clause keeps takeover only
  assert.equal(analyzeUserInstruction('接管 acme/service#9 并开工，先别开工').startRequested, false)
  assert.equal(analyzeUserInstruction('接管 acme/service#9，先别开工，立即执行').startRequested, false)
  // A clean immediate start still authorizes directly
  assert.equal(analyzeUserInstruction('接管 acme/service#9 并开工').startRequested, true)
})

test('readGitHubIssue uses host gh with sanitized env, validates returned URL and redacts raw stderr', async () => {
  const calls = []
  const exec = async (file, args, options) => {
    calls.push({ file, args, env: options.env })
    if (file === 'git') return { code: 0, stdout: 'credential.helper\n!env -u GH_TOKEN GH_CONFIG_DIR=/isolated/alice /nonexistent/gh auth git-credential\0' }
    return { code: 0, stdout: JSON.stringify(openIssue({ url: 'https://github.com/acme-org/service-alpha/issues/18' })) }
  }
  const issue = await readGitHubIssue({
    exec,
    repoPath: '/repo/service-alpha',
    originUrl: 'https://github.com/acme-org/service-alpha.git',
    ref: parseIssueReference('acme-org/service-alpha#18'),
    env: { PATH: '/usr/bin', GH_TOKEN: 'secret', GH_ENTERPRISE_TOKEN: 'ent-secret', GH_CONFIG_DIR: '/foreign' },
    ghPath: '/trusted/gh',
  })
  assert.equal(issue.title, '实现单张 Issue 接管')
  assert.equal(issue.url, 'https://github.com/acme-org/service-alpha/issues/18')
  const view = calls.find(c => c.args[0] === 'issue')
  assert.deepEqual(view.args.slice(0, 5), ['issue', 'view', '18', '--repo', 'github.com/acme-org/service-alpha'])
  assert.equal(view.env.GH_TOKEN, undefined)
  assert.equal(view.env.GH_CONFIG_DIR, '/isolated/alice')

  // Mismatched returned URL is rejected without echoing raw remote info
  await assert.rejects(
    readGitHubIssue({
      exec: async (file, args) => args[2] === 'config'
        ? { code: 1, stdout: '' }
        : { code: 0, stdout: JSON.stringify(openIssue({ url: 'https://user:secret@github.com/other/repo/issues/99' })) },
      repoPath: '/repo/service-alpha',
      ref: parseIssueReference('acme-org/service-alpha#18'),
    }),
    error => error.code === 'ISSUE_READ_INVALID' && !error.message.includes('secret') && !error.message.includes('other/repo'),
  )
  // Missing URL falls back to the canonical target URL
  const missingUrl = await readGitHubIssue({
    exec: async (file, args) => args[2] === 'config'
      ? { code: 1, stdout: '' }
      : { code: 0, stdout: JSON.stringify(openIssue({ url: '' })) },
    repoPath: '/repo/service-alpha',
    ref: parseIssueReference('acme-org/service-alpha#18'),
  })
  assert.equal(missingUrl.url, 'https://github.com/acme-org/service-alpha/issues/18')

  // Raw stderr with credential URL is never echoed back
  await assert.rejects(
    readGitHubIssue({
      exec: async () => { throw Object.assign(new Error('boom'), { stderr: 'fatal: https://user:super-secret@github.com/acme-org/service-alpha.git denied' }) },
      repoPath: '/repo/service-alpha',
      ref: parseIssueReference('acme-org/service-alpha#18'),
    }),
    error => error.code === 'ISSUE_READ_FAILED' && !error.message.includes('super-secret'),
  )
})

test('intakeStore deduplicates repeated designation, separates startIntent, and appends progress queries only to activity', () => {
  const root = tempDir()
  const file = path.join(root, 'intakes.json')
  const store = openIntakeStore(file)
  const space = boundSpace()
  const ref = parseIssueReference('acme-org/service-alpha#18')
  const model = { provider: 'hive-mock', model: 'mock-echo-2' }

  const first = store.takeOver({ space, ref, issue: openIssue(), sessionId: 'session-main-1', model, startRequested: false })
  assert.equal(first.created, true)
  assert.equal(first.record.mainSessionId, 'session-main-1')
  assert.equal(first.record.startIntent.requested, false)

  const repeat = store.takeOver({ space, ref, issue: openIssue(), sessionId: 'session-main-1', model, startRequested: false })
  assert.equal(repeat.created, false)
  assert.equal(repeat.record.activity.length, 1)

  const query = store.recordProgressQuery({ ref, sessionId: 'session-main-1' })
  assert.equal(query.found, true)
  assert.equal(query.record.activity.length, 2)

  const started = store.takeOver({ space, ref, issue: openIssue(), sessionId: 'session-main-1', model, startRequested: true, startSource: { userSeq: 2, turnSeq: 1, turn: 1, ignored: 'x' } })
  assert.equal(started.created, false)
  assert.equal(started.record.startIntent.requested, true)
  assert.deepEqual(started.record.startIntent.source, { userSeq: 2, turnSeq: 1, turn: 1 })
  assert.equal(started.record.takeover.takenOverAt, first.record.takeover.takenOverAt)

  const reopened = openIntakeStore(file)
  assert.equal(reopened.getTakeover(ref).startIntent.requested, true)
  assert.deepEqual(reopened.getTakeover(ref).startIntent.source, { userSeq: 2, turnSeq: 1, turn: 1 })
  assert.equal(reopened.listTakeovers()[0].activity.length, 3)
  fs.rmSync(root, { recursive: true, force: true })
})

test('executeTakeover derives startIntent from current user instruction even when model omits or forges startRequested', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = boundSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryOf([space])

  // Model omits startRequested=false, but user explicitly said 接管并开工
  const started = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: fakeReadIssue, agent: fakeAgent({ text: '接管 acme-org/service-alpha#18 并开工' }), reference: 'acme-org/service-alpha#18', startRequested: false })
  assert.equal(started.record.startIntent.requested, true)
  assert.deepEqual(started.record.startIntent.source, expectedSource(1, 18), 'startIntent is bound to the exact native user turn, never rediscovered later')
  assert.equal(started.readyToStart, true)
  assert.equal(started.requiresSecondApproval, false)

  // Model passes startRequested=true, but user only discussed takeover -> rejected
  await assert.rejects(
    executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: fakeReadIssue, agent: fakeAgent({ text: '请讨论是否应该接管 acme-org/service-alpha#19？' }), reference: 'acme-org/service-alpha#19', startRequested: true }),
    error => error.code === 'EXPLICIT_INTENT_REQUIRED' && error.message.includes('讨论'),
  )
  // Model passes startRequested=true, but user deferred start -> takeover recorded without startIntent
  const deferred = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: fakeReadIssue, agent: fakeAgent({ text: '接管 acme-org/service-alpha#19，等测试通过以后才能开工。' }), reference: 'acme-org/service-alpha#19', startRequested: true })
  assert.equal(deferred.created, true)
  assert.equal(deferred.record.startIntent.requested, false)
  fs.rmSync(root, { recursive: true, force: true })
})


test('fresh explicit takeover rebinds legacy unbound start intent to the current native turn, idempotently for that same turn', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = boundSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryOf([space])
  const ref = parseIssueReference('acme-org/service-alpha#18')
  const issue = openIssue()
  const legacy = intakeStore.takeOver({ space, ref, issue, sessionId: 'session-main-1', startRequested: true })
  assert.equal(legacy.record.startIntent.requested, true)
  assert.equal(legacy.record.startIntent.source, undefined)
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接管 acme-org/service-alpha#18 并开工' }] } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 4, data: { turn: 2 } },
    { type: 'user/message', seq: 5, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接管 acme-org/service-alpha#18 并开工' }] } },
    { type: 'turn/end', seq: 6, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const agent = fakeAgent({ events })
  const before = intakeStore.getTakeover(ref)
  assert.equal((await verifyStartSource(before, { readEvents: async () => events })).reason, 'source-unbound')
  const rebound = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: fakeReadIssue, agent, reference: 'acme-org/service-alpha#18' })
  assert.equal(rebound.startRecorded, true)
  assert.deepEqual(rebound.record.startIntent.source, expectedSource(2, 18), 'uses the current turn, not an older matching turn in history')
  assert.equal(rebound.record.startIntent.requested, true)
  const verified = await verifyStartSource(rebound.record, { readEvents: async () => events })
  assert.equal(verified.ok, true)
  assert.equal(verified.fingerprint.length > 0, true)
  const afterRebind = intakeStore.getTakeover(ref)
  const repeat = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: fakeReadIssue, agent, reference: 'acme-org/service-alpha#18' })
  assert.equal(repeat.startRecorded, false)
  const afterRepeat = intakeStore.getTakeover(ref)
  assert.deepEqual(afterRepeat.startIntent, afterRebind.startIntent, 'same current turn is idempotent, requestedAt unchanged')
  assert.equal(afterRepeat.activity.length, afterRebind.activity.length, 'no duplicate start-requested activity for same turn')
  fs.rmSync(root, { recursive: true, force: true })
})

test('revoked or deferred old bound source can be rebound only by a fresh explicit current-turn takeover', async () => {
  for (const [number, later, expected] of [[19, '停止 acme-org/service-alpha#19 开工，不要执行。', 'source-revoked'], [20, '稍后再开工 acme-org/service-alpha#20。', 'source-superseded']]) {
    const root = tempDir()
    const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
    const space = boundSpace()
    const listSpaces = () => [space]
    const workspaceRegistry = registryOf([space])
    const ref = parseIssueReference('acme-org/service-alpha#' + number)
    const issue = openIssue({ number, url: 'https://github.com/acme-org/service-alpha/issues/' + number })
    const oldStart = '接管 acme-org/service-alpha#' + number + ' 并开工'
    intakeStore.takeOver({ space, ref, issue, sessionId: 'session-main-1', startRequested: true, startSource: { userSeq: 2, turnSeq: 1, turn: 1 } })
    const events = [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: oldStart }] } },
      { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'turn/start', seq: 4, data: { turn: 2 } },
      { type: 'user/message', seq: 5, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: later }] } },
      { type: 'turn/end', seq: 6, data: { turn: 2, reason: { kind: 'completed' } } },
      { type: 'turn/start', seq: 7, data: { turn: 3 } },
      { type: 'user/message', seq: 8, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: oldStart }] } },
      { type: 'turn/end', seq: 9, data: { turn: 3, reason: { kind: 'completed' } } },
    ]
    const stale = intakeStore.getTakeover(ref)
    assert.equal((await verifyStartSource(stale, { readEvents: async () => events })).reason, expected)
    const rebound = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: async () => issue, agent: fakeAgent({ events }), reference: 'acme-org/service-alpha#' + number })
    assert.equal(rebound.startRecorded, true)
    assert.deepEqual(rebound.record.startIntent.source, expectedSource(3, number))
    const verified = await verifyStartSource(rebound.record, { readEvents: async () => events })
    assert.equal(verified.ok, true, expected + ' old source is replaced by the fresh explicit current turn')
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('fresh takeover rebinds executable children without authorizing their summary root', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = boundSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryOf([space])
  const parentRef = parseIssueReference('acme-org/service-alpha#100')
  const childRef = parseIssueReference('acme-org/service-alpha#101')
  const issues = new Map([
    [parentRef.key, issueFor(parentRef, { title: '主单', subIssues: [{ ...childRef, title: '子单', state: 'OPEN' }] })],
    [childRef.key, issueFor(childRef, { title: '子单' })],
  ])
  const readIssue = async ({ ref }) => issues.get(ref.key)
  const parentIssue = issueFor(parentRef, { title: '主单', subIssues: [{ ...childRef, title: '子单', state: 'OPEN' }] })
  const childIssue = issueFor(childRef, { title: '子单' })
  intakeStore.takeOver({ space, ref: parentRef, issue: parentIssue, sessionId: 'session-main-1', startRequested: true })
  intakeStore.takeOver({ space, ref: childRef, issue: childIssue, sessionId: 'session-main-1', startRequested: true })
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接管 acme-org/service-alpha#100 并开工' }] } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 4, data: { turn: 2 } },
    { type: 'user/message', seq: 5, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接管 acme-org/service-alpha#100 并开工' }] } },
    { type: 'turn/end', seq: 6, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  assert.equal((await verifyStartSource(intakeStore.getTakeover(parentRef), { readEvents: async () => events })).reason, 'source-unbound')
  assert.equal((await verifyStartSource(intakeStore.getTakeover(childRef), { readEvents: async () => events })).reason, 'source-unbound')
  const agent = fakeAgent({ events })
  const result = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent, reference: 'acme-org/service-alpha#100' })
  assert.equal(result.startRecorded, true)
  assert.equal(result.records.length, 2)
  assert.equal((await verifyStartSource(intakeStore.getTakeover(parentRef), { readEvents: async () => events })).reason, 'source-unbound')
  for (const number of [101]) {
    const record = intakeStore.listTakeovers().find(item => item.number === number)
    assert.deepEqual(record.startIntent.source, expectedSource(2, 100), 'legacy unbound parent/child #' + number)
    assert.equal((await verifyStartSource(record, { readEvents: async () => events })).ok, true, 'parent/child #' + number)
  }
  // A second genuinely fresh explicit takeover replaces the still-valid old binding on both parent and planned child.
  events.push(
    { type: 'turn/start', seq: 7, data: { turn: 3 } },
    { type: 'user/message', seq: 8, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接管 acme-org/service-alpha#100 并开工' }] } },
    { type: 'turn/end', seq: 9, data: { turn: 3, reason: { kind: 'completed' } } },
  )
  const rebound = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent, reference: 'acme-org/service-alpha#100' })
  assert.equal(rebound.startRecorded, true)
  assert.equal((await verifyStartSource(intakeStore.getTakeover(parentRef), { readEvents: async () => events })).reason, 'source-unbound')
  for (const number of [101]) {
    const record = intakeStore.listTakeovers().find(item => item.number === number)
    assert.deepEqual(record.startIntent.source, expectedSource(3, 100), 'fresh parent/child #' + number)
    assert.equal((await verifyStartSource(record, { readEvents: async () => events })).ok, true, 'rebound parent/child #' + number)
  }
  const before = intakeStore.listTakeovers().map(record => ({ number: record.number, startIntent: record.startIntent, activity: record.activity.length }))
  const repeat = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent, reference: 'acme-org/service-alpha#100' })
  assert.equal(repeat.startRecorded, false)
  assert.deepEqual(intakeStore.listTakeovers().map(record => ({ number: record.number, startIntent: record.startIntent, activity: record.activity.length })), before)
  fs.rmSync(root, { recursive: true, force: true })
})

test('single repository uses the same semantic decision and keeps registration separate from start', async t => {
  const { take, get } = retakeFixture(t)
  const text = 'acme-org/service-alpha#18 这块弄一下吧'
  const events = [...turnEvents(text), { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } }]
  const interpret = async () => ({ decision: 'allow', ordered: false, startRequested: true })
  const { record } = await take(18, 0, { text, interpret })
  const check = () => verifyStartSource(record, { readEvents: async () => events })
  assert.equal((await check()).ok, true)
  events[1].data.content[0].text = '这是另一件事'
  assert.equal((await check()).ok, false)
  const queued = await take(19, 1, { text: 'acme-org/service-alpha#19 先记下来', interpret: async () => ({ decision: 'allow', ordered: false, startRequested: false }) })
  assert.equal(queued.record.startIntent.requested, false)
  await assert.rejects(take(20, 2, { text: 'acme-org/service-alpha#19 也弄一下', interpret }))
  await take(100, 3, { text: 'acme-org/service-alpha#100 这块弄一下，只接管主单', interpret })
  assert.ok(!get(101))
})

function retakeFixture(t) {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'intakes.json')
  const intakeStore = openIntakeStore(file)
  const space = boundSpace()
  const reference = n => `acme-org/service-alpha#${n}`
  const ref = n => parseIssueReference(reference(n))
  const get = n => openIntakeStore(file).getTakeover(ref(n))
  const cancel = n => intakeStore.cancelIssue({ ...ref(n), spaceId: space.id, intakeId: get(n).id, reason: '调整', closeGitHub: false })
  const take = (n, turn, options = {}) => {
    const events = turnEvents(options.text ?? `接管 ${reference(n)} 并开工`).map(e => ({ ...e, seq: e.seq + 3 * turn, time: Date.now() + 1 }))
    return executeTakeover({ listSpaces: () => [space], workspaceRegistry: registryOf([space]), intakeStore,
      reference: reference(n), agent: fakeAgent({ events }), readIssue: async ({ ref }) => issueFor(ref, ref.number === 100
        ? { subIssues: [{ ...parseIssueReference(reference(101)), title: '子单', state: 'OPEN' }] } : {}), ...options })
  }
  return { take, cancel, get, intakeStore, ref, space, file }
}

test('fresh takeover renews a cancelled ticket once, preserves history, and never inherits the previous START', async t => {
  const { take, cancel, get } = retakeFixture(t)
  const old = await take(18, 0)
  cancel(18)
  await assert.rejects(take(18, 0), /取消|指令/)
  await assert.rejects(take(18, 1, { text: '讨论是否接管 acme-org/service-alpha#18？' }))
  assert.equal(get(18).scope.state, 'cancelled')
  const fresh = await take(18, 2, { text: '重新接管 acme-org/service-alpha#18，暂不开工' })
  assert.notEqual(fresh.record.id, old.record.id)
  assert.equal(fresh.record.startIntent.requested, false)
  assert.equal(get(18).cancellationHistory[0].reason, '调整')
  cancel(18)
  const again = await take(18, 3)
  assert.equal(again.record.scope.state, 'active')
  assert.equal(again.record.startIntent.source.userSeq, 11)
  assert.equal(again.record.queue.ready, true)
  assert.equal((await take(18, 3)).startRecorded, false)
  assert.equal(get(18).cancellationHistory.length, 2)
})

test('fresh child takeover restores only the named plan item and parent takeover never revives a cancelled sibling', async t => {
  const { take, cancel, get, ref } = retakeFixture(t)
  await take(100, 0)
  cancel(101)
  cancel(100)
  await take(100, 1)
  assert.equal(get(100).plan.items[0].included, true)
  assert.equal(get(101).scope.state, 'cancelled')
  const child = await take(101, 2)
  assert.equal(child.record.parentKey, ref(100).key)
  assert.equal(child.startRecorded, true)
  assert.equal(get(100).plan.items.find(i => i.key === ref(101).key).executableScope, 'ready')
  assert.equal(get(101).startIntent.source.userSeq, 8)
})

test('cancellation wins an in-flight takeover and a stale remote response cannot restore a ticket', async t => {
  const { take, cancel, get } = retakeFixture(t)
  await take(18, 0)
  await assert.rejects(take(18, 1, { readIssue: async () => { cancel(18); return openIssue() } }), /取消|变化/)
  assert.equal(get(18).scope.state, 'cancelled')
})

test('retaking only the parent does not restore a retained child START or the previous batch authorization', async t => {
  const { take, cancel, get, intakeStore, ref, space } = retakeFixture(t)
  await take(100, 0)
  const child = ref(101)
  const plan = { version: 1, planId: 'old', items: [{ key: child.key, included: true }], handoff: { ownerEnvelopes: [] } }
  intakeStore.registerPlanHandoff({ space, plan, entries: [{ ref: child }], sessionId: 'session-main-1' })
  assert.equal(get(101).startIntent.requested, true)
  cancel(100)
  await take(100, 1, { text: '重新接管 acme-org/service-alpha#100' })
  assert.equal(get(101).startIntent.requested, false)
  assert.equal(intakeStore.getPlanHandoff({ spaceId: space.id, issueKey: child.key }), undefined)
  await take(100, 2)
  assert.equal(get(101).startIntent.source.userSeq, 8)
})

test('old and undated commands cannot revive a cancelled ticket', async t => {
  const { take, cancel, get } = retakeFixture(t)
  await take(18, 0)
  cancel(18)
  for (const time of [0, undefined]) {
    const events = turnEvents('重新接管 acme-org/service-alpha#18 并开工').map(e => ({ ...e, seq: e.seq + 3, time }))
    await assert.rejects(take(18, 1, { agent: fakeAgent({ events }) }), /取消|指令/)
    assert.equal(get(18).scope.state, 'cancelled')
  }
})

test('retry after an intake write failure keeps one archived execution and its original session', async t => {
  const { take, cancel, get, ref, space, file } = retakeFixture(t)
  const first = await take(18, 0)
  const executionStore = openExecutionStore(path.join(path.dirname(file), 'executions.json'))
  const slot = { status: 'granted', slotId: 'old', spaceId: space.id, issueKey: ref(18).key }
  const { record } = executionStore.acquireSeat({ space, intake: first.record, slot })
  executionStore.update(record.id, next => {
    next.sessionId = next.originalSessionId = 'old-session'
    next.sessions = [{ sessionId: 'old-session', openedAt: new Date().toISOString(), reason: 'initial', replaces: null }]
  })
  executionStore.releaseSeat(record.id, { reason: 'stopped:user-cancelled', evidence: {} })
  cancel(18)
  const broken = openIntakeStore(file, { beforeWrite: () => { throw new Error('disk unavailable') } })
  await assert.rejects(take(18, 1, { intakeStore: broken, executionStore }), /disk unavailable/)
  assert.equal(get(18).scope.state, 'cancelled')
  const fresh = await take(18, 2, { executionStore })
  assert.equal(fresh.record.cancellationHistory[0].sessionId, 'old-session')
  assert.equal(executionStore.listArchived().length, 1)
})

test('a takeover awaiting GitHub data does not write an intake after the workspace binding is cleared', async t => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = boundSpace()
  let spaces = [space]
  const pending = executeTakeover({
    listSpaces: () => spaces, workspaceRegistry: registryOf([space]), intakeStore,
    agent: fakeAgent({ text: '接管 acme-org/service-alpha#18 并开工' }), reference: 'acme-org/service-alpha#18',
    async readIssue(options) {
      intakeStore.clearAll()
      spaces = []
      return fakeReadIssue(options)
    },
  })
  await assert.rejects(pending, { code: 'WORKSPACE_MISMATCH' })
  assert.deepEqual(intakeStore.listTakeovers(), [])
})

test('readCurrentTurn boundary: a new turn without a real user message cannot reuse old takeover authorization', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = boundSpace()
  const workspaceRegistry = registryOf([space])

  const automatedAgent = fakeAgent({
    id: 'session-main-1',
    events: [
      ...turnEvents('接管 acme-org/service-alpha#18'),
      { type: 'turn/end', seq: 9, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'turn/start', seq: 10, data: { turn: 2 } },
      { type: 'user/message', seq: 11, data: { role: 'user', source: { kind: 'relay', form: 'relay' }, content: [{ type: 'text', text: '接管 acme-org/service-alpha#18' }] } },
      { type: 'user/message', seq: 12, data: { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'runtime snapshot' }] } },
    ],
  })
  await assert.rejects(
    executeTakeover({ listSpaces: () => [space], workspaceRegistry, intakeStore, readIssue: fakeReadIssue, agent: automatedAgent, reference: 'acme-org/service-alpha#18' }),
    error => error.code === 'EXPLICIT_INTENT_REQUIRED',
  )
  assert.equal(intakeStore.listTakeovers().length, 0)
  fs.rmSync(root, { recursive: true, force: true })
})

test('native workspace membership, main-session stickiness, same-remote independent checkouts, and cross-space query guard', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const spaceA = boundSpace({ _sessionIds: ['session-main-1', 'session-other'] })
  const spaceB = boundSpace({
    id: 'space-2',
    name: 'Beta 独立检出空间',
    _sessionIds: ['session-beta-1'],
    repo: {
      ...boundSpace().repo,
      workspaceId: 'ws-2',
      workspacePath: '/repo/service-alpha-work',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      owner: { id: 'owner-2', role: 'repo-owner', sessionId: null },
    },
  })
  const spaces = [spaceA, spaceB]
  const listSpaces = () => spaces
  const workspaceRegistry = registryOf(spaces)

  // Same remote in two independent checkouts: locate by native workspace membership first, not ambiguity
  const takenA = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: fakeReadIssue, agent: fakeAgent({ text: '接管 acme-org/service-alpha#18' }), reference: 'acme-org/service-alpha#18' })
  assert.equal(takenA.record.spaceId, 'space-1')

  // Another ordinary session in the same workspace cannot take over a different issue or overwrite mainSessionId
  await assert.rejects(
    executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: fakeReadIssue, agent: fakeAgent({ id: 'session-other', text: '接管 acme-org/service-alpha#19' }), reference: 'acme-org/service-alpha#19' }),
    error => error.code === 'MAIN_SESSION_MISMATCH',
  )
  // Subagent or session merely spoofing header.cwd is not a native workspace member
  await assert.rejects(
    executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: fakeReadIssue, agent: fakeAgent({ id: 'session-spoofed', text: '接管 acme-org/service-alpha#19' }), reference: 'acme-org/service-alpha#19' }),
    error => error.code === 'WORKSPACE_MISMATCH',
  )

  // Cross-space progress query is rejected without appending activity
  const beforeQuery = intakeStore.getTakeover(parseIssueReference('acme-org/service-alpha#18')).activity.length
  await assert.rejects(
    executeProgressQuery({ listSpaces, workspaceRegistry, intakeStore, agent: fakeAgent({ id: 'session-beta-1', cwd: '/repo/service-alpha-work', text: '查询 acme-org/service-alpha#18 进度' }), reference: 'acme-org/service-alpha#18' }),
    error => error.code === 'SPACE_ACCESS_DENIED',
  )
  assert.equal(intakeStore.getTakeover(parseIssueReference('acme-org/service-alpha#18')).activity.length, beforeQuery)

  // Owner workspace can query its own intake
  const ownQuery = await executeProgressQuery({ listSpaces, workspaceRegistry, intakeStore, agent: fakeAgent({ text: '查询 acme-org/service-alpha#18 进度' }), reference: 'acme-org/service-alpha#18' })
  assert.equal(ownQuery.found, true)
  assert.equal(ownQuery.record.spaceId, 'space-1')
  fs.rmSync(root, { recursive: true, force: true })
})

test('a progress query refreshes the ledger lifecycle state from the live read-only issue entry', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const spaces = [boundSpace()]
  const listSpaces = () => spaces
  const workspaceRegistry = registryOf(spaces)
  const readOpen = async () => openIssue()
  const ref = parseIssueReference('acme-org/service-alpha#18')
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: readOpen, agent: fakeAgent({ text: '接管 acme-org/service-alpha#18' }), reference: 'acme-org/service-alpha#18' })
  assert.equal(intakeStore.getTakeover(ref).issueState, 'OPEN')

  // The remote issue was closed in the meantime; the query's live read-only entry refreshes the ledger.
  const readClosed = async () => openIssue({ state: 'CLOSED', updatedAt: '2026-12-21T12:00:00Z', closedAt: '2026-12-21T12:00:00Z' })
  const query = await executeProgressQuery({ listSpaces, workspaceRegistry, intakeStore, readIssue: readClosed, agent: fakeAgent({ text: '查询 acme-org/service-alpha#18 进度' }), reference: 'acme-org/service-alpha#18' })
  assert.equal(query.found, true)
  assert.equal(query.issueState, 'CLOSED')
  const refreshed = intakeStore.getTakeover(ref)
  assert.equal(refreshed.issueState, 'CLOSED')
  assert.ok(refreshed.activity.some(item => item.type === 'issue-state-refreshed' && item.state === 'CLOSED'))

  // A failing live read never blocks the read-only query nor rewrites the known state.
  const readFailing = async () => { throw new IssueIntakeError('ISSUE_READ_FAILED', 'network down') }
  const stillClosed = await executeProgressQuery({ listSpaces, workspaceRegistry, intakeStore, readIssue: readFailing, agent: fakeAgent({ text: '查询 acme-org/service-alpha#18 进度' }), reference: 'acme-org/service-alpha#18' })
  assert.equal(stillClosed.found, true)
  assert.equal(stillClosed.issueState, 'CLOSED')
  const staleOpen = await executeProgressQuery({ listSpaces, workspaceRegistry, intakeStore, readIssue: readOpen, agent: fakeAgent({ text: '查询 acme-org/service-alpha#18 进度' }), reference: 'acme-org/service-alpha#18' })
  assert.equal(staleOpen.issueState, 'CLOSED')
  assert.equal(staleOpen.record.issueUpdatedAt, '2026-12-21T12:00:00Z')
  fs.rmSync(root, { recursive: true, force: true })
})

test('corrupt or duplicate persisted intakes fail closed on load', () => {
  const root = tempDir()
  const file = path.join(root, 'intakes.json')
  fs.writeFileSync(file, JSON.stringify({ version: 1, intakes: [{ id: 'a', spaceId: 's1' }] }))
  assert.throws(() => openIntakeStore(file), /invalid intake record/)
  fs.rmSync(root, { recursive: true, force: true })
})

test('indirect, conditional-takeover, reported-speech and conflicting commands are rejected before any issue read or state write', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = boundSpace()
  const workspaceRegistry = registryOf([space])
  let reads = 0
  const countingReadIssue = async () => { reads += 1; return openIssue() }

  for (const text of [
    '如果测试能通过才接管 acme-org/service-alpha#18',
    '他原话是：接管 acme-org/service-alpha#18',
    '接管 acme-org/service-alpha#18。等测试通过。暂不接管 acme-org/service-alpha#18',
  ]) {
    await assert.rejects(
      executeTakeover({ listSpaces: () => [space], workspaceRegistry, intakeStore, readIssue: countingReadIssue, agent: fakeAgent({ text }), reference: 'acme-org/service-alpha#18' }),
      error => error.code === 'EXPLICIT_INTENT_REQUIRED'
        && error.message.includes('acme-org/service-alpha#18')
        && !error.message.includes('请发送明确指令'),
    )
  }
  assert.equal(reads, 0)
  assert.equal(intakeStore.listTakeovers().length, 0)
  fs.rmSync(root, { recursive: true, force: true })
})

test('concurrent takeovers from two sessions serialize at commit so the first committed main session cannot be overwritten', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = boundSpace({ _sessionIds: ['session-main-1', 'session-other'] })
  const listSpaces = () => [space]
  const workspaceRegistry = registryOf([space])

  let releaseFirst
  const firstGate = new Promise(resolve => { releaseFirst = resolve })
  let secondStarted
  const secondDidStart = new Promise(resolve => { secondStarted = resolve })

  // Session A starts readIssue first but responds late; Session B responds first.
  const slowIssue = async () => { await firstGate; return openIssue({ number: 18, url: 'https://github.com/acme-org/service-alpha/issues/18' }) }
  const fastIssue = async () => { secondStarted(); return openIssue({ number: 19, url: 'https://github.com/acme-org/service-alpha/issues/19' }) }

  const callA = executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: slowIssue, agent: fakeAgent({ id: 'session-main-1', text: '接管 acme-org/service-alpha#18' }), reference: 'acme-org/service-alpha#18' })
  const callB = executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: fastIssue, agent: fakeAgent({ id: 'session-other', text: '接管 acme-org/service-alpha#19' }), reference: 'acme-org/service-alpha#19' })
  await secondDidStart
  await new Promise(resolve => setImmediate(resolve))
  releaseFirst()

  const [resA, resB] = await Promise.allSettled([callA, callB])
  assert.equal(resA.status, 'rejected')
  assert.equal(resA.reason.code, 'MAIN_SESSION_MISMATCH')
  assert.equal(resB.status, 'fulfilled')
  assert.equal(resB.value.record.mainSessionId, 'session-other')
  assert.equal(intakeStore.listTakeovers().length, 1)
  fs.rmSync(root, { recursive: true, force: true })
})
function issueFor(ref, overrides = {}) {
  return openIssue({
    number: ref.number,
    title: '工单 ' + ref.number,
    url: 'https://' + ref.repoKey + '/issues/' + ref.number,
    ...overrides,
  })
}

function registryForRepos(repos, sessionIds = ['session-main-1']) {
  const byId = new Map()
  for (const repo of repos) {
    const existing = byId.get(repo.workspaceId)
    byId.set(repo.workspaceId, {
      id: repo.workspaceId,
      path: repo.workspacePath,
      title: repo.workspaceTitle ?? 'workspace',
      sessionIds: existing ? [...existing.sessionIds, ...sessionIds] : [...sessionIds],
    })
  }
  return { get: id => byId.get(id), list: () => [...byId.values()] }
}

function multiRepoSpace() {
  const base = boundSpace().repo
  const coord = {
    ...base,
    workspaceId: 'ws-coord',
    workspacePath: '/repo/coord',
    repoName: 'coord',
    displayName: 'coord',
    remote: { name: 'origin', url: 'https://github.com/acme-org/coord.git', host: 'github.com', owner: 'acme-org', repo: 'coord' },
    owner: { id: 'owner-coord', role: 'repo-owner', displayName: 'coord 仓库负责人', sessionId: null },
  }
  const business = {
    ...base,
    workspaceId: 'ws-biz',
    workspacePath: '/repo/business',
    repoName: 'service',
    displayName: 'service',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
    owner: { id: 'owner-biz', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
  }
  return { id: 'space-home', name: 'Home 空间', multiRepoMode: true, repo: null, coordinationRepo: coord, businessRepos: [business] }
}

test('issue body references are split into explicit child relations and ordinary mentions', () => {
  const base = parseIssueReference('acme-org/service-alpha#100')
  const body = [
    '- [ ] #101',
    '- [x] https://github.com/acme-org/service-alpha/issues/102',
    '子单：other-owner/service-beta#7',
    '另见 #104 与 other-owner/service-beta#18',
    '普通链接 https://github.com/acme-org/service-alpha/issues/105',
  ].join('\n')
  const { explicit, plain } = extractRelatedIssueReferences(body, base)
  assert.deepEqual(explicit.map(item => item.key), [
    'github.com/acme-org/service-alpha#101',
    'github.com/acme-org/service-alpha#102',
    'github.com/other-owner/service-beta#7',
  ])
  assert.deepEqual(plain.map(item => item.key), [
    'github.com/acme-org/service-alpha#104',
    'github.com/other-owner/service-beta#18',
    'github.com/acme-org/service-alpha#105',
  ])
})

test('analyzeUserInstruction derives subset, exclusion and parent-only scope only from explicit clauses', () => {
  const only = analyzeUserInstruction('接管 acme/service#9，只处理 #10 #11')
  assert.equal(only.kind, 'takeover')
  assert.equal(only.scope.mode, 'only')
  assert.deepEqual(only.scope.references.map(ref => ref.key), ['github.com/acme/service#10', 'github.com/acme/service#11'])

  const combined = analyzeUserInstruction('接管 acme/service#9，只处理 #10，排除 #11')
  assert.equal(combined.scope.mode, 'only')
  assert.deepEqual(combined.scope.references.map(ref => ref.key), ['github.com/acme/service#10'])
  assert.deepEqual(combined.scope.excluded.map(ref => ref.key), ['github.com/acme/service#11'])

  const excluded = analyzeUserInstruction('接管 acme/service#9，排除 acme/service#11')
  assert.equal(excluded.scope.mode, 'exclude')
  assert.deepEqual(excluded.scope.excluded.map(ref => ref.key), ['github.com/acme/service#11'])

  const parentOnly = analyzeUserInstruction('接管 acme/service#9，只接管主单')
  assert.equal(parentOnly.scope.mode, 'parent-only')

  assert.equal(analyzeUserInstruction('接管 acme/service#9，只处理 #10，只处理 #11').kind, 'scope-error')
  assert.equal(analyzeUserInstruction('接管 acme/service#9，只接管主单，只处理 #10').kind, 'scope-error')
})

test('single-repo parent takeover expands explicit children, keeps closed items as evidence, ignores ordinary mentions, and reports unbound cross-repo children', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = boundSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryOf([space])
  const parentRef = parseIssueReference('acme-org/service-alpha#100')
  const child101 = parseIssueReference('acme-org/service-alpha#101')
  const child102 = parseIssueReference('acme-org/service-alpha#102')
  const child103 = parseIssueReference('acme-org/service-alpha#103')
  const plain104 = parseIssueReference('acme-org/service-alpha#104')
  const cross201 = parseIssueReference('other-owner/service-beta#201')
  const readKeys = []
  const issues = new Map([
    [parentRef.key, issueFor(parentRef, {
      title: '主单 · 多子单',
      subIssues: [
        { ...child101, title: '子单 101', state: 'OPEN' },
        { ...child102, title: '子单 102', state: 'OPEN' },
        { ...cross201, title: '跨仓子单 201', state: 'OPEN' },
      ],
      related: {
        explicit: [{ ...child102, relation: 'task-list' }, { ...child103, relation: 'task-list' }],
        plain: [plain104],
      },
    })],
    [child101.key, issueFor(child101, { title: '子单 101' })],
    [child102.key, issueFor(child102, { title: '子单 102' })],
    [child103.key, issueFor(child103, { title: '已关闭子单', state: 'CLOSED' })],
    [plain104.key, issueFor(plain104, { title: '普通引用不应读取' })],
  ])
  const readIssue = async ({ ref }) => {
    readKeys.push(ref.key)
    const issue = issues.get(ref.key)
    if (!issue) throw new Error('unexpected read ' + ref.key)
    return issue
  }

  const agent = fakeAgent({ text: '接管 acme-org/service-alpha#100' })
  const result = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent, reference: 'acme-org/service-alpha#100' })

  assert.equal(result.plan.scope.mode, 'all')
  assert.deepEqual(result.plan.items.filter(item => item.included).map(item => item.key), [parentRef.key, child101.key, child102.key])
  assert.deepEqual(result.plan.items.filter(item => item.role === 'evidence').map(item => item.key), [child103.key])
  assert.deepEqual(result.plan.items.filter(item => item.role === 'gap').map(item => item.key), [cross201.key])
  assert.deepEqual(result.plan.ignored.map(item => item.key), [plain104.key])
  assert.equal(readKeys.includes(plain104.key), false)
  assert.equal(readKeys.includes(cross201.key), false)
  const records = intakeStore.listTakeovers()
  assert.equal(records.length, 3)
  assert.equal(records.some(record => record.number === 103), false)
  assert.equal(records.every(record => record.mainSessionId === 'session-main-1'), true)
  assert.equal(records.find(record => record.number === 101).parentKey, parentRef.key)

  const idsBefore = records.map(record => record.id).sort()
  const repeat = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent, reference: 'acme-org/service-alpha#100' })
  assert.equal(repeat.created, false)
  assert.deepEqual(intakeStore.listTakeovers().map(record => record.id).sort(), idsBefore)
  assert.equal(intakeStore.listTakeovers().every(record => record.activity.length === 1), true)

  const query = await executeProgressQuery({ listSpaces, workspaceRegistry, intakeStore, agent, reference: 'acme-org/service-alpha#100' })
  assert.equal(query.found, true)
  assert.equal(query.record.plan.items.filter(item => item.included).length, 3)
  fs.rmSync(root, { recursive: true, force: true })
})

test('subset and exclusion limit parent expansion without taking over other children', async () => {
  const runCase = async (text, expectedNumbers) => {
    const root = tempDir()
    const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
    const space = boundSpace()
    const listSpaces = () => [space]
    const workspaceRegistry = registryOf([space])
    const parentRef = parseIssueReference('acme-org/service-alpha#110')
    const refs = [111, 112, 113].map(number => parseIssueReference('acme-org/service-alpha#' + number))
    const issues = new Map([
      [parentRef.key, issueFor(parentRef, { subIssues: refs.map(ref => ({ ...ref, title: '子单 ' + ref.number, state: 'OPEN' })) })],
      ...refs.map(ref => [ref.key, issueFor(ref, { title: '子单 ' + ref.number })]),
    ])
    const readIssue = async ({ ref }) => issues.get(ref.key)
    const result = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent({ text }), reference: 'acme-org/service-alpha#110' })
    assert.deepEqual(intakeStore.listTakeovers().map(record => record.number).sort((a, b) => a - b), expectedNumbers)
    assert.equal(result.plan.items.filter(item => item.included).length, expectedNumbers.length)
    fs.rmSync(root, { recursive: true, force: true })
    return result
  }
  const only = await runCase('接管 acme-org/service-alpha#110，只处理 #111', [110, 111])
  assert.equal(only.plan.items.find(item => item.number === 112).included, false)
  await runCase('接管 acme-org/service-alpha#110，排除 #112', [110, 111, 113])
  const parentOnly = await runCase('接管 acme-org/service-alpha#110，只接管主单', [110])
  assert.equal(parentOnly.plan.items.length, 1)
})

test('multi-repo parent in coordination repo expands a child in a bound business repo and distinguishes same issue numbers', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = multiRepoSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryForRepos([space.coordinationRepo, ...space.businessRepos])
  const parentRef = parseIssueReference('acme-org/coord#18')
  const childRef = parseIssueReference('acme-org/service#18')
  const issues = new Map([
    [parentRef.key, issueFor(parentRef, { title: '协调仓主单', subIssues: [{ ...childRef, title: '业务仓同号子单', state: 'OPEN' }] })],
    [childRef.key, issueFor(childRef, { title: '业务仓同号子单' })],
  ])
  const readIssue = async ({ ref, repoPath }) => {
    assert.equal(repoPath, ref.repo === 'coord' ? '/repo/coord' : '/repo/business')
    return issues.get(ref.key)
  }
  const result = await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore, readIssue,
    agent: fakeAgent({ cwd: '/repo/coord', text: '接管 acme-org/coord#18' }),
    reference: 'acme-org/coord#18',
  })
  assert.equal(result.plan.items.filter(item => item.included).length, 2)
  const records = intakeStore.listTakeovers()
  assert.deepEqual(records.map(record => record.repoKey + '#' + record.number).sort(), ['github.com/acme-org/coord#18', 'github.com/acme-org/service#18'])
  assert.equal(records.find(record => record.repoKey === 'github.com/acme-org/service').mainSessionId, 'session-main-1')
  assert.equal(records.find(record => record.repoKey === 'github.com/acme-org/coord').parentKey, null)
  assert.equal(records.find(record => record.repoKey === 'github.com/acme-org/service').parentKey, parentRef.key)
  fs.rmSync(root, { recursive: true, force: true })
})
test('scope parsing consumes the complete list and clarifies missing or damaged lists before any write', async () => {
  const multi = analyzeUserInstruction('接管 acme-org/service-alpha#9，排除 #10, #11')
  assert.equal(multi.kind, 'takeover')
  assert.deepEqual(multi.scope.excluded.map(ref => ref.number), [10, 11])
  for (const text of [
    '接管 acme-org/service-alpha#9，只处理',
    '接管 acme-org/service-alpha#9，排除未明确的子单',
    '接管 acme-org/service-alpha#9，只处理 #10, #abc',
  ]) {
    assert.equal(analyzeUserInstruction(text).kind, 'scope-error', text)
  }

  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = boundSpace()
  let reads = 0
  await assert.rejects(
    executeTakeover({
      listSpaces: () => [space],
      workspaceRegistry: registryOf([space]),
      intakeStore,
      readIssue: async () => { reads += 1; return openIssue() },
      agent: fakeAgent({ text: '接管 acme-org/service-alpha#9，只处理' }),
      reference: 'acme-org/service-alpha#9',
    }),
    error => error.code === 'EXPLICIT_INTENT_REQUIRED' && error.message.includes('限定短语无法完整解析'),
  )
  assert.equal(reads, 0)
  assert.equal(intakeStore.listTakeovers().length, 0)
  fs.rmSync(root, { recursive: true, force: true })
})

test('task entries count only when the item itself is an issue reference; fenced examples and prose mentions do not', () => {
  const base = parseIssueReference('acme-org/service-alpha#100')
  const body = [
    '- [ ] 复查发布日志，参考 #12',
    '- [ ] #14 修复登录',
    '- [ ] https://github.com/acme-org/service-alpha/issues/16',
    '- [ ]',
    '~~~md',
    '- [ ] #13',
    '参考 #15',
    '~~~',
    '子单：#17，依赖 #18',
  ].join('\n')
  const { explicit, plain } = extractRelatedIssueReferences(body, base)
  assert.deepEqual(explicit.map(item => item.key), [
    'github.com/acme-org/service-alpha#14',
    'github.com/acme-org/service-alpha#16',
    'github.com/acme-org/service-alpha#17',
  ])
  assert.deepEqual(plain.map(item => item.key), [
    'github.com/acme-org/service-alpha#12',
    'github.com/acme-org/service-alpha#18',
  ])
  assert.equal([...explicit, ...plain].some(item => item.number === 13 || item.number === 15), false)
})

test('incomplete gh nodes never assume same repo and truncated relations become gaps', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = boundSpace()
  const parentRef = parseIssueReference('acme-org/service-alpha#100')
  const childRef = parseIssueReference('acme-org/service-alpha#101')
  const readKeys = []
  const issues = new Map([
    [parentRef.key, issueFor(parentRef, {
      subIssues: [{ ...childRef, title: '可读子单', state: 'OPEN' }, { number: 999, title: '无完整身份', state: 'OPEN' }],
      subIssuesTotal: 3,
    })],
    [childRef.key, issueFor(childRef, { title: '可读子单' })],
  ])
  const readIssue = async ({ ref }) => {
    readKeys.push(ref.key)
    const issue = issues.get(ref.key)
    if (!issue) throw new Error('unexpected read ' + ref.key)
    return issue
  }
  const result = await executeTakeover({
    listSpaces: () => [space], workspaceRegistry: registryOf([space]), intakeStore, readIssue,
    agent: fakeAgent({ text: '接管 acme-org/service-alpha#100' }), reference: 'acme-org/service-alpha#100',
  })
  assert.equal(result.plan.items.filter(item => item.included).length, 2)
  assert.equal(result.plan.items.some(item => item.key === 'unresolved#999' && item.role === 'gap'), true)
  assert.equal(result.plan.items.some(item => item.role === 'gap' && item.missing.some(m => m.includes('原生子单列表不完整'))), true)
  assert.equal(readKeys.includes('github.com/acme-org/service-alpha#999'), false)
  assert.equal(intakeStore.listTakeovers().length, 2)
  fs.rmSync(root, { recursive: true, force: true })
})

test('included children keep full dependency keys and gaps; a blocked authorized child is not ready but keeps start intent', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = boundSpace()
  const parentRef = parseIssueReference('acme-org/service-alpha#100')
  const childRef = parseIssueReference('acme-org/service-alpha#130')
  const depRef = parseIssueReference('acme-org/service-alpha#99')
  const issues = new Map([
    [parentRef.key, issueFor(parentRef, { subIssues: [{ ...childRef, title: '有前置的子单', state: 'OPEN' }] })],
    [childRef.key, issueFor(childRef, {
      title: '有前置的子单',
      blockedBy: [{ ...depRef, title: '前置工单', state: 'OPEN' }, { number: 98, title: '无身份前置', state: 'OPEN' }],
      blockedByTotal: 3,
    })],
  ])
  const readIssue = async ({ ref }) => issues.get(ref.key)
  const result = await executeTakeover({
    listSpaces: () => [space], workspaceRegistry: registryOf([space]), intakeStore, readIssue,
    agent: fakeAgent({ text: '接管 acme-org/service-alpha#100 并开工' }), reference: 'acme-org/service-alpha#100',
  })
  const item = result.plan.items.find(entry => entry.number === 130)
  assert.deepEqual(item.dependencies, ['github.com/acme-org/service-alpha#99'])
  assert.notEqual(item.executableScope, 'ready')
  assert.equal(item.missing.some(m => m.includes('前置工单列表不完整')), true)
  assert.equal(item.missing.some(m => m.includes('#98')), true)
  const record = intakeStore.listTakeovers().find(entry => entry.number === 130)
  assert.equal(record.startIntent.requested, true)
  assert.equal(record.activity.some(entry => entry.type === 'start-requested'), true)
  fs.rmSync(root, { recursive: true, force: true })
})

test('a business-repo session cannot claim the space main session, and the coordination parent still works', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = multiRepoSpace()
  const coordSession = 'session-main-1'
  const bizSession = 'session-biz'
  const workspaceRegistry = {
    get: id => id === space.coordinationRepo.workspaceId
      ? { id, path: space.coordinationRepo.workspacePath, sessionIds: [coordSession] }
      : id === space.businessRepos[0].workspaceId
        ? { id, path: space.businessRepos[0].workspacePath, sessionIds: [bizSession] }
        : undefined,
    list: () => [],
  }
  const listSpaces = () => [space]
  const bizRef = parseIssueReference('acme-org/service#30')
  const parentRef = parseIssueReference('acme-org/coord#18')
  const childRef = parseIssueReference('acme-org/service#18')
  const issues = new Map([
    [bizRef.key, issueFor(bizRef, { title: '业务仓工单' })],
    [parentRef.key, issueFor(parentRef, { title: '协调仓主单', subIssues: [{ ...childRef, title: '业务仓同号子单', state: 'OPEN' }] })],
    [childRef.key, issueFor(childRef, { title: '业务仓同号子单' })],
  ])
  const readIssue = async ({ ref }) => issues.get(ref.key)

  const bizResult = await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore, readIssue,
    agent: fakeAgent({ id: bizSession, cwd: '/repo/business', text: '接管 acme-org/service#30' }),
    reference: 'acme-org/service#30',
  })
  assert.equal(bizResult.record.mainSessionId, null)

  await assert.rejects(
    executeTakeover({
      listSpaces, workspaceRegistry, intakeStore, readIssue,
      agent: fakeAgent({ id: bizSession, cwd: '/repo/business', text: '接管 acme-org/coord#18' }),
      reference: 'acme-org/coord#18',
    }),
    error => error.code === 'REPO_NOT_BOUND',
  )

  const coordResult = await executeTakeover({
    listSpaces, workspaceRegistry, intakeStore, readIssue,
    agent: fakeAgent({ id: coordSession, cwd: '/repo/coord', text: '接管 acme-org/coord#18' }),
    reference: 'acme-org/coord#18',
  })
  assert.equal(coordResult.record.mainSessionId, coordSession)
  const records = intakeStore.listTakeovers()
  assert.equal(records.some(record => record.repoKey === 'github.com/acme-org/coord' && record.number === 18), true)
  assert.equal(records.some(record => record.repoKey === 'github.com/acme-org/service' && record.number === 18), true)
  assert.equal(records.find(record => record.repoKey === 'github.com/acme-org/service' && record.number === 30).mainSessionId, null)
  const { resolveMainTarget } = await import('../plugin/dsh-ghost-hive/lib/main-target.js')
  const { collectReadyQueue } = await import('../plugin/dsh-ghost-hive/lib/ready-queue.js')
  const target = id => resolveMainTarget({ store: { getSpace: () => space }, intakeStore, workspaceRegistry,
    agent: fakeAgent({ id, cwd: '/repo/business', text: '' }), reference: 'acme-org/service#30', requirePlan: false })
  assert.equal(target(bizSession).repoBinding.workspaceId, space.businessRepos[0].workspaceId)
  assert.throws(() => target(coordSession), { code: 'MAIN_SESSION_MISMATCH' })
  const repeated = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue,
    agent: fakeAgent({ id: bizSession, cwd: '/repo/business', text: '接管 acme-org/service#18 并开工' }), reference: 'acme-org/service#18' })
  assert.equal(repeated.record.parentKey, parentRef.key)
  assert.equal(repeated.startRecorded, false)
  assert.deepEqual(intakeStore.getTakeover(childRef), records.find(item => item.parentKey === parentRef.key))
  const coordOnly = parseIssueReference('acme-org/coord#90')
  issues.set(coordOnly.key, issueFor(coordOnly))
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue,
    agent: fakeAgent({ id: coordSession, cwd: '/repo/coord', text: '接管 acme-org/coord#90 并开工' }), reference: 'acme-org/coord#90' })
  assert.ok(collectReadyQueue(intakeStore.listTakeovers()).every(item => item.repoKey !== coordOnly.repoKey))
  const root2 = parseIssueReference('acme-org/coord#91')
  issues.set(root2.key, issueFor(root2, { subIssues: [{ ...bizRef, state: 'OPEN' }] }))
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue,
    agent: fakeAgent({ id: coordSession, cwd: '/repo/coord', text: '接管 acme-org/coord#91' }), reference: 'acme-org/coord#91' })
  const adopted = intakeStore.getTakeover(bizRef)
  assert.equal(adopted.id, bizResult.record.id)
  assert.equal(adopted.parentKey, root2.key)
  assert.throws(() => target(bizSession), { code: 'MAIN_IDENTITY_MISMATCH' })
  assert.equal(adopted.mainSessionId, coordSession)
  assert.equal(adopted.standalone, undefined)
  const businessRoot = parseIssueReference('acme-org/service#76')
  const crossChild = parseIssueReference('acme-org/coord#77')
  issues.set(businessRoot.key, issueFor(businessRoot, { subIssues: [{ ...crossChild, state: 'OPEN' }] }))
  issues.set(crossChild.key, issueFor(crossChild))
  await assert.rejects(executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue,
    agent: fakeAgent({ id: bizSession, cwd: '/repo/business', text: '接管 acme-org/service#76 并开工' }), reference: 'acme-org/service#76' }), { code: 'COORDINATION_REQUIRED' })
  assert.ok(!intakeStore.getTakeover(crossChild))
  assert.deepEqual(adopted.activity.find(event => event.type === 'ownership-adopted').previousStandalone, bizResult.record.standalone)
  fs.rmSync(root, { recursive: true, force: true })
})

test('a progress query with an effective dependency plan refreshes this issue lifecycle and re-checks dependencies in one transaction', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = boundSpace()
  const spaces = [space]
  const parentRef = parseIssueReference('acme-org/service-alpha#100')
  const childRef = parseIssueReference('acme-org/service-alpha#130')
  const depRef = parseIssueReference('acme-org/service-alpha#99')
  const issues = new Map([
    [parentRef.key, issueFor(parentRef, { subIssues: [{ ...childRef, title: '有前置的子单', state: 'OPEN' }] })],
    [childRef.key, issueFor(childRef, { title: '有前置的子单', blockedBy: [{ ...depRef, title: '前置工单', state: 'OPEN' }] })],
    [depRef.key, issueFor(depRef, { title: '前置工单' })],
  ])
  const readIssue = async ({ ref }) => issues.get(ref.key)
  await executeTakeover({
    listSpaces: () => spaces, workspaceRegistry: registryOf(spaces), intakeStore, readIssue,
    agent: fakeAgent({ text: '接管 acme-org/service-alpha#100' }), reference: 'acme-org/service-alpha#100',
  })
  const query = (reader = readIssue) => executeProgressQuery({
    listSpaces: () => spaces, workspaceRegistry: registryOf(spaces), intakeStore, readIssue: reader,
    agent: fakeAgent({ text: '查询 acme-org/service-alpha#100 进度' }), reference: 'acme-org/service-alpha#100',
  })

  // The root issue closes remotely while the plan still has a dependency to re-check.
  const closedAt = '2026-12-22T09:00:00Z'
  issues.set(parentRef.key, issueFor(parentRef, { state: 'CLOSED', updatedAt: closedAt, closedAt }))
  const before = intakeStore.getTakeover(parentRef).activity.length
  const result = await query()
  assert.equal(result.issueState, 'CLOSED')
  assert.ok(result.recheck && result.recheck.checked >= 1)
  let record = intakeStore.getTakeover(parentRef)
  assert.equal(record.issueState, 'CLOSED')
  assert.equal(record.issueUpdatedAt, closedAt)
  const appended = record.activity.slice(before)
  assert.equal(appended.filter(item => item.type === 'progress-query').length, 1)
  assert.equal(appended.some(item => item.type === 'issue-state-refreshed' && item.state === 'CLOSED'), true)

  // A stale read (older updatedAt, still OPEN) and a failed read never roll the state back.
  issues.set(parentRef.key, issueFor(parentRef, { state: 'OPEN', updatedAt: '2026-12-21T10:00:00Z' }))
  assert.equal((await query()).issueState, 'CLOSED')
  const failing = async ({ ref }) => {
    if (ref.key === parentRef.key) throw new IssueIntakeError('ISSUE_READ_FAILED', 'network down')
    return issues.get(ref.key)
  }
  assert.equal((await query(failing)).issueState, 'CLOSED')
  record = intakeStore.getTakeover(parentRef)
  assert.equal(record.issueState, 'CLOSED')
  assert.equal(record.issueUpdatedAt, closedAt)
  fs.rmSync(root, { recursive: true, force: true })
})
