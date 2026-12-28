import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, executeProgressQuery } from '../plugin/dsh-ghost-hive/lib/intake.js'
import { analyzePublishInstruction, buildResearchDelivery, executeResearchDelivery, researchDigest, ResearchDeliveryError } from '../plugin/dsh-ghost-hive/lib/research-delivery.js'

function tempDir(prefix = 'dsh-hive-research-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function boundSpace(overrides = {}) {
  return {
    id: 'space-1',
    name: 'Research 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1',
      workspacePath: '/repo/research-lab',
      repoName: 'research-lab',
      remote: { name: 'origin', url: 'https://github.com/acme-org/research-lab.git', host: 'github.com', owner: 'acme-org', repo: 'research-lab' },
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

function turnEvents(text) {
  return [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
}

function fakeAgent({ text = '', id = 'session-main-1', cwd = '/repo/research-lab', model = { provider: 'hive-mock', model: 'mock-echo-2' } } = {}) {
  return {
    session: { id, header: { id, cwd }, readEvents: async () => turnEvents(text) },
    model: { current: () => model },
  }
}

function openIssue(overrides = {}) {
  return {
    number: 39,
    title: 'T32b · 调研交付',
    bodyExcerpt: '向已接管的无代码调研工单交付可核对的报告和证据。',
    bodyTruncated: false,
    state: 'OPEN',
    labels: ['ready-for-agent'],
    url: 'https://github.com/acme-org/research-lab/issues/39',
    author: 'ghost233',
    updatedAt: '2026-12-21T10:00:00Z',
    ...overrides,
  }
}

const fakeReadIssue = async () => openIssue()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function takenWithDraft() {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = boundSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryOf([space])
  const reference = 'acme-org/research-lab#39'
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: fakeReadIssue, agent: fakeAgent({ text: `接管 ${reference}` }), reference })
  const draft = await executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent: fakeAgent(), reference, report: sampleReport() })
  return { root, intakeStore, listSpaces, workspaceRegistry, reference, draft, ref: parseIssueReference(reference) }
}

function publishExec({ urlFor = id => `https://github.com/acme-org/research-lab/issues/39#issuecomment-${id}`, delayMs = 0, throwAfterWrite = false } = {}) {
  const state = {
    comments: [],
    commentCalls: 0,
    viewCalls: 0,
    readFilter: null,
    onComment: null,
    exec: async (file, args) => {
      if (file === 'git') return { code: 1, stdout: '' }
      if (delayMs) await sleep(delayMs)
      if (args[0] === 'issue' && args[1] === 'view') {
        state.viewCalls += 1
        const comments = state.readFilter ? state.readFilter(state) : state.comments
        return { stdout: JSON.stringify({ comments: comments.map(comment => ({ ...comment })) }) }
      }
      if (args[0] === 'issue' && args[1] === 'comment') {
        state.commentCalls += 1
        if (state.onComment) state.onComment()
        const id = state.commentCalls
        const comment = { id, url: urlFor(id), body: fs.readFileSync(args[6], 'utf8') }
        state.comments.push(comment)
        if (throwAfterWrite) throw Object.assign(new Error('gh connection closed after write'), { code: 1 })
        return { stdout: comment.url + '\n' }
      }
      throw new Error('unexpected exec: ' + file + ' ' + args.join(' '))
    },
  }
  return state
}

function sampleReport(overrides = {}) {
  return {
    summary: '调研切片已经能在隔离夹具中记录可核对交付，真实远端评论仍未发布。',
    findings: [
      { claim: '接管身份可直接复用于调研交付。', evidence: ['https://github.com/acme-org/research-lab/issues/39'] },
    ],
    pendingDecisions: [
      { question: '是否授权写真实 GitHub 评论？', basis: '本切片只保存本地记录。', owner: '用户' },
    ],
    ...overrides,
  }
}

test('buildResearchDelivery resolves evidence, hashes workspace files, and renders basis plus pending decisions', () => {
  const root = tempDir()
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  const note = path.join(root, 'docs', 'finding.md')
  fs.writeFileSync(note, '# 结论\n隔离夹具可用。\n')
  const report = sampleReport({
    findings: [
      { claim: '隔离夹具可复查。', evidence: ['docs/finding.md', 'https://example.org/spec#evidence', 'acme-org/research-lab#39', 'https://user:pass@example.org/private?token=supersecret#frag'] },
    ],
  })
  const prepared = buildResearchDelivery({ report, repoPath: root, issueUrl: 'https://github.com/acme-org/research-lab/issues/39' })
  assert.equal(prepared.findings[0].evidence[0].kind, 'file')
  assert.equal(prepared.findings[0].evidence[0].sha256, crypto.createHash('sha256').update(fs.readFileSync(note)).digest('hex'))
  assert.equal(prepared.findings[0].evidence[1].url, 'https://example.org/spec')
  assert.equal(prepared.findings[0].evidence[1].ref, 'https://example.org/spec')
  assert.equal(prepared.findings[0].evidence[2].url, 'https://github.com/acme-org/research-lab/issues/39')
  assert.equal(prepared.findings[0].evidence[2].ref, 'https://github.com/acme-org/research-lab/issues/39')
  assert.equal(prepared.findings[0].evidence[3].url, 'https://example.org/private')
  const serialized = JSON.stringify(prepared)
  for (const leaked of ['user:pass', 'supersecret', 'token=', '#frag']) assert.equal(serialized.includes(leaked), false, leaked)
  assert.match(prepared.markdown, /### 结论摘要/)
  assert.match(prepared.markdown, /### 依据与证据/)
  assert.match(prepared.markdown, /### 未决事项/)
  assert.match(prepared.markdown, /是否授权写真实 GitHub 评论/)
  assert.match(prepared.markdown, /sha256/)
  // Digest ignores surrounding whitespace but changes with content.
  const padded = { ...report, summary: '  ' + report.summary + '  ' }
  assert.equal(researchDigest(padded), researchDigest(report))
  assert.notEqual(researchDigest(sampleReport({ pendingDecisions: [] })), researchDigest(report))
  // A changed evidence file changes the delivery digest even when the report text is identical.
  fs.writeFileSync(note, '# 结论\n隔离夹具已变化。\n')
  const rebuilt = buildResearchDelivery({ report, repoPath: root, issueUrl: 'https://github.com/acme-org/research-lab/issues/39' })
  assert.notEqual(rebuilt.digest, prepared.digest)
  fs.rmSync(root, { recursive: true, force: true })
})

test('buildResearchDelivery fails closed on missing evidence, outside-workspace files, unsupported schemes, and empty reports', () => {
  const root = tempDir()
  const outside = tempDir('dsh-hive-outside-')
  fs.writeFileSync(path.join(outside, 'secret.md'), 'outside')
  fs.mkdirSync(path.join(root, '.git'), { recursive: true })
  fs.writeFileSync(path.join(root, '.git', 'config'), '[remote]\n')
  fs.writeFileSync(path.join(root, '.env'), 'TOKEN=secret\n')
  const big = path.join(root, 'big.md')
  fs.writeFileSync(big, 'x')
  fs.truncateSync(big, 8 * 1024 * 1024 + 1)
  const cases = [
    { report: sampleReport({ findings: [{ claim: 'no evidence', evidence: [] }] }), code: 'EVIDENCE_REQUIRED' },
    { report: sampleReport({ findings: [{ claim: 'missing', evidence: ['docs/missing.md'] }] }), code: 'EVIDENCE_NOT_FOUND' },
    { report: sampleReport({ findings: [{ claim: 'outside', evidence: [path.join(outside, 'secret.md')] }] }), code: 'EVIDENCE_OUTSIDE_WORKSPACE' },
    { report: sampleReport({ findings: [{ claim: 'scheme', evidence: ['javascript:alert(1)'] }] }), code: 'INVALID_EVIDENCE' },
    { report: sampleReport({ findings: [{ claim: 'git metadata', evidence: ['.git/config'] }] }), code: 'EVIDENCE_SENSITIVE' },
    { report: sampleReport({ findings: [{ claim: 'credential file', evidence: ['.env'] }] }), code: 'EVIDENCE_SENSITIVE' },
    { report: sampleReport({ findings: [{ claim: 'too large', evidence: ['big.md'] }] }), code: 'EVIDENCE_TOO_LARGE' },
    { report: sampleReport({ summary: '   ' }), code: 'INVALID_REPORT' },
  ]
  for (const item of cases) {
    assert.throws(
      () => buildResearchDelivery({ report: item.report, repoPath: root, issueUrl: 'https://github.com/acme-org/research-lab/issues/39' }),
      error => error instanceof ResearchDeliveryError && error.code === item.code,
      item.code,
    )
  }
  // Invalid and unsupported URLs never echo the raw address or its credentials.
  for (const raw of ['https://user:pass@[bad', 'ftp://user:secret@example.org/private']) {
    assert.throws(
      () => buildResearchDelivery({ report: sampleReport({ findings: [{ claim: 'bad url', evidence: [raw] }] }), repoPath: root, issueUrl: 'https://github.com/acme-org/research-lab/issues/39' }),
      error => error.code === 'INVALID_EVIDENCE' && !error.message.includes('secret') && !error.message.includes('user:pass') && !error.message.includes(raw),
      raw,
    )
  }
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(outside, { recursive: true, force: true })
})

test('analyzePublishInstruction accepts only a direct publish command for the same issue', () => {
  const ref = parseIssueReference('acme-org/research-lab#39')
  assert.equal(analyzePublishInstruction('发布调研 acme-org/research-lab#39', ref).authorized, true)
  assert.equal(analyzePublishInstruction('请发布调研 https://github.com/acme-org/research-lab/issues/39。', ref).authorized, true)
  assert.equal(analyzePublishInstruction('publish research acme-org/research-lab#39', ref).authorized, true)
  for (const text of [
    '发布调研 #39',
    '发布调研 acme-org/research-lab#40',
    '要不要发布调研 acme-org/research-lab#39？',
    '他原话是：发布调研 acme-org/research-lab#39',
    '发布调研 acme-org/research-lab#39，等测试通过再发布',
    '先别发布调研 acme-org/research-lab#39',
    '',
  ]) {
    assert.equal(analyzePublishInstruction(text, ref).authorized, false, text)
  }
})

test('executeResearchDelivery reuses takeover identity, deduplicates identical reports, keeps revisions, and rejects unauthorized callers', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const spaceA = boundSpace({ _sessionIds: ['session-main-1', 'session-other'] })
  const spaceB = boundSpace({
    id: 'space-2',
    name: 'Beta 独立检出空间',
    _sessionIds: ['session-beta-1'],
    repo: { ...boundSpace().repo, workspaceId: 'ws-2', workspacePath: '/repo/research-lab-work' },
  })
  const spaces = [spaceA, spaceB]
  const listSpaces = () => spaces
  const workspaceRegistry = registryOf(spaces)
  const ref = parseIssueReference('acme-org/research-lab#39')

  const taken = await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: fakeReadIssue, agent: fakeAgent({ text: '接管 acme-org/research-lab#39' }), reference: 'acme-org/research-lab#39' })
  assert.equal(taken.created, true)

  const first = await executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent: fakeAgent(), reference: 'acme-org/research-lab#39', report: sampleReport() })
  assert.equal(first.created, true)
  assert.equal(first.delivery.remote.state, 'not-posted')
  assert.equal(first.record.activity.length, 2)
  assert.equal(first.record.researchDeliveries.length, 1)

  const duplicate = await executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent: fakeAgent(), reference: 'acme-org/research-lab#39', report: sampleReport({ summary: ' ' + sampleReport().summary + ' ' }) })
  assert.equal(duplicate.created, false)
  assert.equal(duplicate.delivery.id, first.delivery.id)
  assert.equal(duplicate.record.activity.length, 2)

  const revised = await executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent: fakeAgent(), reference: 'acme-org/research-lab#39', report: sampleReport({ pendingDecisions: [] }) })
  assert.equal(revised.created, true)
  assert.equal(revised.record.activity.length, 3)
  assert.equal(revised.record.researchDeliveries.length, 2)

  await assert.rejects(
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent: fakeAgent(), reference: 'acme-org/research-lab#40', report: sampleReport() }),
    error => error.code === 'NOT_TAKEN_OVER',
  )
  await assert.rejects(
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent: fakeAgent({ id: 'session-beta-1', cwd: '/repo/research-lab-work' }), reference: 'acme-org/research-lab#39', report: sampleReport() }),
    error => error.code === 'SPACE_ACCESS_DENIED',
  )
  await assert.rejects(
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent: fakeAgent({ id: 'session-other' }), reference: 'acme-org/research-lab#39', report: sampleReport() }),
    error => error.code === 'MAIN_SESSION_MISMATCH',
  )

  // Existing progress-query behavior still appends to the same activity log.
  const query = await executeProgressQuery({ listSpaces, workspaceRegistry, intakeStore, agent: fakeAgent(), reference: 'acme-org/research-lab#39' })
  assert.equal(query.found, true)
  assert.equal(query.record.activity.length, 4)

  assert.throws(
    () => intakeStore.recordResearchDeliveryReceipt({ ref, digest: first.delivery.digest, sessionId: 'session-main-1', commentUrl: '' }),
    error => error.code === 'INVALID_RECEIPT',
  )
  const receipt = intakeStore.recordResearchDeliveryReceipt({ ref, digest: first.delivery.digest, sessionId: 'session-main-1', commentUrl: 'https://github.com/acme-org/research-lab/issues/39#issuecomment-1' })
  assert.equal(receipt.delivery.remote.state, 'posted')
  assert.equal(intakeStore.recordResearchDeliveryReceipt({ ref, digest: first.delivery.digest, sessionId: 'session-main-1', commentUrl: 'https://github.com/acme-org/research-lab/issues/39#issuecomment-1' }).updated, false)

  const reopened = openIntakeStore(path.join(root, 'intakes.json'))
  assert.equal(reopened.getTakeover(ref).researchDeliveries.length, 2)
  assert.equal(reopened.getTakeover(ref).researchDeliveries[0].digest, first.delivery.digest)
  assert.equal(reopened.getTakeover(ref).researchDeliveries[0].remote.state, 'posted')
  fs.rmSync(root, { recursive: true, force: true })
})

test('publishing targets an existing draft version and never creates or replaces it', async () => {
  const { root, intakeStore, listSpaces, workspaceRegistry, reference, ref } = await takenWithDraft()
  const agent = fakeAgent({ text: `发布调研 ${reference}` })
  const state = publishExec({ urlFor: id => `https://github.com/Acme-Org/Research-Lab/issues/39#issuecomment-${id}` })
  const before = intakeStore.getTakeover(ref).researchDeliveries.length

  await assert.rejects(
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent, reference, report: sampleReport({ summary: '不同版本' }), publish: true, exec: state.exec }),
    error => error.code === 'REPORT_MISMATCH',
  )
  assert.equal(state.commentCalls, 0)
  assert.equal(intakeStore.getTakeover(ref).researchDeliveries.length, before)

  const published = await executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent, reference, publish: true, exec: state.exec })
  assert.equal(published.delivery.remote.state, 'posted')
  assert.equal(state.commentCalls, 1)
  assert.equal(intakeStore.getTakeover(ref).researchDeliveries.length, before)

  await assert.rejects(
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent, reference, report: sampleReport({ summary: '不同版本' }), publish: true, exec: state.exec }),
    error => error.code === 'REPORT_MISMATCH',
  )
  assert.equal(state.commentCalls, 1)
  fs.rmSync(root, { recursive: true, force: true })
})

test('publishing without any draft is rejected without writing', async () => {
  const root = tempDir()
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const space = boundSpace()
  const listSpaces = () => [space]
  const workspaceRegistry = registryOf([space])
  const reference = 'acme-org/research-lab#39'
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue: fakeReadIssue, agent: fakeAgent({ text: `接管 ${reference}` }), reference })
  const state = publishExec()
  await assert.rejects(
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent: fakeAgent({ text: `发布调研 ${reference}` }), reference, publish: true, exec: state.exec }),
    error => error.code === 'NO_RESEARCH_DRAFT',
  )
  assert.equal(state.commentCalls, 0)
  assert.equal(intakeStore.getTakeover(parseIssueReference(reference)).researchDeliveries, undefined)
  fs.rmSync(root, { recursive: true, force: true })
})

test('concurrent publishes of one version serialize to exactly one comment', async () => {
  const { root, intakeStore, listSpaces, workspaceRegistry, reference } = await takenWithDraft()
  const state = publishExec({ delayMs: 20 })
  const agent = fakeAgent({ text: `发布调研 ${reference}` })
  const [first, second] = await Promise.all([
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent, reference, publish: true, exec: state.exec }),
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent, reference, publish: true, exec: state.exec }),
  ])
  assert.equal(state.commentCalls, 1)
  assert.equal(first.delivery.remote.state, 'posted')
  assert.equal(second.delivery.remote.state, 'posted')
  fs.rmSync(root, { recursive: true, force: true })
})

test('a lost read-back is persisted as unverified and retries never repeat the write', async () => {
  const { root, intakeStore, listSpaces, workspaceRegistry, reference, ref } = await takenWithDraft()
  const state = publishExec()
  const agent = fakeAgent({ text: `发布调研 ${reference}` })
  state.readFilter = () => []

  await assert.rejects(
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent, reference, publish: true, exec: state.exec }),
    error => error.code === 'PUBLISH_UNVERIFIED',
  )
  assert.equal(state.commentCalls, 1)
  assert.equal(intakeStore.getTakeover(ref).researchDeliveries.at(-1).remote.state, 'unverified')

  await assert.rejects(
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent, reference, publish: true, exec: state.exec }),
    error => error.code === 'PUBLISH_UNVERIFIED_PENDING',
  )
  assert.equal(state.commentCalls, 1)

  // A marker in a comment on another issue is not a receipt.
  state.readFilter = current => current.comments.map(comment => ({ ...comment, url: comment.url.replace('acme-org/research-lab', 'other-owner/other-repo') }))
  await assert.rejects(
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent, reference, publish: true, exec: state.exec }),
    error => error.code === 'PUBLISH_UNVERIFIED_PENDING',
  )
  assert.equal(state.commentCalls, 1)

  // A marker substring inside a different body is not the exact version.
  state.readFilter = current => current.comments.map(comment => ({ ...comment, body: comment.body + '\nextra' }))
  await assert.rejects(
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent, reference, publish: true, exec: state.exec }),
    error => error.code === 'PUBLISH_UNVERIFIED_PENDING',
  )
  assert.equal(state.commentCalls, 1)

  state.readFilter = null
  const recovered = await executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent, reference, publish: true, exec: state.exec })
  assert.equal(recovered.delivery.remote.state, 'posted')
  assert.equal(state.commentCalls, 1)
  fs.rmSync(root, { recursive: true, force: true })
})

test('a write that lands then throws stays unverified until an exact receipt is visible', async () => {
  const { root, intakeStore, listSpaces, workspaceRegistry, reference, ref } = await takenWithDraft()
  const state = publishExec({ throwAfterWrite: true })
  state.onComment = () => {
    // The pending state is already durable before the write command runs.
    assert.equal(intakeStore.getTakeover(ref).researchDeliveries.at(-1).remote.state, 'unverified')
  }
  const agent = fakeAgent({ text: `发布调研 ${reference}` })

  await assert.rejects(
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent, reference, publish: true, exec: state.exec }),
    error => error.code === 'PUBLISH_FAILED',
  )
  assert.equal(state.commentCalls, 1)
  assert.equal(intakeStore.getTakeover(ref).researchDeliveries.at(-1).remote.state, 'unverified')

  // The first read after the failed write is temporarily invisible.
  let hidden = true
  state.readFilter = current => {
    if (hidden) { hidden = false; return [] }
    return current.comments
  }
  await assert.rejects(
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent, reference, publish: true, exec: state.exec }),
    error => error.code === 'PUBLISH_UNVERIFIED_PENDING',
  )
  assert.equal(state.commentCalls, 1)

  const recovered = await executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent, reference, publish: true, exec: state.exec })
  assert.equal(recovered.delivery.remote.state, 'posted')
  assert.equal(state.commentCalls, 1)
  fs.rmSync(root, { recursive: true, force: true })
})

test('a definite pre-write rejection leaves the version not posted', async () => {
  const { root, intakeStore, listSpaces, workspaceRegistry, reference, ref } = await takenWithDraft()
  const state = publishExec()
  const exec = async (file, args) => {
    if (file === 'git') return { code: 0, stdout: 'credential.helper\n!env GH_CONFIG_DIR=/tmp/not-supported /bin/sh auth git-credential\0' }
    return state.exec(file, args)
  }
  await assert.rejects(
    executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent: fakeAgent({ text: `发布调研 ${reference}` }), reference, publish: true, exec }),
    error => error.code === 'AUTH_ROUTE_UNSUPPORTED',
  )
  assert.equal(state.commentCalls, 0)
  assert.equal(intakeStore.getTakeover(ref).researchDeliveries.at(-1).remote.state, 'not-posted')
  fs.rmSync(root, { recursive: true, force: true })
})

test('corrupt or duplicate persisted research deliveries fail closed on load', () => {
  const root = tempDir()
  const file = path.join(root, 'intakes.json')
  const record = {
    id: 'intake-a', spaceId: 's1', spaceName: 's', mainSessionId: 'm', repoKey: 'github.com/a/b', host: 'github.com', owner: 'a', repo: 'b', number: 1,
    url: 'https://github.com/a/b/issues/1', title: 't', issueState: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, issueUpdatedAt: null,
    takeover: { state: 'taken-over', takenOverAt: 'x', sessionId: 'm', model: null }, startIntent: { requested: false, requestedAt: null, sessionId: null, model: null },
    activity: [], createdAt: 'x', updatedAt: 'x',
    researchDeliveries: [{ id: 'd1', digest: 'a'.repeat(64), deliveredAt: 'x', sessionId: 'm', markdown: 'm', findings: [], pendingDecisions: [], remote: { state: 'not-posted' } }],
  }
  fs.writeFileSync(file, JSON.stringify({ version: 1, intakes: [record] }))
  assert.doesNotThrow(() => openIntakeStore(file))
  record.researchDeliveries.push({ ...record.researchDeliveries[0], id: 'd2' })
  fs.writeFileSync(file, JSON.stringify({ version: 1, intakes: [record] }))
  assert.throws(() => openIntakeStore(file), /duplicate research delivery/)
  record.researchDeliveries = [{ ...record.researchDeliveries[0], remote: { state: 'mystery' } }]
  fs.writeFileSync(file, JSON.stringify({ version: 1, intakes: [record] }))
  assert.throws(() => openIntakeStore(file), /invalid research delivery/)
  fs.rmSync(root, { recursive: true, force: true })
})
