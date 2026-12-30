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

function makeExecutorSplitEntry(ref, parentRef, spaceId, nowIso, { title = '子单 ' + ref.number, replacesKey = null, source = 'executor-authorized-split', parent = undefined, state = 'OPEN', created = true } = {}) {
  const issue = issueFor(ref, {
    title,
    body: '子单正文 ' + ref.number,
    state,
    closedAt: state === 'CLOSED' ? nowIso : null,
    parent: parent === undefined ? { ...parentRef, state: 'OPEN' } : parent,
    blockedBy: [],
    blockedByTotal: 0,
  })
  return {
    issue,
    entry: {
      ref,
      issue,
      inheritedStart: true,
      created,
      splitMeta: {
        source,
        originTicketKey: parentRef.key,
        originPlanStepId: 'S4',
        dedupeKey: 'k-' + ref.number,
        ...(replacesKey ? { replacesKey } : {}),
      },
      item: {
        key: ref.key,
        repoKey: ref.repoKey,
        owner: ref.owner,
        repo: ref.repo,
        number: ref.number,
        title,
        state,
        url: ref.url,
        role: 'child',
        summary: false,
        parentKey: parentRef.key,
        iterationKey: parentRef.key,
        included: true,
        dependencies: [],
        dependenciesMissing: [],
        dependencyDetails: [],
        dependencyBlockers: [],
        artifactRequirements: [],
        dependencyConditions: [],
        baseBlockers: [],
        missing: [],
        reason: null,
        queue: { ready: true, readyAt: nowIso, blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
        relation: 'owner-split',
        ownerSplit: true,
        inheritedStart: true,
        authorization: {
          source,
          authorized: true,
          inheritedStart: true,
          baselineAt: nowIso,
          originSessionId: 'exec-1',
          originSpaceId: spaceId,
          scope: { rootKey: parentRef.key, parentKey: parentRef.key, repoKey: parentRef.repoKey },
          ownerSplit: true,
        },
        relationAddedAt: nowIso,
        addedBy: 'alice',
      },
    },
  }
}

test('registered executor split children and replaced old child are not flagged as external additions (round27 regression)', async () => {
  const { root, space, intakeStore, listSpaces, workspaceRegistry } = setup()
  const r12 = parseIssueReference('acme-org/service-alpha#12')
  const r14 = parseIssueReference('acme-org/service-alpha#14')
  const r15 = parseIssueReference('acme-org/service-alpha#15')
  const r16 = parseIssueReference('acme-org/service-alpha#16')
  const nowIso = '2026-12-29T01:00:00Z'
  const issues = new Map([[r12.key, issueFor(r12, { body: '## 要构建什么\n主单。', blockedBy: [], blockedByTotal: 0 })]])
  const readIssue = async ({ ref }) => issues.get(ref.key)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('接管 acme-org/service-alpha#12 并开工'), reference: 'acme-org/service-alpha#12' })

  const c14 = makeExecutorSplitEntry(r14, r12, space.id, nowIso, { title: 'G3 子项A（将被替换）' })
  const c15 = makeExecutorSplitEntry(r15, r12, space.id, nowIso, { title: 'G3 子项B（保留）' })
  issues.set(r14.key, c14.issue)
  issues.set(r15.key, c15.issue)
  intakeStore.applyOwnerSplit({ space, rootRef: r12, parentKey: r12.key, entries: [c14.entry, c15.entry], sessionId: 'exec-1', now: nowIso, keepParentExecutable: true })

  const c16 = makeExecutorSplitEntry(r16, r12, space.id, '2026-12-29T01:05:00Z', { title: 'G3 子项C（替代A）', replacesKey: r14.key })
  issues.set(r16.key, c16.issue)
  intakeStore.applySplitReplacement({ space, rootRef: r12, parentKey: r12.key, oldRef: r14, newEntry: c16.entry, sessionId: 'exec-1', now: '2026-12-29T01:05:00Z', reason: 'replace A with C' })
  issues.set(r14.key, issueFor(r14, { title: 'G3 子项A（将被替换）', state: 'CLOSED', closedAt: '2026-12-29T01:05:00Z', parent: { ...r12, state: 'OPEN' }, blockedBy: [], blockedByTotal: 0 }))
  issues.set(r12.key, issueFor(r12, {
    body: '## 要构建什么\n主单。',
    blockedBy: [],
    blockedByTotal: 0,
    subIssues: [
      { ...r14, state: 'CLOSED', title: 'G3 子项A（将被替换）' },
      { ...r15, state: 'OPEN', title: 'G3 子项B（保留）' },
      { ...r16, state: 'OPEN', title: 'G3 子项C（替代A）' },
    ],
  }))

  const clean = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('核对 acme-org/service-alpha#12 外部变更'), reference: 'acme-org/service-alpha#12' })
  assert.equal(clean.review.decision, 'continue', JSON.stringify(clean.review.items))
  assert.equal(clean.review.items.some(item => item.kind === 'sub-issue-added'), false)
  assert.equal(clean.heldKeys.length, 0)
  assert.equal(intakeStore.getTakeover(r12).hold, undefined)

  // Mixed real external child + same-number cross-repo child: only those two are flagged.
  const ext99 = parseIssueReference('acme-org/service-alpha#99')
  const cross14 = parseIssueReference('other-org/service-alpha#14')
  issues.set(r12.key, issueFor(r12, {
    body: '## 要构建什么\n主单。',
    blockedBy: [],
    blockedByTotal: 0,
    subIssues: [
      { ...r14, state: 'CLOSED', title: 'G3 子项A（将被替换）' },
      { ...r15, state: 'OPEN', title: 'G3 子项B（保留）' },
      { ...r16, state: 'OPEN', title: 'G3 子项C（替代A）' },
      { ...ext99, state: 'OPEN', title: '外部新增' },
      { ...cross14, state: 'OPEN', title: '跨仓同号' },
    ],
  }))
  const mixed = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('核对 acme-org/service-alpha#12 外部变更'), reference: 'acme-org/service-alpha#12' })
  assert.equal(mixed.review.decision, 'wait-for-confirmation')
  const addedSummaries = mixed.review.items.filter(item => item.kind === 'sub-issue-added').map(item => item.summary)
  assert.equal(addedSummaries.length, 2, JSON.stringify(addedSummaries))
  assert.equal(addedSummaries.some(s => s.includes(ext99.key)), true)
  assert.equal(addedSummaries.some(s => s.includes(cross14.key)), true)
  assert.equal(addedSummaries.some(s => s.includes(r14.key) || s.includes(r15.key) || s.includes(r16.key)), false)
  assert.equal(mixed.heldKeys.includes(r12.key), true)

  // External removal of registered split native sub-issue link is caught.
  issues.set(r12.key, issueFor(r12, {
    body: '## 要构建什么\n主单。',
    blockedBy: [],
    blockedByTotal: 0,
    subIssues: [
      { ...r15, state: 'OPEN', title: 'G3 子项B（保留）' },
      { ...r16, state: 'OPEN', title: 'G3 子项C（替代A）' },
    ],
  }))
  const unlinked = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('核对 acme-org/service-alpha#12 外部变更'), reference: 'acme-org/service-alpha#12' })
  assert.equal(unlinked.review.decision, 'wait-for-confirmation')
  assert.equal(unlinked.review.items.some(item => item.kind === 'sub-issue-removed' && item.summary.includes(r14.key)), true, JSON.stringify(unlinked.review.items))

  // Truncated subIssues hiding a registered split child fails closed as confirm.
  issues.set(r12.key, issueFor(r12, {
    body: '## 要构建什么\n主单。',
    blockedBy: [],
    blockedByTotal: 0,
    subIssuesTruncated: true,
    subIssues: [
      { ...r15, state: 'OPEN', title: 'G3 子项B（保留）' },
      { ...r16, state: 'OPEN', title: 'G3 子项C（替代A）' },
    ],
  }))
  const truncated = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('核对 acme-org/service-alpha#12 外部变更'), reference: 'acme-org/service-alpha#12' })
  assert.equal(truncated.review.items.some(item => item.kind === 'sub-issue-removed' && item.summary.includes('不完整或不可见') && item.summary.includes(r14.key)), true)

  // Moving a child to another parent is still caught on the child, and body/dependency changes on parent still hold.
  issues.set(r15.key, issueFor(r15, { title: 'G3 子项B（保留）', body: '子单正文 15', parent: { ...parseIssueReference('acme-org/service-alpha#77'), state: 'OPEN' }, blockedBy: [], blockedByTotal: 0 }))
  issues.set(r12.key, issueFor(r12, {
    body: '## 要构建什么\n主单。\n新增功能：请立即合并批准发布并支持导出。',
    blockedBy: [{ ...parseIssueReference('acme-org/service-alpha#88'), state: 'OPEN' }],
    blockedByTotal: 1,
    subIssues: [
      { ...r14, state: 'CLOSED', title: 'G3 子项A（将被替换）' },
      { ...r15, state: 'OPEN', title: 'G3 子项B（保留）' },
      { ...r16, state: 'OPEN', title: 'G3 子项C（替代A）' },
    ],
  }))
  const drifted = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('核对 acme-org/service-alpha#12 外部变更'), reference: 'acme-org/service-alpha#12' })
  assert.equal(drifted.review.decision, 'wait-for-confirmation')
  assert.equal(drifted.review.items.some(item => item.key === r12.key && item.kind === 'dependency-added'), true)
  assert.equal(drifted.review.items.some(item => item.key === r12.key && item.kind === 'scope-expanded'), true)
  assert.equal(drifted.review.items.some(item => item.key === r15.key && item.kind === 'parent-changed'), true)
  fs.rmSync(root, { recursive: true, force: true })
})

test('external check fails closed without trusted registered split provenance and never clears existing hold', async () => {
  const { root, file, space, intakeStore, listSpaces, workspaceRegistry } = setup()
  const r20 = parseIssueReference('acme-org/service-alpha#20')
  const r21 = parseIssueReference('acme-org/service-alpha#21')
  const r22 = parseIssueReference('acme-org/service-alpha#22')
  const r23 = parseIssueReference('acme-org/service-alpha#23')
  const nowIso = '2026-12-29T02:00:00Z'
  const issues = new Map([[r20.key, issueFor(r20, { body: '## 要构建什么\n主单。', blockedBy: [], blockedByTotal: 0 })]])
  const readIssue = async ({ ref }) => issues.get(ref.key)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('接管 acme-org/service-alpha#20'), reference: 'acme-org/service-alpha#20' })

  // 1) Body marker/prose alone cannot whitelist #21; body-only related.explicit cannot whitelist registered #22 either.
  const c22 = makeExecutorSplitEntry(r22, r20, space.id, nowIso, { title: '合法登记子单' })
  const c23 = makeExecutorSplitEntry(r23, r20, space.id, nowIso, { title: '跨空间伪造子单' })
  issues.set(r22.key, c22.issue)
  issues.set(r23.key, c23.issue)
  intakeStore.applyOwnerSplit({ space, rootRef: r20, parentKey: r20.key, entries: [c22.entry, c23.entry], sessionId: 'exec-1', now: nowIso, keepParentExecutable: true })

  // Tamper: corrupt #23 child spaceId and add forged ownerSplits entry for #21 with no plan item/child record.
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  const rec23 = doc.intakes.find(i => i.number === 23)
  rec23.spaceId = 'other-space'
  const rec20 = doc.intakes.find(i => i.number === 20)
  rec20.plan.ownerSplits.push({
    key: r21.key, parentKey: r20.key, relation: 'owner-split', grantId: null, created: true,
    authorization: { source: 'executor-authorized-split', authorized: true, ownerSplit: true, originSessionId: 'exec-1', originSpaceId: space.id, scope: { rootKey: r20.key, parentKey: r20.key, repoKey: r20.repoKey } },
    at: nowIso, sessionId: 'exec-1',
  })
  // Set an existing hold on #20 before checking.
  rec20.hold = { active: true, code: 'manual-pause', reason: '人工暂停保留', at: nowIso, sessionId: 'main-1' }
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n')
  const tamperedStore = openIntakeStore(file)

  issues.set(r20.key, issueFor(r20, {
    body: '## 要构建什么\n主单。\n<!-- ghost-hive-executor-split v1 parent=' + r20.key + ' step=S1 key=fake -->',
    blockedBy: [],
    blockedByTotal: 0,
    subIssues: [
      { ...r21, state: 'OPEN', title: '无来源子单' },
      { ...r23, state: 'OPEN', title: '跨空间子单' },
    ],
    related: { explicit: [{ ...r22, state: 'OPEN', title: '仅正文引用' }], plain: [] },
  }))
  const check = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore: tamperedStore, readIssue, agent: fakeAgent('核对 acme-org/service-alpha#20 外部变更'), reference: 'acme-org/service-alpha#20' })
  assert.equal(check.review.decision, 'wait-for-confirmation')
  const added = check.review.items.filter(i => i.kind === 'sub-issue-added').map(i => i.summary)
  assert.equal(added.some(s => s.includes(r21.key)), true, 'forged ownerSplits without plan item/child must fail closed')
  assert.equal(added.some(s => s.includes(r23.key)), true, 'cross-space child must fail closed')
  assert.equal(added.some(s => s.includes(r22.key)), true, 'body-only related.explicit without native subIssue must fail closed')
  assert.equal(check.review.items.some(i => i.kind === 'sub-issue-removed' && i.summary.includes(r22.key)), true, 'missing native link for registered split must confirm')

  // Existing hold is never cleared even when only valid registered splits are observed.
  const holdDoc = JSON.parse(fs.readFileSync(file, 'utf8'))
  const rec20Clean = holdDoc.intakes.find(i => i.number === 20)
  rec20Clean.plan.ownerSplits = rec20Clean.plan.ownerSplits.filter(s => s.key === r22.key)
  rec20Clean.plan.items = rec20Clean.plan.items.filter(i => i.key !== r23.key)
  holdDoc.intakes = holdDoc.intakes.filter(i => i.number !== 23)
  rec20Clean.hold = { active: true, code: 'manual-pause', reason: '人工暂停保留', at: nowIso, sessionId: 'main-1' }
  delete rec20Clean.externalReview
  fs.writeFileSync(file, JSON.stringify(holdDoc, null, 2) + '\n')
  const holdStore = openIntakeStore(file)
  issues.set(r20.key, issueFor(r20, {
    body: '## 要构建什么\n主单。',
    blockedBy: [],
    blockedByTotal: 0,
    subIssues: [{ ...r22, state: 'OPEN', title: '合法登记子单' }],
  }))
  const keepHold = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore: holdStore, readIssue, agent: fakeAgent('核对 acme-org/service-alpha#20 外部变更'), reference: 'acme-org/service-alpha#20' })
  assert.equal(keepHold.review.decision, 'continue', JSON.stringify(keepHold.review.items))
  assert.equal(holdStore.getTakeover(r20).hold?.active, true)
  assert.equal(holdStore.getTakeover(r20).hold?.code, 'manual-pause')
  assert.equal(holdStore.getTakeover(r20).hold?.reason, '人工暂停保留')
  assert.equal(holdStore.getTakeover(r20).startIntent.requested, false)
  fs.rmSync(root, { recursive: true, force: true })
})

test('nested intermediate split child is recognized only under its direct parent, and owner-authorized split requires a persisted grant', async () => {
  const { root, file, space, intakeStore, listSpaces, workspaceRegistry } = setup()
  const r30 = parseIssueReference('acme-org/service-alpha#30')
  const r31 = parseIssueReference('acme-org/service-alpha#31')
  const r32 = parseIssueReference('acme-org/service-alpha#32')
  const r33 = parseIssueReference('acme-org/service-alpha#33')
  const r34 = parseIssueReference('acme-org/service-alpha#34')
  const nowIso = '2026-12-29T03:00:00Z'
  const issues = new Map([[r30.key, issueFor(r30, { body: '## 要构建什么\n主单。', blockedBy: [], blockedByTotal: 0 })]])
  const readIssue = async ({ ref }) => issues.get(ref.key)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('接管 acme-org/service-alpha#30 并开工'), reference: 'acme-org/service-alpha#30' })

  const c31 = makeExecutorSplitEntry(r31, r30, space.id, nowIso, { title: '一级子单 31' })
  issues.set(r31.key, c31.issue)
  intakeStore.applyOwnerSplit({ space, rootRef: r30, parentKey: r30.key, entries: [c31.entry], sessionId: 'exec-1', now: nowIso, keepParentExecutable: true })

  // Nested split: #32 is registered directly under #31 (root is #30).
  const i32 = issueFor(r32, { title: '二级子单 32', parent: { ...r31, state: 'OPEN' }, blockedBy: [], blockedByTotal: 0 })
  issues.set(r32.key, i32)
  intakeStore.applyOwnerSplit({
    space, rootRef: r30, parentKey: r31.key,
    entries: [{
      ref: r32, issue: i32, inheritedStart: true, created: true,
      splitMeta: { source: 'executor-authorized-split', originTicketKey: r31.key, originPlanStepId: 'S1', dedupeKey: 'k-32' },
      item: {
        key: r32.key, repoKey: r32.repoKey, owner: r32.owner, repo: r32.repo, number: r32.number,
        title: '二级子单 32', state: 'OPEN', url: r32.url, role: 'child', summary: false, parentKey: r31.key, iterationKey: r30.key, included: true,
        dependencies: [], dependenciesMissing: [], dependencyDetails: [], dependencyBlockers: [],
        artifactRequirements: [], dependencyConditions: [], baseBlockers: [], missing: [], reason: null,
        queue: { ready: true, readyAt: nowIso, blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
        relation: 'owner-split', ownerSplit: true, inheritedStart: true,
        authorization: { source: 'executor-authorized-split', authorized: true, inheritedStart: true, baselineAt: nowIso, originSessionId: 'exec-1', originSpaceId: space.id, scope: { rootKey: r30.key, parentKey: r31.key, repoKey: r30.repoKey }, ownerSplit: true },
        relationAddedAt: nowIso, addedBy: 'alice',
      },
    }],
    sessionId: 'exec-1', now: '2026-12-29T03:05:00Z', keepParentExecutable: true,
  })

  // Owner-authorized split #33 WITH real grant; #34 WITHOUT matching grant (tampered below).
  const realGrant = {
    version: 1, id: 'owner-split-grant-30', scope: 'owner-split', source: 'direct-user-turn', sourceTurn: 'current-real-user-message',
    rootKey: r30.key, grantedForKey: r30.key, repoKey: r30.repoKey, ownerId: 'owner-1', ownerSessionId: 'owner-s1', githubLogin: 'alice',
    grantedAt: nowIso, sessionId: 'owner-s1', parentRequirementDigest: 'd-30',
  }
  const makeOwnerEntry = (ref, grant) => {
    const issue = issueFor(ref, { title: '负责人拆分 ' + ref.number, parent: { ...r30, state: 'OPEN' }, blockedBy: [], blockedByTotal: 0 })
    issues.set(ref.key, issue)
    return {
      ref, issue, inheritedStart: true, created: true,
      item: {
        key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number,
        title: issue.title, state: 'OPEN', url: ref.url, role: 'child', summary: false, parentKey: r30.key, iterationKey: r30.key, included: true,
        dependencies: [], dependenciesMissing: [], dependencyDetails: [], dependencyBlockers: [],
        artifactRequirements: [], dependencyConditions: [], baseBlockers: [], missing: [], reason: null,
        queue: { ready: true, readyAt: nowIso, blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
        relation: 'owner-split', ownerSplit: true, inheritedStart: true,
        authorization: { source: 'owner-authorized-split', authorized: true, inheritedStart: true, baselineAt: nowIso, grantedBy: { grantId: grant.id }, scope: { rootKey: r30.key, parentKey: r30.key, repoKey: r30.repoKey }, ownerSplit: true },
        relationAddedAt: nowIso, addedBy: 'alice',
      },
    }
  }
  intakeStore.applyOwnerSplit({ space, rootRef: r30, parentKey: r30.key, grant: realGrant, entries: [makeOwnerEntry(r33, realGrant)], sessionId: 'owner-s1', now: nowIso, keepParentExecutable: true })
  const fakeGrant = { ...realGrant, id: 'owner-split-grant-missing' }
  const c34 = makeOwnerEntry(r34, fakeGrant)
  intakeStore.applyOwnerSplit({ space, rootRef: r30, parentKey: r30.key, grant: null, entries: [c34], sessionId: 'owner-s1', now: nowIso, keepParentExecutable: true })

  // #31 correctly recognizes #32; #30 recognizes #31 and #33, but MUST flag #32 (wrong parent) and #34 (missing grant).
  issues.set(r31.key, issueFor(r31, { title: '一级子单 31', body: '子单正文 31', parent: { ...r30, state: 'OPEN' }, blockedBy: [], blockedByTotal: 0, subIssues: [{ ...r32, state: 'OPEN', title: '二级子单 32' }] }))
  issues.set(r30.key, issueFor(r30, {
    body: '## 要构建什么\n主单。',
    blockedBy: [],
    blockedByTotal: 0,
    subIssues: [
      { ...r31, state: 'OPEN', title: '一级子单 31' },
      { ...r32, state: 'OPEN', title: '二级子单 32（错挂根单）' },
      { ...r33, state: 'OPEN', title: '负责人拆分 33' },
      { ...r34, state: 'OPEN', title: '负责人拆分 34（无授权记录）' },
    ],
  }))
  const res = await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('核对 acme-org/service-alpha#30 外部变更'), reference: 'acme-org/service-alpha#30' })
  assert.equal(res.review.decision, 'wait-for-confirmation')
  const added = res.review.items.filter(i => i.kind === 'sub-issue-added')
  assert.equal(added.some(i => i.key === r31.key && i.summary.includes(r32.key)), false, '#32 under its direct parent #31 must be accepted')
  assert.equal(added.some(i => i.key === r30.key && i.summary.includes(r31.key)), false)
  assert.equal(added.some(i => i.key === r30.key && i.summary.includes(r33.key)), false, 'owner-authorized split with persisted grant must be accepted')
  assert.equal(added.some(i => i.key === r30.key && i.summary.includes(r32.key)), true, 'grandchild attached directly to root must be flagged')
  assert.equal(added.some(i => i.key === r30.key && i.summary.includes(r34.key)), true, 'owner-authorized split without persisted grant must fail closed')
  fs.rmSync(root, { recursive: true, force: true })
})
