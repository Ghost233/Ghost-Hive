import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { executeTakeover } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { executeResearchDelivery } from '../../plugin/dsh-ghost-hive/lib/research-delivery.js'

const ALPHA_REF = 'acme-org/alpha#42'
const ALPHA_KEY = 'github.com/acme-org/alpha'

function facts(dir, name) {
  return {
    gitRoot: dir, repoName: name,
    remote: { name: 'origin', url: `https://github.com/acme-org/${name}.git`, host: 'github.com', owner: 'acme-org', repo: name },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
  }
}

function turnEvents(text, { sourceKind = 'user', role = 'user' } = {}) {
  return [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    ...(text ? [{ type: 'user/message', seq: 2, data: { role, source: { kind: sourceKind }, content: [{ type: 'text', text }] } }] : []),
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
}

function agent({ id, cwd, text = '', parentSession, sourceKind = 'user', role = 'user' }) {
  return {
    session: {
      id,
      header: { id, cwd, ...(parentSession ? { parentSession, origin: 'subagent' } : {}) },
      readEvents: async () => turnEvents(text, { sourceKind, role }),
    },
    model: { current: () => ({ provider: 'mock', model: 'mock-echo' }) },
  }
}

function alphaReport(bizDir, suffix = '') {
  const rel = 'notes/evidence.md'
  const body = fs.readFileSync(path.join(bizDir, rel), 'utf8')
  return {
    summary: `独立调研结论可核实${suffix}`,
    findings: [{ claim: `证据文件内容稳定可哈希${suffix}`, evidence: [rel, 'acme-org/alpha#40'] }],
    pendingDecisions: [],
    sha: crypto.createHash('sha256').update(body).digest('hex'),
  }
}

function fakeReadIssue() {
  return async ({ ref }) => ({
    number: ref.number, title: `调研单 ${ref.repo}#${ref.number}`, bodyExcerpt: '仅调研交付。',
    bodyTruncated: false, state: 'OPEN', labels: [], url: `https://github.com/${ref.owner}/${ref.repo}/issues/${ref.number}`,
    author: 'ghost233', updatedAt: '2026-12-25T10:00:00Z',
  })
}

function fixture(t, { ownerSession = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-rd-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const coordDir = path.join(root, 'coord')
  const bizDir = path.join(root, 'alpha')
  const betaDir = path.join(root, 'beta')
  const gammaDir = path.join(root, 'gamma')
  for (const dir of [coordDir, bizDir, path.join(bizDir, 'notes'), betaDir, gammaDir]) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(bizDir, 'notes', 'evidence.md'), 'alpha evidence v1\n')

  const store = openHiveStore(path.join(root, 'spaces.json'))
  const created = store.createSpace({ name: 'Research multi', multiRepoMode: true })
  store.enableMultiRepo({ spaceId: created.id, workspace: { id: 'ws-coord', title: 'coord', path: coordDir }, repoFacts: facts(coordDir, 'coord') })
  store.bindWorkspace({ spaceId: created.id, workspace: { id: 'ws-alpha', title: 'alpha', path: bizDir }, repoFacts: facts(bizDir, 'alpha') })
  store.bindWorkspace({ spaceId: created.id, workspace: { id: 'ws-beta', title: 'beta', path: betaDir }, repoFacts: facts(betaDir, 'beta') })
  if (ownerSession) store.setOwnerSession({ spaceId: created.id, workspaceId: 'ws-alpha', sessionId: 'session-owner-alpha' })
  store.setOwnerSession({ spaceId: created.id, workspaceId: 'ws-beta', sessionId: 'session-owner-beta' })
  const other = store.createSpace({ name: 'Other space', multiRepoMode: true })
  store.enableMultiRepo({ spaceId: other.id, workspace: { id: 'ws-gamma-coord', title: 'g-coord', path: path.join(root, 'g-coord') }, repoFacts: facts(path.join(root, 'g-coord'), 'g-coord') })
  fs.mkdirSync(path.join(root, 'g-coord'), { recursive: true })
  const gDir = path.join(root, 'g-alpha')
  fs.mkdirSync(gDir, { recursive: true })
  store.bindWorkspace({ spaceId: other.id, workspace: { id: 'ws-gamma-alpha', title: 'g-alpha', path: gDir }, repoFacts: facts(gDir, 'alpha') })
  store.setOwnerSession({ spaceId: other.id, workspaceId: 'ws-gamma-alpha', sessionId: 'session-other-space-owner' })

  const rows = new Map([
    ['ws-coord', { id: 'ws-coord', path: coordDir, sessionIds: ['session-coordinator'] }],
    ['ws-alpha', { id: 'ws-alpha', path: bizDir, sessionIds: ['session-owner-alpha', 'session-origin-alpha', 'session-outsider-alpha'] }],
    ['ws-beta', { id: 'ws-beta', path: betaDir, sessionIds: ['session-owner-beta', 'session-origin-beta'] }],
    ['ws-gamma-coord', { id: 'ws-gamma-coord', path: path.join(root, 'g-coord'), sessionIds: [] }],
    ['ws-gamma-alpha', { id: 'ws-gamma-alpha', path: gDir, sessionIds: ['session-other-space-owner'] }],
  ])
  const workspaceRegistry = { get: id => rows.get(id), list: () => [...rows.values()] }
  const intakeFile = path.join(root, 'intakes.json')
  const intakeStore = openIntakeStore(intakeFile)
  return { root, coordDir, bizDir, betaDir, gammaDir, store, spaceId: created.id, listSpaces: () => store.listSpaces(), workspaceRegistry, intakeStore, intakeFile, rows }
}

async function takeOverAlpha(f, { sessionId = 'session-origin-alpha', reference = ALPHA_REF } = {}) {
  return executeTakeover({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: sessionId, cwd: f.bizDir, text: `接管 ${reference}` }), reference, readIssue: fakeReadIssue(),
  })
}

function fakePublishExec() {
  const state = { comments: [], commentCalls: 0, viewCalls: 0 }
  state.exec = async (file, args) => {
    if (file === 'git') return { code: 1, stdout: '' }
    if (args[0] === 'issue' && args[1] === 'view') {
      state.viewCalls += 1
      return { stdout: JSON.stringify({ comments: state.comments.map(c => ({ ...c })) }) }
    }
    if (args[0] === 'issue' && args[1] === 'comment') {
      state.commentCalls += 1
      const id = state.commentCalls
      const url = `https://github.com/acme-org/alpha/issues/42#issuecomment-${id}`
      const comment = { id, url, body: fs.readFileSync(args[6], 'utf8') }
      state.comments.push(comment)
      return { stdout: url + '\n' }
    }
    throw new Error('unexpected exec: ' + file + ' ' + args.join(' '))
  }
  return state
}

async function expectRejected(promise, codes) {
  await assert.rejects(promise, error => {
    const allowed = Array.isArray(codes) ? codes : [codes]
    assert.ok(allowed.includes(error?.code), `expected ${allowed.join('/')} but got ${error?.code}: ${error?.message}`)
    return true
  })
}

for (const sessionId of [null, 'session-coordinator']) {
  test(`standalone research rejects unrelated main identity ${sessionId} at the store boundary`, async t => {
    const f = fixture(t)
    if (sessionId) {
      const reference = 'acme-org/coord#1'
      await executeTakeover({ listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
        agent: agent({ id: sessionId, cwd: f.coordDir, text: `接管 ${reference}` }), reference, readIssue: fakeReadIssue() })
    }
    const { ref, record } = await takeOverAlpha(f)
    assert.equal(record.mainSessionId, sessionId)
    const before = f.intakeStore.getTakeover(ref)
    const delivery = { digest: 'b'.repeat(64), report: { summary: 'x', findings: [], pendingDecisions: [] }, findings: [], markdown: 'x' }
    assert.throws(() => f.intakeStore.recordResearchDelivery({ ref, sessionId, delivery }), { code: 'MAIN_SESSION_MISMATCH' })
    assert.deepEqual(f.intakeStore.getTakeover(ref), before)
  })
}

test('standalone research: ordinary initiator and bound owner deliver verifiable drafts without PR, outsiders cannot substitute', async t => {
  const f = fixture(t)
  const taken = await takeOverAlpha(f)
  assert.equal(taken.standalone.initiatedBy.kind, 'ordinary-main')
  assert.equal(taken.record.mainSessionId, null)
  const beforeStatus = f.intakeStore.getTakeover(taken.ref).status

  const report = alphaReport(f.bizDir)
  const first = await executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-origin-alpha', cwd: f.bizDir }), reference: ALPHA_REF,
    report: { summary: report.summary, findings: report.findings, pendingDecisions: report.pendingDecisions },
  })
  assert.equal(first.created, true)
  assert.equal(first.published, false)
  assert.equal(first.delivery.sessionId, 'session-origin-alpha')
  assert.equal(first.delivery.remote.state, 'not-posted')
  const fileEvidence = first.delivery.findings[0].evidence.find(item => item.kind === 'file')
  assert.equal(fileEvidence.sha256, report.sha)
  assert.equal(first.record.mainSessionId, null)
  assert.equal(first.record.standalone.initiatedBy.sessionId, 'session-origin-alpha')
  assert.equal(first.record.status, beforeStatus)
  assert.equal(openIntakeStore(f.intakeFile).getTakeover(taken.ref).researchDeliveries.length, 1)

  // Current business owner can also deliver a revised draft.
  const ownerDraft = await executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-owner-alpha', cwd: f.bizDir }), reference: ALPHA_REF,
    report: { summary: report.summary + '（负责人复核）', findings: report.findings },
  })
  assert.equal(ownerDraft.created, true)
  assert.equal(ownerDraft.delivery.sessionId, 'session-owner-alpha')
  assert.equal(ownerDraft.record.researchDeliveries.length, 2)

  // Missing or unverifiable evidence never creates a deliverable record.
  await expectRejected(executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-origin-alpha', cwd: f.bizDir }), reference: ALPHA_REF,
    report: { summary: '只有结论没有证据', findings: [{ claim: '无依据结论', evidence: [] }] },
  }), 'EVIDENCE_REQUIRED')
  await expectRejected(executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-origin-alpha', cwd: f.bizDir }), reference: ALPHA_REF,
    report: { summary: '文件不存在', findings: [{ claim: '缺失文件', evidence: ['notes/missing.md'] }] },
  }), 'EVIDENCE_NOT_FOUND')
  await expectRejected(executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-origin-alpha', cwd: f.bizDir }), reference: ALPHA_REF,
    report: { summary: '工作区外文件', findings: [{ claim: '越界文件', evidence: [path.join(f.root, 'spaces.json')] }] },
  }), 'EVIDENCE_OUTSIDE_WORKSPACE')
  assert.equal(f.intakeStore.getTakeover(taken.ref).researchDeliveries.length, 2)

  // Other sessions in the same workspace, owners of other repos, coordinator, cross-space and subagents are all rejected.
  for (const caller of [
    agent({ id: 'session-outsider-alpha', cwd: f.bizDir }),
    agent({ id: 'session-owner-beta', cwd: f.betaDir }),
    agent({ id: 'session-coordinator', cwd: f.coordDir }),
    agent({ id: 'session-other-space-owner', cwd: f.bizDir }),
    agent({ id: 'session-origin-alpha', cwd: f.betaDir }),
    agent({ id: 'session-origin-alpha', cwd: f.bizDir, parentSession: 'session-other' }),
  ]) {
    await expectRejected(executeResearchDelivery({
      listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
      agent: caller, reference: ALPHA_REF, report: { summary: '代交尝试', findings: report.findings },
    }), ['REPO_ACCESS_DENIED', 'OWNER_AUTHORITY_REQUIRED', 'SPACE_ACCESS_DENIED', 'MAIN_SESSION_REQUIRED', 'MAIN_SESSION_MISMATCH'])
  }
  // Store-level guard also rejects a non-bound session on standalone records.
  assert.throws(() => f.intakeStore.recordResearchDelivery({
    ref: taken.ref, sessionId: 'session-outsider-alpha', delivery: { digest: 'x'.repeat(64), report: { summary: 'x', findings: [], pendingDecisions: [] }, findings: [], markdown: 'x' },
  }), error => error.code === 'MAIN_SESSION_MISMATCH' || error.code === 'STANDALONE_SESSION_MISMATCH')
})

test('standalone research: owner-initiated takeover and later bound owner session can deliver; origin-bound initiator stays original', async t => {
  const f = fixture(t)
  const taken = await takeOverAlpha(f, { sessionId: 'session-owner-alpha' })
  assert.equal(taken.standalone.initiatedBy.kind, 'repo-owner')
  const ownerResult = await executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-owner-alpha', cwd: f.bizDir }), reference: ALPHA_REF,
    report: { summary: '负责人原接管会话交付', findings: [{ claim: '有依据', evidence: ['notes/evidence.md'] }] },
  })
  assert.equal(ownerResult.created, true)
  assert.equal(ownerResult.delivery.sessionId, 'session-owner-alpha')
  await expectRejected(executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-outsider-alpha', cwd: f.bizDir }), reference: ALPHA_REF,
    report: { summary: '非本单会话', findings: [{ claim: '有依据', evidence: ['notes/evidence.md'] }] },
  }), ['OWNER_AUTHORITY_REQUIRED', 'SPACE_ACCESS_DENIED', 'MAIN_SESSION_MISMATCH'])
})

test('standalone research: publish stays separately authorized by real current user instruction, never by model publish=true', async t => {
  const f = fixture(t)
  await takeOverAlpha(f)
  const report = alphaReport(f.bizDir)
  const draftArgs = { summary: report.summary, findings: report.findings }
  const draft = await executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-origin-alpha', cwd: f.bizDir }), reference: ALPHA_REF, report: draftArgs,
  })
  const remote = fakePublishExec()

  // Model-only publish=true is rejected for both initiator and owner, and never touches gh.
  for (const id of ['session-origin-alpha', 'session-owner-alpha']) {
    await expectRejected(executeResearchDelivery({
      listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
      agent: agent({ id, cwd: f.bizDir, text: '' }), reference: ALPHA_REF, publish: true, exec: remote.exec,
    }), 'EXPLICIT_PUBLISH_INTENT_REQUIRED')
    await expectRejected(executeResearchDelivery({
      listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
      agent: agent({ id, cwd: f.bizDir, text: `要不要发布调研 ${ALPHA_REF}？` }), reference: ALPHA_REF, publish: true, exec: remote.exec,
    }), 'EXPLICIT_PUBLISH_INTENT_REQUIRED')
    await expectRejected(executeResearchDelivery({
      listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
      agent: agent({ id, cwd: f.bizDir, text: `发布调研 ${ALPHA_REF}`, sourceKind: 'rpcId', role: 'assistant' }), reference: ALPHA_REF, publish: true, exec: remote.exec,
    }), 'EXPLICIT_PUBLISH_INTENT_REQUIRED')
  }
  assert.equal(remote.commentCalls, 0)
  assert.equal(remote.viewCalls, 0)

  // Valid direct publish from a non-authorized session is rejected before any remote write.
  await expectRejected(executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-outsider-alpha', cwd: f.bizDir, text: `发布调研 ${ALPHA_REF}` }), reference: ALPHA_REF, publish: true, exec: remote.exec,
  }), ['REPO_ACCESS_DENIED', 'OWNER_AUTHORITY_REQUIRED', 'SPACE_ACCESS_DENIED', 'MAIN_SESSION_MISMATCH'])
  assert.equal(remote.commentCalls, 0)

  // Owner publishes latest draft with a real direct user command; readback receipt recorded under owner session.
  const published = await executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-owner-alpha', cwd: f.bizDir, text: `发布调研 ${ALPHA_REF}` }), reference: ALPHA_REF, publish: true, exec: remote.exec,
  })
  assert.equal(published.published, true)
  assert.equal(published.delivery.remote.state, 'posted')
  assert.equal(published.delivery.id, draft.delivery.id)
  assert.equal(remote.commentCalls, 1)

  // Original initiator cannot publish a mismatched replacement, only the identical existing draft.
  const beforeCalls = remote.commentCalls
  await expectRejected(executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-origin-alpha', cwd: f.bizDir, text: `发布调研 ${ALPHA_REF}` }), reference: ALPHA_REF, publish: true,
    report: { summary: report.summary + '篡改', findings: report.findings }, exec: remote.exec,
  }), 'REPORT_MISMATCH')
  assert.equal(remote.commentCalls, beforeCalls)
})

test('standalone research: remote GitHub identity mismatch on target business repo fails closed', async t => {
  const f = fixture(t)
  await takeOverAlpha(f)
  const swapped = f.listSpaces().map(space => space.id !== f.spaceId ? space : ({
    ...space,
    businessRepos: space.businessRepos.map(repo => repo.workspaceId !== 'ws-alpha' ? repo : ({
      ...repo, remote: { ...repo.remote, owner: 'other-org', repo: 'other-repo', url: 'https://github.com/other-org/other-repo.git' },
    })),
  }))
  await expectRejected(executeResearchDelivery({
    listSpaces: () => swapped, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-origin-alpha', cwd: f.bizDir }), reference: ALPHA_REF,
    report: { summary: '远端不符', findings: [{ claim: '有依据', evidence: ['notes/evidence.md'] }] },
  }), ['SPACE_ACCESS_DENIED', 'REPO_ACCESS_DENIED', 'OWNER_IDENTITY_CHANGED'])
})

test('real apply entry: registered hive_deliver_research serves standalone initiator and owner and denies substitutes', async t => {
  const f = fixture(t)
  await takeOverAlpha(f)
  const executionStore = openExecutionStore(path.join(f.root, 'executions.json'))
  const tools = new Map()
  const noop = () => {}
  const stubs = {
    tools: { register: def => tools.set(def.name, def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: f.workspaceRegistry,
    sessionController: { async list() { return { items: [] } } },
    sessions: { get() { return undefined } },
    agents: { get() { return undefined } },
    permissionPresets: { set: noop }, llm: {}, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    ...stubs,
    get: name => stubs[name], on: noop, emit: noop, reflect: { provide: noop },
    effect(fn) { return fn() },
    inject(_deps, callback) { callback(ctx) },
  }

  // Isolate stateDir so the plugin opens the same seeded spaces/intakes.
  const stateDir = path.join(f.root, 'plugin-state')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.copyFileSync(path.join(f.root, 'spaces.json'), path.join(stateDir, 'spaces.json'))
  fs.copyFileSync(f.intakeFile, path.join(stateDir, 'intakes.json'))
  apply(ctx, { stateDir, capacityExecutionStore: executionStore })
  const researchTool = tools.get('hive_deliver_research')
  assert.ok(researchTool, 'hive_deliver_research registered by real plugin apply')
  const runTool = (caller, args) => researchTool.execute(args, { agent: agent(caller), signal: new AbortController().signal })

  const report = alphaReport(f.bizDir)
  const result = await runTool({ id: 'session-origin-alpha', cwd: f.bizDir }, {
    reference: ALPHA_REF, summary: report.summary, findings: report.findings,
  })
  assert.equal(result.created, true)
  assert.equal(result.published, false)
  await expectRejected(runTool({ id: 'session-owner-beta', cwd: f.betaDir }, {
    reference: ALPHA_REF, summary: '他仓代交', findings: report.findings,
  }), ['REPO_ACCESS_DENIED', 'SPACE_ACCESS_DENIED', 'MAIN_SESSION_MISMATCH'])

  const ownerResult = await runTool({ id: 'session-owner-alpha', cwd: f.bizDir }, {
    reference: ALPHA_REF, summary: report.summary, findings: report.findings,
  })
  assert.equal(ownerResult.created, false, 'same draft deduplicates across authorized callers')
  await expectRejected(runTool({ id: 'session-origin-alpha', cwd: f.bizDir, text: '' }, {
    reference: ALPHA_REF, publish: true,
  }), 'EXPLICIT_PUBLISH_INTENT_REQUIRED')
})


test('standalone research: rejected owner validation and publish checks never bind owner or touch intakes.json', async t => {
  // ownerSessionId starts null on the standalone record, while repo.owner.sessionId exists afterwards.
  const f = fixture(t, { ownerSession: false })
  const taken = await takeOverAlpha(f)
  assert.equal(taken.record.standalone.ownerSessionId, null)
  f.store.setOwnerSession({ spaceId: f.spaceId, workspaceId: 'ws-alpha', sessionId: 'session-owner-alpha' })
  let bindCalls = 0
  const spiedStore = new Proxy(f.intakeStore, {
    get(target, prop) {
      if (prop === 'bindStandaloneOwner') return (...args) => { bindCalls += 1; return target.bindStandaloneOwner(...args) }
      const value = target[prop]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const run = opts => executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: spiedStore,
    agent: agent(opts), reference: ALPHA_REF,
    report: opts.report,
    ...(opts.publish ? { publish: true, exec: fakePublishExec().exec } : {}),
  })
  const assertZeroWrite = async (opts, code) => {
    const before = fs.readFileSync(f.intakeFile)
    await expectRejected(run(opts), code)
    assert.equal(fs.readFileSync(f.intakeFile).equals(before), true, `intakes.json changed on ${code}`)
  }
  const owner = { id: 'session-owner-alpha', cwd: f.bizDir }
  await assertZeroWrite({ ...owner, report: { summary: '   ', findings: [] } }, 'INVALID_REPORT')
  await assertZeroWrite({ ...owner, report: { summary: 'ok', findings: [{ claim: 'c', evidence: ['notes/missing.md'] }] } }, 'EVIDENCE_NOT_FOUND')
  await assertZeroWrite({ ...owner, text: '', publish: true }, 'EXPLICIT_PUBLISH_INTENT_REQUIRED')
  await assertZeroWrite({ ...owner, text: `要不要发布调研 ${ALPHA_REF}？`, publish: true }, 'EXPLICIT_PUBLISH_INTENT_REQUIRED')
  await assertZeroWrite({ ...owner, text: `发布调研 ${ALPHA_REF}`, publish: true }, 'NO_RESEARCH_DRAFT')
  assert.equal(bindCalls, 0)

  // Seed an existing draft and an ownerHandoff receipt, then rotate repo.owner.sessionId without rebinding standalone.
  const report = alphaReport(f.bizDir)
  await executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-origin-alpha', cwd: f.bizDir }), reference: ALPHA_REF,
    report: { summary: report.summary, findings: report.findings, pendingDecisions: [] },
  })
  f.intakeStore.bindStandaloneOwner({ ref: taken.ref, ownerId: taken.standalone.ownerId, ownerSessionId: 'session-owner-alpha' })
  f.intakeStore.recordStandaloneOwnerHandoff({
    ref: taken.ref,
    receipt: { deliveryId: 'handoff-1', ownerId: taken.standalone.ownerId, sessionId: 'session-owner-alpha', outcome: 'accepted', detail: null, attempts: 1 },
  })
  f.rows.get('ws-alpha').sessionIds.push('session-owner-alpha-2')
  const baseListSpaces = f.listSpaces
  f.listSpaces = () => baseListSpaces().map(s => s.id !== f.spaceId ? s : ({ ...s, businessRepos: s.businessRepos.map(r => r.workspaceId !== 'ws-alpha' ? r : ({ ...r, owner: { ...r.owner, sessionId: 'session-owner-alpha-2' } })) }))
  const nextOwner = { id: 'session-owner-alpha-2', cwd: f.bizDir }
  const beforeOwner = fs.readFileSync(f.intakeFile)
  await assertZeroWrite({ ...nextOwner, report: { summary: '', findings: report.findings } }, 'INVALID_REPORT')
  await assertZeroWrite({ ...nextOwner, text: '', publish: true }, 'EXPLICIT_PUBLISH_INTENT_REQUIRED')
  await assertZeroWrite({ ...nextOwner, text: `发布调研 ${ALPHA_REF}`, publish: true, report: { summary: report.summary + '改', findings: report.findings } }, 'REPORT_MISMATCH')
  const after = f.intakeStore.getTakeover(taken.ref)
  assert.equal(after.standalone.ownerHandoff?.deliveryId, 'handoff-1')
  assert.equal(after.standalone.ownerSessionId, 'session-owner-alpha')
  assert.equal(fs.readFileSync(f.intakeFile).equals(beforeOwner), true)
  assert.equal(bindCalls, 0)
})

test('standalone research: owner-initiated standalone rejects retired owner after session change at service and store layers', async t => {
  const f = fixture(t)
  const taken = await takeOverAlpha(f, { sessionId: 'session-owner-alpha' })
  assert.equal(taken.standalone.initiatedBy.kind, 'repo-owner')
  assert.equal(taken.record.standalone.ownerSessionId, 'session-owner-alpha')

  // Seed a draft while session-owner-alpha is current, then replace the owner session (same ownerId).
  const report = alphaReport(f.bizDir)
  await executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-owner-alpha', cwd: f.bizDir }), reference: ALPHA_REF,
    report: { summary: report.summary, findings: report.findings, pendingDecisions: [] },
  })
  f.rows.get('ws-alpha').sessionIds.push('session-owner-alpha-2')
  const baseListSpaces = f.listSpaces
  f.listSpaces = () => baseListSpaces().map(s => s.id !== f.spaceId ? s : ({ ...s, businessRepos: s.businessRepos.map(r => r.workspaceId !== 'ws-alpha' ? r : ({ ...r, owner: { ...r.owner, sessionId: 'session-owner-alpha-2' } })) }))
  f.intakeStore.bindStandaloneOwner({ ref: taken.ref, ownerId: taken.standalone.ownerId, ownerSessionId: 'session-owner-alpha-2' })

  const retired = { id: 'session-owner-alpha', cwd: f.bizDir }
  const remote = fakePublishExec()
  const before = fs.readFileSync(f.intakeFile)
  await expectRejected(executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent(retired), reference: ALPHA_REF, report: { summary: '卸任负责人草稿', findings: report.findings },
  }), 'OWNER_AUTHORITY_REQUIRED')
  await expectRejected(executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ ...retired, text: `发布调研 ${ALPHA_REF}` }), reference: ALPHA_REF, publish: true, exec: remote.exec,
  }), 'OWNER_AUTHORITY_REQUIRED')
  assert.equal(remote.commentCalls, 0)
  assert.equal(fs.readFileSync(f.intakeFile).equals(before), true)

  // Store-level guard also rejects the retired owner-initiated session with zero bytes written.
  const prepared = { report: { summary: 'x', findings: [], pendingDecisions: [] }, findings: [], digest: 'd'.repeat(64), markdown: 'm' }
  assert.throws(() => f.intakeStore.recordResearchDelivery({ ref: taken.ref, sessionId: retired.id, delivery: prepared }), { code: 'MAIN_SESSION_MISMATCH' })
  const storedDigest = f.intakeStore.getTakeover(taken.ref).researchDeliveries[0].digest
  assert.throws(() => f.intakeStore.markResearchDeliveryUnverified({ ref: taken.ref, digest: storedDigest, sessionId: retired.id, reason: 'x' }), { code: 'MAIN_SESSION_MISMATCH' })
  assert.throws(() => f.intakeStore.recordResearchDeliveryReceipt({ ref: taken.ref, digest: storedDigest, sessionId: retired.id, commentUrl: 'https://github.com/acme-org/alpha/issues/42#issuecomment-99' }), { code: 'MAIN_SESSION_MISMATCH' })
  assert.equal(fs.readFileSync(f.intakeFile).equals(before), true)

  // The new current owner session still delivers and binds cleanly.
  const next = await executeResearchDelivery({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-owner-alpha-2', cwd: f.bizDir }), reference: ALPHA_REF,
    report: { summary: '新负责人可交付', findings: report.findings },
  })
  assert.equal(next.created, true)
})
test('package files include research delivery and standalone modules for offline packing', () => {
  const pkgDir = path.resolve('plugin/dsh-ghost-hive')
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
  assert.ok(pkg.files.includes('lib/*.js'))
  assert.ok(pkg.files.includes('lib/standalone/*.js'))
  for (const file of ['index.js', 'lib/research-delivery.js', 'lib/standalone/model.js', 'lib/standalone/authority.js', 'lib/standalone/index.js']) {
    assert.ok(fs.existsSync(path.join(pkgDir, file)), file)
  }
})
