import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openLifecycleGate } from '../../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { openWorkRecordStore } from '../../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { executeRecordWork } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { createConsultService } from '../../plugin/dsh-ghost-hive/lib/consult.js'
import { createTaskReturnService } from '../../plugin/dsh-ghost-hive/lib/task-return/index.js'
import { dispatchIssueExecution, buildDispatchPrompt } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { normalizeVerificationTarget, evaluateVerificationEvidence, resolveNoWorktreeWorkspace } from '../../plugin/dsh-ghost-hive/lib/no-worktree.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { makeGitHub } from '../work-record/helpers.mjs'

const execFileAsync = promisify(execFile)
const COMMIT_A = 'a'.repeat(40)
const COMMIT_B = 'b'.repeat(40)

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args])
  return stdout.trim()
}

async function initMainRepo(root, name = 'service') {
  const origin = path.join(root, name + '-origin.git')
  const main = path.join(root, name)
  fs.mkdirSync(main, { recursive: true })
  await git(root, ['init', '--bare', origin])
  await git(main, ['init', '-b', 'main'])
  await git(main, ['config', 'user.email', 'test@example.com'])
  await git(main, ['config', 'user.name', 'Test'])
  fs.writeFileSync(path.join(main, 'README.md'), name + '\n')
  await git(main, ['add', 'README.md'])
  await git(main, ['commit', '-m', 'init'])
  await git(main, ['remote', 'add', 'origin', origin])
  await git(main, ['push', '-u', 'origin', 'main'])
  const head = await git(main, ['rev-parse', 'HEAD'])
  return { main, origin, head }
}

function makeWorkspaceRegistry(initial = []) {
  const items = [...initial]
  return {
    items,
    list() { return [...items] },
    get(id) { return items.find(item => item.id === id) },
    async create(workspacePath, title) {
      const existing = items.find(item => item.path === workspacePath)
      if (existing) return existing
      const ws = {
        id: 'ws-' + (items.length + 1),
        path: workspacePath,
        title: title ?? null,
        sessionIds: [],
        async attachSession(sessionId) {
          if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId)
        },
      }
      items.push(ws)
      return ws
    },
  }
}

function makeSessionController({ extraRows = [], workspacePaths = new Map() } = {}) {
  const sessions = new Map()
  const calls = { created: [], prompted: [], presetBeforePrompt: [] }
  const presetCalls = []
  let seq = 0
  function push(session, type, data = {}) {
    const nextSeq = session.events.length === 0 ? 1 : session.events.at(-1).seq + 1
    session.events.push({ seq: nextSeq, type, time: Date.now(), data })
    session.state.cursor = nextSeq
  }
  const controller = {
    sessions,
    calls,
    presetCalls,
    extraRows,
    registerExisting({ sessionId, cwd = null, parentSessionId = null }) {
      const session = {
        id: sessionId,
        sessionId,
        cwd,
        parentSessionId,
        events: [],
        state: { running: false, active: true, pendingInput: [], queue: [], cursor: 0 },
      }
      sessions.set(sessionId, session)
      return session
    },
    async create({ workspaceId }) {
      const sessionId = 'sess-' + (++seq)
      const cwd = workspacePaths.get(workspaceId) ?? null
      const session = {
        id: sessionId,
        sessionId,
        workspaceId,
        cwd,
        parentSessionId: null,
        events: [],
        state: { running: false, active: true, pendingInput: [], queue: [], cursor: 0 },
      }
      sessions.set(sessionId, session)
      calls.created.push({ sessionId, workspaceId, cwd })
      return { sessionId }
    },
    async prompt({ requestId, sessionId, content }) {
      const session = sessions.get(sessionId)
      if (!session) throw new Error('missing session ' + sessionId)
      const turn = session.events.filter(e => e.type === 'turn/start').length + 1
      push(session, 'turn/start', { turn })
      push(session, 'user/message', { source: { kind: 'user', rpcId: requestId }, content })
      push(session, 'turn/end', { turn, reason: { kind: 'completed' } })
      const applied = presetCalls.filter(p => p.sessionId === sessionId).at(-1)?.preset ?? null
      calls.presetBeforePrompt.push({ requestId, sessionId, preset: applied })
      calls.prompted.push({ requestId, sessionId, text: content.map(p => p.text).join('\n') })
      return { accepted: true }
    },
    async events({ address }) {
      const session = sessions.get(address.sessionId)
      if (!session) {
        const err = new Error('Session not found')
        err.name = 'ApiSessionNotFound'
        throw err
      }
      return { records: session.events.map(event => ({ type: 'event', event })), hasMore: false }
    },
    async state({ sessionId }) {
      const session = sessions.get(sessionId)
      if (!session) throw new Error('Session not found')
      return { ...session.state }
    },
    async list() {
      const items = [...sessions.values()].map(s => ({
        sessionId: s.sessionId,
        running: s.state.running,
        agentAvailable: true,
        cwd: s.cwd,
        blank: false,
        parentSessionId: s.parentSessionId ?? null,
      }))
      return { items: [...items, ...extraRows] }
    },
    async resolveAgent() { return null },
  }
  return controller
}

function setupEnv(t, { mainRepoPath, number = 262, title = 'Verify staging site', body = 'Verify existing staging package without modifying source.' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-no-wt-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = store.createSpace({ name: 'Alpha' })
  store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', title: 'service main', path: mainRepoPath },
    repoFacts: {
      gitRoot: mainRepoPath,
      repoName: 'service',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      devBranch: { name: 'main', source: 'remote', ref: 'refs/remotes/origin/main', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  store.setManagerSession({ spaceId: space.id, sessionId: 'sess-manager' })
  const boundSpace = store.getSpace(space.id)

  const intakeStore = openIntakeStore(path.join(stateDir, 'intake.json'))
  const ref = parseIssueReference('acme-org/service#' + number)
  intakeStore.takeOver({
    space: boundSpace,
    ref,
    issue: { number, url: 'https://github.com/acme-org/service/issues/' + number, title, state: 'OPEN', body },
    sessionId: 'sess-manager',
    model: null,
    startRequested: true,
  })
  const intake = intakeStore.getTakeover(ref)
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const lifecycle = openLifecycleGate(path.join(stateDir, 'lifecycle.json'))
  const workRecordStore = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
  const agents = new Map()
  const injected = []
  const ensureAgent = (id, parentSessionId = null) => {
    if (!agents.has(id)) {
      const a = {
        id,
        status: 'idle',
        session: { id, header: { cwd: mainRepoPath, ...(parentSessionId ? { parentSession: parentSessionId, origin: 'subagent' } : {}) } },
        whenIdle: async () => {},
        inject(msg) { injected.push({ id, msg }) },
      }
      agents.set(id, a)
    }
    return agents.get(id)
  }
  ensureAgent('sess-manager')

  const workspaceMembers = new Map([['ws-main', new Set(['sess-manager'])]])
  const wsPaths = new Map([['ws-main', mainRepoPath]])
  const workspaceRegistry = makeWorkspaceRegistry([{
    id: 'ws-main',
    path: mainRepoPath,
    title: 'service main',
    get sessionIds() { return [...workspaceMembers.get('ws-main')] },
    async attachSession(sessionId) { workspaceMembers.get('ws-main').add(sessionId) },
  }])
  const sessionController = makeSessionController({ workspacePaths: wsPaths })
  sessionController.registerExisting({ sessionId: 'sess-manager', cwd: mainRepoPath })
  const originalCreate = sessionController.create.bind(sessionController)
  sessionController.create = async args => {
    const out = await originalCreate(args)
    ensureAgent(out.sessionId)
    return out
  }
  const liveSessions = { get: id => sessionController.sessions.get(id) }
  const setPermission = (live, preset) => {
    sessionController.presetCalls.push({ sessionId: live.id, preset })
  }

  const consult = createConsultService({
    stateDir, store, intakeStore, executionStore, lifecycle,
    ctx: {
      logger: { info() {}, warn() {} },
      agents: { get: id => agents.get(id) },
      workspaceRegistry,
      sessionController,
      sessions: liveSessions,
      on() {},
      effect(fn) { const d = fn(); return d ?? (() => {}) },
    },
  })
  const taskReturn = createTaskReturnService({
    stateDir, store, intakeStore, executionStore, consult, lifecycle,
    ctx: { workspaceRegistry, sessionController },
  })
  const makeSlot = (slotId = 'slot-1') => ({
    slotId,
    status: 'granted',
    spaceId: boundSpace.id,
    issueKey: intake.repoKey + '#' + intake.number,
  })
  const subagents = { waitForTreeWork: async () => true }
  return {
    root, stateDir, store, space: boundSpace, intakeStore, intake, ref,
    executionStore, lifecycle, workRecordStore, workspaceRegistry, sessionController,
    liveSessions, setPermission,
    agents: { get: id => agents.get(id), ensure: ensureAgent },
    subagents, consult, taskReturn, injected, makeSlot,
  }
}

test('no-worktree verification dispatches read-only without git branches/worktrees and returns verified evidence', async t => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-no-wt-repo-'))
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }))
  const { main } = await initMainRepo(repoRoot)
  const env = setupEnv(t, { mainRepoPath: main })

  let prepareCalled = 0
  const beforeBranches = await git(main, ['branch', '--list'])
  const beforeWorktrees = await git(main, ['worktree', 'list', '--porcelain'])

  const record = await dispatchIssueExecution({
    space: env.space,
    intake: env.intake,
    slot: env.makeSlot('slot-nw-1'),
    intakeStore: env.intakeStore,
    worktreeStore: null,
    executionStore: env.executionStore,
    sessionController: env.sessionController,
    workspaceRegistry: env.workspaceRegistry,
    agents: env.agents,
    subagents: env.subagents,
    liveSessions: env.liveSessions,
    setPermission: env.setPermission,
    deliveryId: 'deliv-verify-1',
    noWorktree: true,
    workKind: 'verification',
    verificationTarget: {
      kind: 'package',
      version: '2.4.0',
      digest: 'sha256:' + 'c'.repeat(64),
      label: 'macOS DMG 2.4.0',
      environment: { os: 'macOS 15.2', device: 'MacBook Pro M3' },
    },
    prepareWorktree: async () => { prepareCalled += 1; throw new Error('must not allocate worktree') },
  })

  assert.equal(prepareCalled, 0)
  assert.equal(record.worktreeMode, 'no-worktree')
  assert.equal(record.workKind, 'verification')
  assert.equal(record.worktreePath, null)
  assert.equal(record.branch, null)
  assert.equal(record.worktreeId, null)
  assert.equal(record.permissionPreset, 'read-only')
  assert.equal(env.sessionController.calls.presetBeforePrompt[0].preset, 'read-only')
  assert.equal(record.verificationTarget.versionKnown, true)
  assert.equal(record.verificationTarget.version, '2.4.0')
  assert.equal(await git(main, ['branch', '--list']), beforeBranches)
  assert.equal(await git(main, ['worktree', 'list', '--porcelain']), beforeWorktrees)

  const prompt = env.sessionController.calls.prompted[0].text
  assert.match(prompt, /mode=no-worktree/)
  assert.match(prompt, /无工作树/)
  assert.match(prompt, /2\.4\.0/)
  assert.doesNotMatch(prompt, /worktree=null/)

  const returned = await env.taskReturn.returnResult({
    reference: 'acme-org/service#262',
    summary: 'DMG 2.4.0 installed and smoke tests passed.',
    evidence: ['https://github.com/acme-org/service/issues/262#issuecomment-1'],
    sessionId: record.sessionId,
    agent: env.agents.get(record.sessionId),
    verification: {
      target: {
        kind: 'package',
        version: '2.4.0',
        digest: 'sha256:' + 'c'.repeat(64),
      },
      environment: { os: 'macOS 15.2', device: 'MacBook Pro M3' },
      kind: 'independent',
      verdict: 'pass',
    },
  })

  assert.equal(returned.accepted, true)
  assert.equal(returned.delivery.verification.actualExecutor.sessionId, record.sessionId)
  assert.equal(returned.delivery.verification.verificationKind, 'independent')
  assert.equal(returned.delivery.verification.independenceBasis, 'external-artifact-no-local-code')
  assert.equal(returned.delivery.verification.versionStatus, 'known')
  assert.equal(returned.delivery.verification.conclusionLimited, false)
  assert.equal(returned.delivery.verification.target.version, '2.4.0')
  assert.deepEqual(returned.delivery.verification.environment, { os: 'macOS 15.2', device: 'MacBook Pro M3' })
  assert.match(env.injected.at(-1).msg.content[0].text, /独立验证/)
  assert.match(env.injected.at(-1).msg.content[0].text, /2\.4\.0/)
})

test('unknown version regex and case-insensitive verdict/status/scope restrict conclusions', async t => {
  // Regex and versionStatus checks
  assert.equal(normalizeVerificationTarget({ kind: 'package', version: 'Unknown   Version' }).versionKnown, false)
  assert.equal(normalizeVerificationTarget({ kind: 'package', version: 'unverified version 1.0' }).versionKnown, false)
  assert.equal(normalizeVerificationTarget({ kind: 'package', version: '1.0.0', versionStatus: 'UNKNOWN' }).versionKnown, false)
  assert.equal(normalizeVerificationTarget({ kind: 'package', version: '1.0.0' }).versionKnown, true)

  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-no-wt-unk-'))
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }))
  const { main } = await initMainRepo(repoRoot)
  const env = setupEnv(t, { mainRepoPath: main, number: 263, title: 'Verify live staging URL' })

  const record = await dispatchIssueExecution({
    space: env.space,
    intake: env.intake,
    slot: env.makeSlot('slot-unk-1'),
    intakeStore: env.intakeStore,
    worktreeStore: null,
    executionStore: env.executionStore,
    sessionController: env.sessionController,
    workspaceRegistry: env.workspaceRegistry,
    agents: env.agents,
    subagents: env.subagents,
    liveSessions: env.liveSessions,
    setPermission: env.setPermission,
    deliveryId: 'deliv-unk-1',
    noWorktree: true,
    workKind: 'verification',
    verificationTarget: { kind: 'website', url: 'https://staging.example.com', version: 'Unknown Version' },
  })

  assert.equal(record.verificationTarget.versionKnown, false)
  assert.match(env.sessionController.calls.prompted[0].text, /受验版本不明/)

  await assert.rejects(
    () => env.taskReturn.returnResult({
      reference: 'acme-org/service#263',
      summary: 'Claims unrestricted pass with uppercase scope',
      evidence: ['https://staging.example.com/status'],
      sessionId: record.sessionId,
      agent: env.agents.get(record.sessionId),
      verification: {
        target: { kind: 'website', url: 'https://staging.example.com' },
        environment: 'Chrome 131 / macOS',
        kind: 'independent',
        verdict: 'PASS',
        conclusionScope: 'UNRESTRICTED',
      },
    }),
    err => err?.code === 'VERSION_UNKNOWN_CONCLUSION_RESTRICTED',
  )

  for (const verdict of ['PASS', 'Verified', 'OK', '通过', 'Approved']) {
    const res = await evaluateVerificationEvidence({
      input: {
        target: { kind: 'website', url: 'https://staging.example.com', version: 'unverified   version' },
        environment: 'Chrome 131 / macOS',
        verdict,
      },
      execution: { ...record, verificationTarget: null },
      executionStore: env.executionStore,
      intake: env.intake,
      space: env.space,
      sessionId: record.sessionId,
      sessionController: env.sessionController,
    })
    assert.equal(res.versionStatus, 'unknown', verdict)
    assert.equal(res.conclusionLimited, true, verdict)
    assert.equal(res.effectiveVerdict, 'limited', verdict)
  }

  const limited = await env.taskReturn.returnResult({
    reference: 'acme-org/service#263',
    summary: 'Login page loads; exact deployed build version unavailable.',
    evidence: ['https://staging.example.com/status'],
    sessionId: record.sessionId,
    agent: env.agents.get(record.sessionId),
    verification: {
      target: { kind: 'website', url: 'https://staging.example.com' },
      environment: 'Chrome 131 / macOS',
      kind: 'independent',
      verdict: 'PASS',
    },
  })

  assert.equal(limited.delivery.verification.versionStatus, 'unknown')
  assert.equal(limited.delivery.verification.conclusionLimited, true)
  assert.equal(limited.delivery.verification.effectiveVerdict, 'limited')
  assert.match(limited.delivery.verification.limitationReason, /版本不明/)
  assert.match(env.injected.at(-1).msg.content[0].text, /结论受限/)
})

test('distinguishes self-test from independent verification and rejects model-declared developers or missing lineage', async t => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-no-wt-ind-'))
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }))
  const { main } = await initMainRepo(repoRoot)
  const env = setupEnv(t, { mainRepoPath: main, number: 264, title: 'Verify fix for #264' })

  env.sessionController.registerExisting({ sessionId: 'sess-dev', cwd: main })
  env.agents.ensure('sess-dev')

  const devRecord = await dispatchIssueExecution({
    space: env.space,
    intake: env.intake,
    slot: env.makeSlot('slot-dev-1'),
    intakeStore: env.intakeStore,
    worktreeStore: null,
    executionStore: env.executionStore,
    sessionController: env.sessionController,
    workspaceRegistry: env.workspaceRegistry,
    agents: env.agents,
    subagents: env.subagents,
    liveSessions: env.liveSessions,
    setPermission: env.setPermission,
    deliveryId: 'deliv-dev-verify-1',
    noWorktree: true,
    workKind: 'verification',
    developerSessionIds: ['sess-dev'],
    verificationTarget: { kind: 'commit', commit: COMMIT_A },
  })

  // Developer masquerading as independent via self-declared list must be rejected.
  await assert.rejects(
    () => env.taskReturn.returnResult({
      reference: 'acme-org/service#264',
      summary: 'I tested my own fix',
      evidence: ['https://github.com/acme-org/service/issues/264#issuecomment-2'],
      sessionId: 'sess-manager',
      agent: env.agents.get('sess-manager'),
      verification: {
        target: { kind: 'commit', commit: COMMIT_A },
        environment: 'local node 22',
        kind: 'independent',
        verdict: 'pass',
        developerSessionIds: ['sess-manager'],
      },
    }),
    err => err?.code === 'INDEPENDENCE_VIOLATION',
  )

  // Developer child lineage claiming independent via actual verifier session must be rejected.
  env.sessionController.sessions.get(devRecord.sessionId).parentSessionId = 'sess-dev'
  await assert.rejects(
    () => env.taskReturn.returnResult({
      reference: 'acme-org/service#264',
      summary: 'Child session claims independent',
      evidence: ['https://github.com/acme-org/service/issues/264#issuecomment-3'],
      sessionId: devRecord.sessionId,
      agent: env.agents.get(devRecord.sessionId),
      verification: {
        target: { kind: 'commit', commit: COMMIT_A },
        environment: 'local node 22',
        kind: 'independent',
        verdict: 'pass',
      },
    }),
    err => err?.code === 'INDEPENDENCE_VIOLATION',
  )

  // Missing sessionController.list restricts conclusion instead of granting independent.
  const noLineage = await evaluateVerificationEvidence({
    input: { target: { kind: 'commit', commit: COMMIT_A }, environment: 'local node 22', verdict: 'PASS' },
    execution: devRecord,
    executionStore: env.executionStore,
    intake: env.intake,
    space: env.space,
    sessionId: 'sess-other',
    sessionController: null,
  })
  assert.equal(noLineage.verificationKind, 'unverified')
  assert.equal(noLineage.conclusionLimited, true)
  assert.equal(noLineage.effectiveVerdict, 'limited')

  // Explicitly marked self-test is allowed and labeled self-test.
  const selfTest = await env.taskReturn.returnResult({
    reference: 'acme-org/service#264',
    summary: 'Self-test checked smoke flow',
    evidence: ['https://github.com/acme-org/service/issues/264#issuecomment-4'],
    sessionId: devRecord.sessionId,
    agent: env.agents.get(devRecord.sessionId),
    verification: {
      target: { kind: 'commit', commit: COMMIT_A },
      environment: 'local node 22',
      kind: 'self-test',
      verdict: 'pass',
    },
  })
  assert.equal(selfTest.delivery.verification.verificationKind, 'self-test')
  assert.match(env.injected.at(-1).msg.content[0].text, /开发自测/)
})

test('model-supplied developerSessionIds without trusted host record cannot prove independence', async t => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-no-wt-fake-dev-'))
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }))
  const { main } = await initMainRepo(repoRoot)
  const env = setupEnv(t, { mainRepoPath: main, number: 268, title: 'Verify commit without host dev record' })

  env.sessionController.registerExisting({ sessionId: 'sess-unrelated', cwd: main })
  const record = await dispatchIssueExecution({
    space: env.space,
    intake: env.intake,
    slot: env.makeSlot('slot-268'),
    intakeStore: env.intakeStore,
    worktreeStore: null,
    executionStore: env.executionStore,
    sessionController: env.sessionController,
    workspaceRegistry: env.workspaceRegistry,
    agents: env.agents,
    subagents: env.subagents,
    liveSessions: env.liveSessions,
    setPermission: env.setPermission,
    deliveryId: 'deliv-268-1',
    noWorktree: true,
    workKind: 'verification',
    verificationTarget: { kind: 'commit', commit: COMMIT_A },
  })

  await assert.rejects(
    () => env.taskReturn.returnResult({
      reference: 'acme-org/service#268',
      summary: 'Spoofs independence with fake developer list',
      evidence: ['https://github.com/acme-org/service/issues/268#issuecomment-1'],
      sessionId: record.sessionId,
      agent: env.agents.get(record.sessionId),
      verification: {
        target: { kind: 'commit', commit: COMMIT_A },
        environment: 'Linux x64',
        kind: 'independent',
        developerSessionIds: ['sess-unrelated'],
        verdict: 'PASS',
      },
    }),
    err => err?.code === 'LINEAGE_UNVERIFIED',
  )

  const restricted = await env.taskReturn.returnResult({
    reference: 'acme-org/service#268',
    summary: 'Observed commit behavior without trusted dev lineage',
    evidence: ['https://github.com/acme-org/service/issues/268#issuecomment-2'],
    sessionId: record.sessionId,
    agent: env.agents.get(record.sessionId),
    verification: {
      target: { kind: 'commit', commit: COMMIT_A },
      environment: 'Linux x64',
      developerSessionIds: ['sess-unrelated'],
      verdict: 'PASS',
    },
  })
  assert.equal(restricted.delivery.verification.verificationKind, 'unverified')
  assert.equal(restricted.delivery.verification.conclusionLimited, true)
  assert.equal(restricted.delivery.verification.effectiveVerdict, 'limited')
  assert.deepEqual(restricted.delivery.verification.developerSessionIds, [])
  assert.match(env.injected.at(-1).msg.content[0].text, /独立性未核实/)
})

test('fails closed when read-only lock unavailable or workspace mismatched', async t => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-no-wt-lock-'))
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }))
  const { main } = await initMainRepo(repoRoot)
  const env = setupEnv(t, { mainRepoPath: main, number: 269, title: 'Verify read-only lock' })

  await assert.rejects(
    () => dispatchIssueExecution({
      space: env.space,
      intake: env.intake,
      slot: env.makeSlot('slot-lock-1'),
      intakeStore: env.intakeStore,
      worktreeStore: null,
      executionStore: env.executionStore,
      sessionController: env.sessionController,
      workspaceRegistry: env.workspaceRegistry,
      agents: env.agents,
      subagents: env.subagents,
      deliveryId: 'deliv-lock-1',
      noWorktree: true,
      workKind: 'verification',
    }),
    err => err?.code === 'NO_WORKTREE_READONLY_REQUIRED',
  )
  assert.equal(env.sessionController.calls.prompted.length, 0)
  assert.equal(env.executionStore.getByIssue(env.intake.repoKey, 269).seats.at(-1).status, 'released')

  // Drifted workspaceRegistry directory must be rejected.
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-no-wt-other-'))
  t.after(() => fs.rmSync(otherDir, { recursive: true, force: true }))
  const driftedRegistry = makeWorkspaceRegistry([{ id: 'ws-main', path: otherDir, sessionIds: [] }])
  assert.throws(
    () => resolveNoWorktreeWorkspace({ space: env.space, intake: env.intake, workspaceRegistry: driftedRegistry }),
    err => err?.code === 'NO_WORKTREE_WORKSPACE_MISMATCH',
  )
})

test('rejects mismatched executor identity, mismatched target version/commit, and subagent submissions', async t => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-no-wt-mis-'))
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }))
  const { main } = await initMainRepo(repoRoot)
  const env = setupEnv(t, { mainRepoPath: main, number: 265, title: 'Verify candidate A' })

  const record = await dispatchIssueExecution({
    space: env.space,
    intake: env.intake,
    slot: env.makeSlot('slot-mis-1'),
    intakeStore: env.intakeStore,
    worktreeStore: null,
    executionStore: env.executionStore,
    sessionController: env.sessionController,
    workspaceRegistry: env.workspaceRegistry,
    agents: env.agents,
    subagents: env.subagents,
    liveSessions: env.liveSessions,
    setPermission: env.setPermission,
    deliveryId: 'deliv-mis-1',
    noWorktree: true,
    workKind: 'verification',
    verificationTarget: { kind: 'commit', commit: COMMIT_A, version: '1.0.0' },
  })

  await assert.rejects(
    () => env.taskReturn.returnResult({
      reference: 'acme-org/service#265',
      summary: 'Spoofed executor',
      evidence: ['https://github.com/acme-org/service/issues/265#issuecomment-1'],
      sessionId: record.sessionId,
      agent: env.agents.get(record.sessionId),
      verification: {
        target: { kind: 'commit', commit: COMMIT_A, version: '1.0.0' },
        environment: 'Linux x64',
        kind: 'independent',
        executorSessionId: 'sess-someone-else',
        verdict: 'pass',
      },
    }),
    err => err?.code === 'SOURCE_MISMATCH',
  )

  await assert.rejects(
    () => env.taskReturn.returnResult({
      reference: 'acme-org/service#265',
      summary: 'Wrong commit tested',
      evidence: ['https://github.com/acme-org/service/issues/265#issuecomment-2'],
      sessionId: record.sessionId,
      agent: env.agents.get(record.sessionId),
      verification: {
        target: { kind: 'commit', commit: COMMIT_B, version: '1.0.0' },
        environment: 'Linux x64',
        kind: 'independent',
        verdict: 'pass',
      },
    }),
    err => err?.code === 'SUBJECT_MISMATCH',
  )

  const subAgent = env.agents.ensure('sess-sub', record.sessionId)
  await assert.rejects(
    () => env.taskReturn.returnResult({
      reference: 'acme-org/service#265',
      summary: 'Subagent tries to submit',
      evidence: ['https://github.com/acme-org/service/issues/265#issuecomment-3'],
      sessionId: 'sess-sub',
      agent: subAgent,
      verification: {
        target: { kind: 'commit', commit: COMMIT_A, version: '1.0.0' },
        environment: 'Linux x64',
        kind: 'independent',
        verdict: 'pass',
      },
    }),
    err => err?.code === 'UNAUTHORIZED_SESSION',
  )
})

test('investigation task runs read-only without worktree, records work-record, refuses main checkout for code edit, and escalates to isolated worktree', async t => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-no-wt-esc-'))
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }))
  const { main, head } = await initMainRepo(repoRoot)
  const env = setupEnv(t, { mainRepoPath: main, number: 266, title: 'Investigate bug and fix if needed' })

  const invRecord = await dispatchIssueExecution({
    space: env.space,
    intake: env.intake,
    slot: env.makeSlot('slot-inv-1'),
    intakeStore: env.intakeStore,
    worktreeStore: null,
    executionStore: env.executionStore,
    sessionController: env.sessionController,
    workspaceRegistry: env.workspaceRegistry,
    agents: env.agents,
    subagents: env.subagents,
    liveSessions: env.liveSessions,
    setPermission: env.setPermission,
    deliveryId: 'deliv-inv-1',
    noWorktree: true,
    workKind: 'investigation',
  })

  assert.equal(invRecord.worktreeMode, 'no-worktree')
  assert.equal(invRecord.workKind, 'investigation')
  assert.equal(invRecord.worktreePath, null)
  assert.equal(invRecord.permissionPreset, 'read-only')

  const gh = makeGitHub({ viewer: 'alice' })
  gh.addRepo('acme-org/service')
  gh.addIssue(env.ref, { title: 'Investigate bug and fix if needed' })
  const wr = await executeRecordWork({
    reference: 'acme-org/service#266',
    title: '调查结论',
    summary: '根因已定位在配置解析路径，需要修改源码修复。',
    role: 'execution',
    kind: 'finding',
    tradeoffs: ['先不改码，交回工作树分配后再实现'],
    version: { label: '调查对象：线上当前配置（版本不明）' },
    verification: [{ result: '复现配置解析异常并记录现象' }],
    evidence: [{ label: '原单', url: 'https://github.com/acme-org/service/issues/266' }],
    listSpaces: () => env.store.listSpaces({ includeArchived: true }),
    workspaceRegistry: env.workspaceRegistry,
    intakeStore: env.intakeStore,
    executionStore: env.executionStore,
    workStore: env.workRecordStore,
    exec: gh.exec,
    env: {},
    agent: env.agents.get(invRecord.sessionId),
  })
  assert.equal(wr.status, 'verified')

  env.executionStore.releaseSeat(invRecord.id, { reason: 'settled:investigation-done' })

  // Escalation must reject main checkout as worktree.
  await assert.rejects(
    () => dispatchIssueExecution({
      space: env.space,
      intake: env.intake,
      slot: env.makeSlot('slot-fix-bad'),
      intakeStore: env.intakeStore,
      worktreeStore: null,
      executionStore: env.executionStore,
      sessionController: env.sessionController,
      workspaceRegistry: env.workspaceRegistry,
      agents: env.agents,
      subagents: env.subagents,
      deliveryId: 'deliv-fix-bad',
      noWorktree: false,
      prepareWorktree: async () => ({ record: { id: 'wt-main', path: main, branch: 'main', baseCommit: head } }),
    }),
    err => err?.code === 'WORKTREE_ISOLATION_REQUIRED',
  )

  const wtDir = path.join(repoRoot, 'service-wt-266')
  await git(main, ['worktree', 'add', '-b', 'issue/266-fix', wtDir, 'main'])
  let prepareCalls = 0
  const escalated = await dispatchIssueExecution({
    space: env.space,
    intake: env.intake,
    slot: env.makeSlot('slot-fix-1'),
    intakeStore: env.intakeStore,
    worktreeStore: null,
    executionStore: env.executionStore,
    sessionController: env.sessionController,
    workspaceRegistry: env.workspaceRegistry,
    agents: env.agents,
    subagents: env.subagents,
    deliveryId: 'deliv-fix-1',
    noWorktree: false,
    prepareWorktree: async () => {
      prepareCalls += 1
      return { record: { id: 'wt-266', path: wtDir, branch: 'issue/266-fix', baseCommit: head } }
    },
  })

  assert.equal(prepareCalls, 1)
  assert.equal(escalated.worktreeMode, 'worktree')
  assert.equal(escalated.worktreePath, wtDir)
  assert.equal(escalated.branch, 'issue/266-fix')
  assert.ok(escalated.escalatedFromNoWorktreeAt)
  assert.notEqual(escalated.sessionId, invRecord.sessionId)
  assert.equal(escalated.sessions.length, 2)
  assert.equal(escalated.sessions[0].sessionId, invRecord.sessionId)
  assert.equal(escalated.sessions[1].replaces, invRecord.sessionId)
  assert.match(env.sessionController.calls.prompted.at(-1).text, /branch=issue\/266-fix/)
  assert.equal(buildDispatchPrompt({ record: invRecord, deliveryId: 'x', intake: env.intake }).includes('mode=no-worktree'), true)
})

test('multi-repo enforces business-repo ownership for no-worktree: coordination repo is rejected and business repo succeeds read-only', async t => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-no-wt-multi-'))
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }))
  const { main: coordDir } = await initMainRepo(repoRoot, 'coord')
  const { main: bizDir } = await initMainRepo(repoRoot, 'biz')
  const stateDir = path.join(repoRoot, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = store.createSpace({ name: 'Multi' })
  store.enableMultiRepo({
    spaceId: space.id,
    workspace: { id: 'ws-coord', title: 'coord', path: coordDir },
    repoFacts: {
      gitRoot: coordDir, repoName: 'coord',
      remote: { name: 'origin', url: 'https://github.com/acme-org/coord.git', host: 'github.com', owner: 'acme-org', repo: 'coord' },
      devBranch: { name: 'main', source: 'local', ref: 'refs/heads/main', remote: null },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-biz', title: 'biz', path: bizDir },
    repoFacts: {
      gitRoot: bizDir, repoName: 'biz',
      remote: { name: 'origin', url: 'https://github.com/acme-org/biz.git', host: 'github.com', owner: 'acme-org', repo: 'biz' },
      devBranch: { name: 'main', source: 'remote', ref: 'refs/remotes/origin/main', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  store.setManagerSession({ spaceId: space.id, sessionId: 'sess-manager' })
  const multiSpace = store.getSpace(space.id)

  const intakeStore = openIntakeStore(path.join(stateDir, 'intake.json'))
  const coordRef = parseIssueReference('acme-org/coord#10')
  intakeStore.takeOver({
    space: multiSpace, ref: coordRef,
    issue: { number: 10, url: 'https://github.com/acme-org/coord/issues/10', title: 'Coord issue', state: 'OPEN', body: '交付类型：report' },
    sessionId: 'sess-manager', model: null, startRequested: true,
  })
  const bizRef = parseIssueReference('acme-org/biz#20')
  intakeStore.takeOver({
    space: multiSpace, ref: bizRef,
    issue: { number: 20, url: 'https://github.com/acme-org/biz/issues/20', title: 'Verify biz package', state: 'OPEN', body: 'Verify biz DMG' },
    sessionId: 'sess-manager', model: null, startRequested: true,
  })
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const membersCoord = new Set(['sess-manager'])
  const membersBiz = new Set()
  const workspaceRegistry = makeWorkspaceRegistry([
    { id: 'ws-coord', path: coordDir, title: 'coord', get sessionIds() { return [...membersCoord] }, async attachSession(id) { membersCoord.add(id) } },
    { id: 'ws-biz', path: bizDir, title: 'biz', get sessionIds() { return [...membersBiz] }, async attachSession(id) { membersBiz.add(id) } },
  ])
  const sessionController = makeSessionController({ workspacePaths: new Map([['ws-coord', coordDir], ['ws-biz', bizDir]]) })
  sessionController.registerExisting({ sessionId: 'sess-manager', cwd: coordDir })
  const agents = new Map([['sess-manager', { id: 'sess-manager', status: 'idle', session: { id: 'sess-manager', header: { cwd: coordDir } }, whenIdle: async () => {}, inject() {} }]])
  const origCreate = sessionController.create.bind(sessionController)
  sessionController.create = async args => {
    const out = await origCreate(args)
    agents.set(out.sessionId, { id: out.sessionId, status: 'idle', session: { id: out.sessionId, header: { cwd: bizDir } }, whenIdle: async () => {}, inject() {} })
    return out
  }
  const liveSessions = { get: id => sessionController.sessions.get(id) }
  const setPermission = (live, preset) => { sessionController.presetCalls.push({ sessionId: live.id, preset }) }

  await assert.rejects(
    () => dispatchIssueExecution({
      space: multiSpace,
      intake: intakeStore.getTakeover(coordRef),
      slot: { slotId: 'slot-c1', status: 'granted', spaceId: multiSpace.id, issueKey: 'github.com/acme-org/coord#10' },
      intakeStore, worktreeStore: null, executionStore, sessionController, workspaceRegistry,
      agents: { get: id => agents.get(id) }, subagents: { waitForTreeWork: async () => true },
      liveSessions, setPermission, deliveryId: 'deliv-coord-1', noWorktree: true,
    }),
    err => err?.code === 'COORDINATION_REPO_NOT_BUSINESS',
  )

  const bizRec = await dispatchIssueExecution({
    space: multiSpace,
    intake: intakeStore.getTakeover(bizRef),
    slot: { slotId: 'slot-b1', status: 'granted', spaceId: multiSpace.id, issueKey: 'github.com/acme-org/biz#20' },
    intakeStore, worktreeStore: null, executionStore, sessionController, workspaceRegistry,
    agents: { get: id => agents.get(id) }, subagents: { waitForTreeWork: async () => true },
    liveSessions, setPermission, deliveryId: 'deliv-biz-1', noWorktree: true, workKind: 'verification',
    verificationTarget: { kind: 'package', version: '1.2.3' },
  })
  assert.equal(bizRec.worktreeMode, 'no-worktree')
  assert.equal(bizRec.permissionPreset, 'read-only')
  assert.equal(sessionController.calls.presetBeforePrompt[0].preset, 'read-only')
})

test('sourceExecutionId mismatch across issues is rejected', async t => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-no-wt-src-'))
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }))
  const { main } = await initMainRepo(repoRoot)
  const env = setupEnv(t, { mainRepoPath: main, number: 267, title: 'Verify fix linked to dev execution' })

  const otherRef = parseIssueReference('acme-org/service#999')
  env.intakeStore.takeOver({
    space: env.space, ref: otherRef,
    issue: { number: 999, url: 'https://github.com/acme-org/service/issues/999', title: 'Other', state: 'OPEN', body: 'other' },
    sessionId: 'sess-manager', model: null, startRequested: true,
  })
  const otherIntake = env.intakeStore.getTakeover(otherRef)
  const { record: otherExec } = env.executionStore.acquireSeat({
    space: env.space, intake: otherIntake,
    slot: { slotId: 'slot-999', status: 'granted', spaceId: env.space.id, issueKey: 'github.com/acme-org/service#999' },
  })

  const verifyRec = await dispatchIssueExecution({
    space: env.space, intake: env.intake, slot: env.makeSlot('slot-267'),
    intakeStore: env.intakeStore, worktreeStore: null, executionStore: env.executionStore,
    sessionController: env.sessionController, workspaceRegistry: env.workspaceRegistry,
    agents: env.agents, subagents: env.subagents, liveSessions: env.liveSessions, setPermission: env.setPermission,
    deliveryId: 'deliv-267-1', noWorktree: true, workKind: 'verification',
    verificationTarget: { kind: 'package', version: '3.0.0' },
  })

  await assert.rejects(
    () => env.taskReturn.returnResult({
      reference: 'acme-org/service#267',
      summary: 'Linked wrong execution',
      evidence: ['https://github.com/acme-org/service/issues/267'],
      sessionId: verifyRec.sessionId,
      agent: env.agents.get(verifyRec.sessionId),
      verification: {
        target: { kind: 'package', version: '3.0.0' },
        environment: 'macOS 15',
        kind: 'independent',
        sourceExecutionId: otherExec.id,
        verdict: 'pass',
      },
    }),
    err => err?.code === 'SOURCE_MISMATCH',
  )
})
