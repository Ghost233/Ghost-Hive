import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference, readIssueCloseEvents } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, executeExternalChangeCheck } from '../plugin/dsh-ghost-hive/lib/intake.js'
import { classifyBodyChanges, classifyClose } from '../plugin/dsh-ghost-hive/lib/external-change.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-external-test-'))
}

function boundSpace() {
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
  }
}

function registryOf(space) {
  return {
    get: id => id === space.repo.workspaceId ? { id, path: space.repo.workspacePath, title: 'workspace', sessionIds: ['session-main-1'] } : undefined,
    list: () => [{ id: space.repo.workspaceId, path: space.repo.workspacePath, title: 'workspace', sessionIds: ['session-main-1'] }],
  }
}

function fakeAgent(text) {
  return {
    session: {
      id: 'session-main-1',
      header: { id: 'session-main-1', cwd: '/repo/service-alpha' },
      readEvents: async () => [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
      ],
    },
    model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo' }) },
  }
}

function issueFor(ref, overrides = {}) {
  return {
    number: ref.number,
    title: '工单 ' + ref.number,
    body: '## 要构建什么\n基础正文。',
    bodyExcerpt: '## 要构建什么\n基础正文。',
    bodyTruncated: false,
    state: 'OPEN',
    labels: ['ready-for-agent'],
    url: 'https://' + ref.repoKey + '/issues/' + ref.number,
    author: 'ghost233',
    updatedAt: '2026-12-21T10:00:00Z',
    closedAt: null,
    subIssues: [],
    parent: null,
    related: { explicit: [], plain: [] },
    ...overrides,
  }
}

function setup() {
  const root = tempDir()
  const file = path.join(root, 'intakes.json')
  const space = boundSpace()
  return { root, file, space, intakeStore: openIntakeStore(file), listSpaces: () => [space], workspaceRegistry: registryOf(space) }
}

test('body changes: typos and supplements are informational; expansion, removal and lowered acceptance need confirmation', () => {
  const before = [
    '## 要构建什么',
    '实现外部变更核对。',
    '## 验收标准',
    '- [ ] 错字可参考。',
    '- [ ] 必须校验输入。',
  ].join('\n')
  const typoAndSupplement = before.replace('实现外部变更核对。', '实现外部变更校对。') + '\n参考资料：历史讨论链接。'
  const info = classifyBodyChanges({ before, after: typoAndSupplement })
  assert.ok(info.length > 0)
  assert.equal(info.every(item => item.severity === 'info'), true, JSON.stringify(info))

  const expanded = classifyBodyChanges({ before, after: before + '\n新增功能：支持批量导出。' })
  assert.equal(expanded.some(item => item.severity === 'confirm'), true)

  const removed = classifyBodyChanges({ before, after: before.replace('\n- [ ] 必须校验输入。', '') })
  assert.equal(removed.some(item => item.kind === 'acceptance-removed'), true)

  const lowered = classifyBodyChanges({ before, after: before.replace('必须校验输入', '可选校验输入') })
  assert.equal(lowered.some(item => item.severity === 'confirm'), true)

  // A one-character change in acceptance/interface text is not a safe typo.
  const readToWrite = classifyBodyChanges({ before: '## 验收标准\n验收：负责人只提供读操作。', after: '## 验收标准\n验收：负责人只提供写操作。' })
  assert.equal(readToWrite.some(item => item.severity === 'confirm'), true, JSON.stringify(readToWrite))
  const getToPut = classifyBodyChanges({ before: '## 接口\n接口：使用 GET /api/status 查询当前用户信息。', after: '## 接口\n接口：使用 PUT /api/status 查询当前用户信息。' })
  assert.equal(getToPut.some(item => item.severity === 'confirm'), true, JSON.stringify(getToPut))

  // An explicit note stays informational only when it is not about acceptance/interface/permission content.
  const noteOnly = classifyBodyChanges({ before: '## 验收标准\n- [ ] 必须校验。', after: '## 验收标准\n- [ ] 必须校验。\n说明：历史讨论链接。' })
  assert.equal(noteOnly.every(item => item.severity === 'info'), true, JSON.stringify(noteOnly))
  const noteAboutInterface = classifyBodyChanges({ before: '## 接口\n说明：使用 GET 查询。', after: '## 接口\n说明：使用 PUT 查询。' })
  assert.equal(noteAboutInterface.some(item => item.severity === 'confirm'), true, JSON.stringify(noteAboutInterface))

  // Known pure formatting remains informational.
  const formatOnly = classifyBodyChanges({ before: '## 背景\n这是  一段说明。', after: '## 背景\n这是 一段说明。' })
  assert.equal(formatOnly.length > 0 && formatOnly.every(item => item.severity === 'info'), true, JSON.stringify(formatOnly))

  // Hundreds of changed lines skip expensive pairwise matching and return one bounded confirmation.
  const largeBefore = Array.from({ length: 300 }, (_, index) => 'line ' + index).join('\n')
  const largeAfter = Array.from({ length: 300 }, (_, index) => 'changed ' + index + ' extra').join('\n')
  const large = classifyBodyChanges({ before: largeBefore, after: largeAfter })
  assert.deepEqual(large.map(item => item.kind), ['large-change'])
  assert.equal(large[0].severity, 'confirm')
  assert.equal(large[0].summary.length < 400, true)
})

test('close events keep native numeric IDs exact as opaque strings', async () => {
  const exec = async (file, args) => {
    if (args[2] === 'config') return { code: 1, stdout: '' }
    return { code: 0, stdout: '[[{"id":9007199254740993,"event":"closed","actor":{"login":"alice"},"created_at":"2026-12-21T12:00:00Z"}]]' }
  }
  const events = await readIssueCloseEvents({ exec, repoPath: '/repo/service-alpha', ref: parseIssueReference('acme-org/service-alpha#150') })
  assert.equal(events[0].id, '9007199254740993')
  assert.equal(events[0].event, 'closed')
  assert.equal(events[0].actorLogin, 'alice')
})

test('close classification: same account or unknown source pauses without a Hive receipt; a matching receipt is not misreported', () => {
  const key = 'github.com/acme-org/service-alpha#150'
  const current = { state: 'CLOSED', closedAt: '2026-12-21T12:00:00Z', title: '工单 150', body: 'same body', labels: ['ready-for-agent'] }
  const sameAccount = classifyClose({ key, current, events: [{ event: 'closed', actorLogin: 'alice', createdAt: '2026-12-21T12:00:00Z' }], accountLogin: 'alice' })
  assert.equal(sameAccount.severity, 'pause')
  assert.equal(sameAccount.source, 'same-account-manual')

  const unknown = classifyClose({ key, current, events: [], accountLogin: 'alice' })
  assert.equal(unknown.severity, 'pause')
  assert.equal(unknown.source, 'unknown')

  const external = classifyClose({ key, current, events: [{ event: 'closed', actorLogin: 'bob', createdAt: '2026-12-21T12:00:00Z' }], accountLogin: 'alice' })
  assert.equal(external.source, 'external')

  // Event IDs are opaque strings: this value is above Number.MAX_SAFE_INTEGER.
  const firstClose = { id: '9007199254740993', event: 'closed', actorLogin: 'alice', createdAt: '2026-12-21T12:00:00Z' }
  const reopen = { id: '9007199254740994', event: 'reopened', actorLogin: 'alice', createdAt: '2026-12-21T12:10:00Z' }
  const secondClose = { id: '9007199254740995', event: 'closed', actorLogin: 'alice', createdAt: '2026-12-21T12:20:00Z' }
  const receipt = { id: 'receipt-150', source: 'hive', issueKey: key, eventId: firstClose.id, actorLogin: 'alice', closedAt: firstClose.createdAt, evidence: { kind: 'delivery', id: 'delivery-1' } }
  const verified = classifyClose({ key, current, events: [firstClose], accountLogin: 'alice', receipt })
  assert.equal(verified.severity, 'info')
  assert.equal(verified.source, 'hive-receipt')

  const mismatched = classifyClose({ key, current, events: [firstClose], accountLogin: 'alice', receipt: { ...receipt, issueKey: 'github.com/acme-org/service-alpha#151' } })
  assert.equal(mismatched.severity, 'pause')
  assert.equal(mismatched.source, 'hive-receipt-mismatch')

  // A stale receipt for the first close must not match after close -> reopen -> close.
  const reclosed = classifyClose({ key, current: { ...current, closedAt: secondClose.createdAt }, events: [firstClose, reopen, secondClose], accountLogin: 'alice', receipt })
  assert.equal(reclosed.severity, 'pause')
  assert.equal(reclosed.source, 'hive-receipt-mismatch')

  // Missing event identity or a one-digit ID difference cannot be treated as a match.
  const noId = classifyClose({ key, current, events: [{ event: 'closed', actorLogin: 'alice', createdAt: firstClose.createdAt }], accountLogin: 'alice', receipt })
  assert.equal(noId.severity, 'pause')
  assert.match(noId.summary, /稳定 ID/)
  const offByOne = classifyClose({ key, current, events: [firstClose], accountLogin: 'alice', receipt: { ...receipt, eventId: '9007199254740992' } })
  assert.equal(offByOne.source, 'hive-receipt-mismatch')
})

test('external check classifies info vs confirmation, pauses only the affected issue, and never adds new sub-issues to the plan', async () => {
  const { root, file, space, intakeStore, listSpaces, workspaceRegistry } = setup()
  const rootRef = parseIssueReference('acme-org/service-alpha#100')
  const childRef = parseIssueReference('acme-org/service-alpha#101')
  const newRef = parseIssueReference('acme-org/service-alpha#105')
  const issues = new Map([
    [rootRef.key, issueFor(rootRef, { body: '- [ ] #101\n## 验收\n- [ ] 必须校验输入。', subIssues: [{ ...childRef, state: 'OPEN', title: '子单 101' }] })],
    [childRef.key, issueFor(childRef, { body: '子单正文。' })],
    [newRef.key, issueFor(newRef, { body: '新子单。' })],
  ])
  const readIssue = async ({ ref }) => issues.get(ref.key)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('接管 acme-org/service-alpha#100'), reference: 'acme-org/service-alpha#100' })
  assert.equal(intakeStore.listTakeovers().length, 2)

  issues.set(rootRef.key, issueFor(rootRef, {
    body: '- [ ] #101\n- [ ] #105\n## 验收\n- [ ] 必须校验输入。\n新增功能：支持导出。',
    subIssues: [{ ...childRef, state: 'OPEN', title: '子单 101' }, { ...newRef, state: 'OPEN', title: '子单 105' }],
  }))
  const expanded = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('核对 acme-org/service-alpha#100 外部变更'), reference: 'acme-org/service-alpha#100' })
  assert.equal(expanded.review.decision, 'wait-for-confirmation')
  assert.equal(expanded.heldKeys.includes(rootRef.key), true)
  assert.equal(expanded.heldKeys.includes(childRef.key), false)
  assert.equal(intakeStore.getTakeover(childRef).hold, undefined)
  const rootRecord = intakeStore.getTakeover(rootRef)
  assert.equal(rootRecord.plan.items.some(item => item.key === newRef.key), false)
  assert.equal(intakeStore.listTakeovers().length, 2)

  issues.set(childRef.key, issueFor(childRef, { body: '子单正文。', state: 'CLOSED', closedAt: '2026-12-21T12:00:00Z' }))
  const readCloseEvents = async () => [{ event: 'closed', actorLogin: 'alice', createdAt: '2026-12-21T12:00:00Z' }]
  const closed = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue, readCloseEvents, agent: fakeAgent('核对 acme-org/service-alpha#100 外部变更'), reference: 'acme-org/service-alpha#100' })
  assert.equal(closed.review.decision, 'pause-verify')
  assert.equal(closed.heldKeys.includes(childRef.key), true)
  assert.equal(intakeStore.getTakeover(childRef).hold.code, 'close-or-source-verify')
  assert.match(intakeStore.getTakeover(childRef).hold.reason, /同账号 alice 人工关单/)

  const beforeCache = intakeStore.getTakeover(rootRef).activity.length
  const cached = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue, readCloseEvents, agent: fakeAgent('核对 acme-org/service-alpha#100 外部变更'), reference: 'acme-org/service-alpha#100' })
  assert.equal(cached.unchanged, true)
  assert.equal(intakeStore.getTakeover(rootRef).activity.length, beforeCache)
  fs.rmSync(root, { recursive: true, force: true })
})

test('a saved Hive close receipt matching repo, issue, actor and time is acknowledged; a mismatched receipt is not', async () => {
  const { root, file, intakeStore, listSpaces, workspaceRegistry } = setup()
  const ref = parseIssueReference('acme-org/service-alpha#150')
  const closedAt = '2026-12-21T12:00:00Z'
  const issues = new Map([[ref.key, issueFor(ref, { body: '可关单的工单。' })]])
  const readIssue = async ({ ref: target }) => issues.get(target.key)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('接管 acme-org/service-alpha#150'), reference: 'acme-org/service-alpha#150' })
  issues.set(ref.key, issueFor(ref, { body: '可关单的工单。', state: 'CLOSED', closedAt }))
  const readCloseEvents = async () => [{ id: 'evt-150', event: 'closed', actorLogin: 'alice', createdAt: closedAt }]

  const document = JSON.parse(fs.readFileSync(file, 'utf8'))
  document.intakes[0].closeReceipt = { id: 'receipt-150', source: 'hive', issueKey: ref.key, eventId: 'evt-150', actorLogin: 'alice', closedAt, evidence: { kind: 'delivery', id: 'delivery-1' } }
  fs.writeFileSync(file, JSON.stringify(document, null, 2) + '\n')
  const reopenedStore = openIntakeStore(file)
  const verified = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore: reopenedStore, readIssue, readCloseEvents, agent: fakeAgent('核对 acme-org/service-alpha#150 外部变更'), reference: 'acme-org/service-alpha#150' })
  assert.equal(verified.review.decision, 'continue')
  assert.equal(verified.review.hiveCloseAcknowledged, true)
  assert.equal(reopenedStore.getTakeover(ref).hold, undefined)

  const bad = JSON.parse(fs.readFileSync(file, 'utf8'))
  bad.intakes[0].closeReceipt.closedAt = '2026-12-21T12:05:00Z'
  fs.writeFileSync(file, JSON.stringify(bad, null, 2) + '\n')
  const badStore = openIntakeStore(file)
  const mismatched = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore: badStore, readIssue, readCloseEvents, agent: fakeAgent('核对 acme-org/service-alpha#150 外部变更'), reference: 'acme-org/service-alpha#150' })
  assert.equal(mismatched.review.decision, 'pause-verify')
  assert.equal(mismatched.review.targets[0].close.source, 'hive-receipt-mismatch')
  fs.rmSync(root, { recursive: true, force: true })
})

test('corrupt baseline, review, hold or receipt fields fail closed on load', () => {
  const root = tempDir()
  const base = {
    version: 1,
    intakes: [{
      id: 'intake-1', spaceId: 's1', repoKey: 'github.com/acme-org/service-alpha', number: 1,
      url: 'https://github.com/acme-org/service-alpha/issues/1', title: 't',
      takeover: { state: 'taken-over' }, startIntent: { requested: false }, activity: [],
    }],
  }
  const writeCase = (mutate, pattern) => {
    const file = path.join(root, 'case-' + Math.random().toString(16).slice(2) + '.json')
    const doc = structuredClone(base)
    mutate(doc.intakes[0])
    fs.writeFileSync(file, JSON.stringify(doc))
    assert.throws(() => openIntakeStore(file), pattern)
  }
  writeCase(record => { record.baseline = { version: 1 } }, /invalid intake baseline/)
  writeCase(record => { record.externalReview = { version: 1, decision: 'maybe' } }, /invalid external review/)
  writeCase(record => { record.hold = { active: true } }, /invalid intake hold/)
  writeCase(record => { record.closeReceipt = { source: 'hive', issueKey: 'k', eventId: 'e', actorLogin: 'a', closedAt: 'x' } }, /close receipt requires saved evidence/)
  writeCase(record => { record.closeReceipt = { source: 'hive', issueKey: 'k', actorLogin: 'a', closedAt: 'x', evidence: { id: 'd' } } }, /invalid close receipt/)
  writeCase(record => { record.baseline = { version: 1, capturedAt: 't', title: 't', body: 'b', bodyTruncated: false, state: 'OPEN', labels: [], subIssues: [], blockedBy: { known: 'not-an-array', unresolved: 0, truncated: false } } }, /invalid intake baseline dependencies/)
  fs.rmSync(root, { recursive: true, force: true })
})

test('a repeat takeover does not absorb an external change into the saved baseline', async () => {
  const { root, intakeStore, listSpaces, workspaceRegistry } = setup()
  const ref = parseIssueReference('acme-org/service-alpha#160')
  const originalBody = '## 要构建什么\n原始要求。'
  const issues = new Map([[ref.key, issueFor(ref, { body: originalBody })]])
  const readIssue = async ({ ref: target }) => issues.get(target.key)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('接管 acme-org/service-alpha#160'), reference: 'acme-org/service-alpha#160' })
  const baselineBefore = intakeStore.getTakeover(ref).baseline.body
  issues.set(ref.key, issueFor(ref, { body: originalBody + '\n新增功能：外部扩需。' }))
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('接管 acme-org/service-alpha#160'), reference: 'acme-org/service-alpha#160' })
  assert.equal(intakeStore.getTakeover(ref).baseline.body, baselineBefore)
  const check = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('核对 acme-org/service-alpha#160 外部变更'), reference: 'acme-org/service-alpha#160' })
  assert.equal(check.review.decision, 'wait-for-confirmation')
  fs.rmSync(root, { recursive: true, force: true })
})

test('dependency removal and truncation need confirmation instead of silently accepting a smaller list', async () => {
  const { root, intakeStore, listSpaces, workspaceRegistry } = setup()
  const ref = parseIssueReference('acme-org/service-alpha#170')
  const dependency = parseIssueReference('acme-org/service-alpha#90')
  const issues = new Map([[ref.key, issueFor(ref, { body: '带前置的工单。', blockedBy: [{ ...dependency, state: 'OPEN' }], blockedByTotal: 1 })]])
  const readIssue = async ({ ref: target }) => issues.get(target.key)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('接管 acme-org/service-alpha#170'), reference: 'acme-org/service-alpha#170' })
  assert.deepEqual(intakeStore.getTakeover(ref).baseline.blockedBy.known, [dependency.key])

  issues.set(ref.key, issueFor(ref, { body: '带前置的工单。', blockedBy: [], blockedByTotal: 0 }))
  const removed = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('核对 acme-org/service-alpha#170 外部变更'), reference: 'acme-org/service-alpha#170' })
  assert.equal(removed.review.decision, 'wait-for-confirmation')
  assert.equal(removed.review.items.some(item => item.kind === 'dependency-removed'), true)

  issues.set(ref.key, issueFor(ref, { body: '带前置的工单。', blockedBy: [{ ...dependency, state: 'OPEN' }], blockedByTotal: 3 }))
  const truncated = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('核对 acme-org/service-alpha#170 外部变更'), reference: 'acme-org/service-alpha#170' })
  assert.equal(truncated.review.items.some(item => item.kind === 'dependency-truncated'), true)
  fs.rmSync(root, { recursive: true, force: true })
})
