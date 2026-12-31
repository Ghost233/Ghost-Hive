import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { dispatchIssueExecution } from '../plugin/dsh-ghost-hive/lib/execution.js'
import { recoverIssueExecution } from '../plugin/dsh-ghost-hive/lib/recovery.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'
import { evaluateVerificationEvidence } from '../plugin/dsh-ghost-hive/lib/no-worktree.js'

const execFileAsync = promisify(execFile)
const REPO_KEY = 'github.com/acme-org/join-264-svc'

function sha256File(filePath) {
  return 'sha256:' + crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function defaultGitEnv() {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: 'Hive Test',
    GIT_AUTHOR_EMAIL: 'hive@example.invalid',
    GIT_COMMITTER_NAME: 'Hive Test',
    GIT_COMMITTER_EMAIL: 'hive@example.invalid',
  }
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: defaultGitEnv(),
  }).trim()
}

function makeFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join-264-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const origin = path.join(root, 'origin.git')
  const checkout = path.join(root, 'checkout')
  const wtRoot = path.join(root, 'worktrees')
  const artifactRoot = path.join(root, 'artifacts')
  const outputRoot = path.join(root, 'outputs')
  const stateDir = path.join(root, 'state')
  for (const dir of [wtRoot, artifactRoot, outputRoot, stateDir]) fs.mkdirSync(dir, { recursive: true })

  // Real temporary git repositories using default Git configuration.
  git(root, ['init', '--bare', origin])
  git(root, ['clone', origin, checkout])
  git(checkout, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(checkout, 'README.md'), 'init\n')
  git(checkout, ['add', 'README.md'])
  git(checkout, ['commit', '-m', 'init'])
  git(checkout, ['push', '-u', 'origin', 'dev'])
  const baseCommit = git(checkout, ['rev-parse', 'HEAD'])
  git(checkout, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/join-264-svc.git'])

  const gitEnv = defaultGitEnv()
  const localExec = (cmd, args, opts) => {
    if (cmd === 'git' && Array.isArray(args)) {
      const fetchIdx = args.indexOf('fetch')
      if (fetchIdx !== -1 && args[fetchIdx + 2] === 'origin') {
        const rewritten = args.slice()
        rewritten[fetchIdx + 2] = origin
        return execFileAsync(cmd, rewritten, opts)
      }
    }
    return execFileAsync(cmd, args, opts)
  }
  const prepareWorktree = options => prepareIssueWorktree({ ...options, exec: localExec, env: gitEnv })

  const intakeStore = openIntakeStore(path.join(stateDir, 'intake.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))

  const space = {
    id: 'space-join-264',
    name: 'Join 264 Space',
    multiRepoMode: false,
    worktreeRoot: wtRoot,
    repo: {
      workspaceId: 'ws-main',
      workspaceTitle: 'checkout',
      workspacePath: checkout,
      remote: { name: 'origin', url: 'https://github.com/acme-org/join-264-svc.git', host: 'github.com', owner: 'acme-org', repo: 'join-264-svc' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'Owner', sessionId: 'owner-session' },
    },
  }

  function makeWorkspace(id, title, dir) {
    const ws = {
      id,
      title,
      path: dir,
      sessionIds: [],
      async attachSession(sessionId) {
        if (!ws.sessionIds.includes(sessionId)) ws.sessionIds.push(sessionId)
      },
    }
    return ws
  }

  const workspaces = new Map([['ws-main', makeWorkspace('ws-main', 'checkout', checkout)]])
  const workspaceRegistry = {
    list: () => [...workspaces.values()],
    get: id => workspaces.get(id) ?? null,
    create: async (dir, title) => {
      const ws = makeWorkspace('ws-' + (workspaces.size + 1), title, dir)
      workspaces.set(ws.id, ws)
      return ws
    },
  }

  const sessions = new Map()
  const liveSessions = new Map()
  const workingDirectory = {
    get: session => sessions.get(session.id).cwd,
    async set(agent, cwd) { sessions.get(agent.session.id).cwd = cwd },
  }
  const calls = { created: [], prompted: [], permissions: [], verifyCalls: [] }
  let seq = 0

  const sessionController = {
    list: async () => ({
      items: [...sessions.values()].map(s => ({
        sessionId: s.sessionId,
        cwd: s.cwd,
        running: s.running,
      })),
    }),
    state: async ({ sessionId }) => {
      const s = sessions.get(sessionId)
      if (!s) {
        const err = new Error('session/not-found: ' + sessionId)
        err.code = 'session/not-found'
        throw err
      }
      return structuredClone(s.state)
    },
    create: async ({ workspaceId, cwd } = {}) => {
      seq += 1
      const sessionId = 'sess-' + seq
      const resolvedCwd = cwd ?? workspaces.get(workspaceId)?.path ?? null
      const entry = { sessionId, cwd: resolvedCwd, running: false, queue: [], events: [], state: { running: false, queue: [], pendingInput: [] } }
      sessions.set(sessionId, entry)
      liveSessions.set(sessionId, { id: sessionId, header: { cwd: resolvedCwd }, preset: 'default' })
      calls.created.push({ sessionId, cwd: resolvedCwd })
      return { sessionId }
    },
    events: async ({ address }) => {
      const s = sessions.get(address.sessionId)
      if (!s) {
        const err = new Error('session/not-found: ' + address.sessionId)
        err.code = 'session/not-found'
        throw err
      }
      return { items: structuredClone(s.events), queue: s.queue, hasMore: false }
    },
    prompt: async request => {
      const s = sessions.get(request.sessionId)
      if (!s) return { accepted: false, reason: 'session/not-found' }
      calls.prompted.push({ requestId: request.requestId, sessionId: request.sessionId, text: request.content?.[0]?.text ?? '' })
      const userSeq = s.events.length + 1
      s.events.push({ type: 'turn/start', seq: userSeq, data: { turn: 1 } })
      s.events.push({
        type: 'user/message',
        seq: userSeq + 1,
        data: { role: 'user', source: { kind: 'user' }, rpcId: request.requestId, content: request.content },
      })
      s.events.push({ type: 'turn/end', seq: userSeq + 2, data: { turn: 1, reason: 'stop' } })
      return { accepted: true }
    },
  }

  const agents = { get: id => (sessions.has(id) ? { id, status: 'idle', session: liveSessions.get(id) } : undefined) }
  const subagents = { list: () => [] }
  const jobs = { list: () => [] }
  const setPermission = async (live, preset) => {
    live.preset = preset
    calls.permissions.push({ sessionId: live.id, preset })
  }

  function writeArtifact(name, data = 'stable-binary-v1\n') {
    const filePath = path.join(artifactRoot, name)
    fs.writeFileSync(filePath, data)
    return { path: filePath, digest: sha256File(filePath), sizeBytes: fs.statSync(filePath).size }
  }

  function makeSignedTarget(artifact, overrides = {}) {
    return {
      kind: 'candidate',
      version: '1.2.0',
      commit: baseCommit,
      digest: artifact.digest,
      stable: true,
      environment: { os: 'macos', arch: 'arm64' },
      source: { repoKey: REPO_KEY, commit: baseCommit },
      config: { profile: 'release' },
      signatureRequirement: { required: true, signer: 'ci-bot', algorithm: 'ed25519' },
      artifact: {
        path: artifact.path,
        digest: artifact.digest,
        sizeBytes: artifact.sizeBytes,
        version: '1.2.0',
        commit: baseCommit,
        source: { repoKey: REPO_KEY, commit: baseCommit },
        config: { profile: 'release' },
        signature: { signed: true, status: 'valid', signer: 'ci-bot', algorithm: 'ed25519' },
      },
      ...overrides,
    }
  }

  function addIntake(number, { body = '## 验收标准\n- [ ] 完成验证', worktreeMode = null, workKind = null, verificationTarget = null } = {}) {
    const ref = {
      key: REPO_KEY + '#' + number,
      repoKey: REPO_KEY,
      host: 'github.com',
      owner: 'acme-org',
      repo: 'join-264-svc',
      number,
      url: 'https://github.com/acme-org/join-264-svc/issues/' + number,
    }
    const issue = {
      ...ref,
      title: 'Issue #' + number,
      body,
      bodyExcerpt: body,
      bodyTruncated: false,
      state: 'OPEN',
      stateReason: null,
      labels: ['ready-for-agent'],
      author: 'fixture',
      createdAt: '2026-12-20T00:00:00Z',
      updatedAt: '2026-12-25T00:00:00Z',
    }
    intakeStore.takeOver({
      space,
      ref,
      issue,
      sessionId: 'manager-session',
      startRequested: true,
      startSource: { kind: 'user', sessionId: 'manager-session', message: 'start ' + number },
      queue: { ready: true, manualPriority: 0, readyAt: '2026-12-25T00:00:00Z' },
      worktreeMode,
      workKind,
      verificationTarget,
    })
    return intakeStore.getTakeover({ repoKey: REPO_KEY, number })
  }

  const slotOf = number => ({
    slotId: 'slot-' + number,
    status: 'granted',
    spaceId: space.id,
    issueKey: REPO_KEY + '#' + number,
    resources: [],
    expiresAt: null,
  })

  function markObservedOpenRound(record, deliveryId) {
    return executionStore.update(record.id, next => {
      const d = next.deliveries.find(item => item.id === deliveryId)
      if (d) {
        d.status = 'observed'
        d.userSeq = 1
        d.endSeq = null
        d.endKind = null
      }
      next.status = 'active'
    })
  }

  return {
    root, origin, checkout, wtRoot, artifactRoot, outputRoot, stateDir, baseCommit,
    space, intakeStore, executionStore, worktreeStore, workspaceRegistry,
    sessions, liveSessions, workingDirectory, sessionController, agents, subagents, jobs, setPermission,
    prepareWorktree, calls, writeArtifact, makeSignedTarget, addIntake, slotOf, markObservedOpenRound,
    gitEnv,
  }
}

test('candidateEscalated fallback from no-worktree enforces shared writer lock and opens a fresh worktree session instead of reusing read-only', async t => {
  const f = makeFixture(t)
  const artifact = f.writeArtifact('app-v1.bin')
  const target = f.makeSignedTarget(artifact, {
    outputIsolation: { sharedOutputKey: 'shared-dist-slot', required: true },
  })
  const verifySignature = ({ digest }) => ({ valid: digest === artifact.digest, signer: 'ci-bot', algorithm: 'ed25519' })

  // 1) First ticket holds the shared output slot in no-worktree mode.
  const intake601 = f.addIntake(601, { worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: target })
  const rec601 = await dispatchIssueExecution({
    space: f.space, intake: intake601, slot: f.slotOf(601),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    liveSessions: f.liveSessions, setPermission: f.setPermission,
    worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: target,
    stateDir: f.stateDir, outputRoot: f.outputRoot, artifactRoots: [f.artifactRoot],
    verifySignature,
    deliveryId: 'd-601-1',
  })
  assert.equal(rec601.worktreeMode, 'no-worktree')
  assert.equal(rec601.candidateResolution.reuse, true)
  assert.equal(f.liveSessions.get(rec601.sessionId).preset, 'read-only')

  // 2) Second ticket runs in no-worktree mode first, getting a read-only session bound to checkout.
  const initialTarget602 = f.makeSignedTarget(artifact)
  const intake602 = f.addIntake(602, { worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: initialTarget602 })
  const rec602First = await dispatchIssueExecution({
    space: f.space, intake: intake602, slot: f.slotOf(602),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    liveSessions: f.liveSessions, setPermission: f.setPermission,
    worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: initialTarget602,
    stateDir: f.stateDir, outputRoot: f.outputRoot, artifactRoots: [f.artifactRoot],
    verifySignature,
    deliveryId: 'd-602-1',
  })
  assert.equal(rec602First.worktreeMode, 'no-worktree')
  assert.equal(f.liveSessions.get(rec602First.sessionId).preset, 'read-only')
  const readOnlySession602 = rec602First.sessionId

  // Release 602 seat so it can take a second round, then escalate via sharedOutputKey conflict!
  f.executionStore.releaseSeat(rec602First.id, { reason: 'round-done' })
  const rec602Escalated = await dispatchIssueExecution({
    space: f.space, intake: intake602, slot: f.slotOf(602),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    liveSessions: f.liveSessions, setPermission: f.setPermission,
    prepareWorktree: f.prepareWorktree,
    worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: target,
    stateDir: f.stateDir, outputRoot: f.outputRoot, artifactRoots: [f.artifactRoot],
    verifySignature,
    deliveryId: 'd-602-2',
  })
  assert.equal(rec602Escalated.worktreeMode, 'worktree')
  assert.equal(rec602Escalated.candidateResolution.isolation.fallbackToWorktree, true)
  assert.notEqual(rec602Escalated.sessionId, readOnlySession602, 'candidateEscalated must not reuse old read-only session')
  assert.notEqual(f.liveSessions.get(rec602Escalated.sessionId).preset, 'read-only')
  assert.notEqual(rec602Escalated.worktreePath, f.checkout)

  // 3) Third ticket escalates onto a shared worktree whose writer is held by another ticket:
  //    checkSharedWriterHeld must STILL run even though useNoWorktree started true!
  const wtOwner = await f.prepareWorktree({
    space: f.space,
    intake: f.addIntake(603),
    slot: f.slotOf(603),
    intakeStore: f.intakeStore,
    store: f.worktreeStore,
    sharedDelivery: { key: 'shared-603', mode: 'serial' },
  })
  const intake604 = f.addIntake(604, { worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: target })
  const promptsBefore = f.calls.prompted.length
  await assert.rejects(
    () => dispatchIssueExecution({
      space: f.space, intake: intake604, slot: f.slotOf(604),
      intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
      sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
      agents: f.agents, subagents: f.subagents, jobs: f.jobs,
      liveSessions: f.liveSessions, setPermission: f.setPermission,
      prepareWorktree: async () => ({
        record: {
          ...wtOwner.record,
          sharedDelivery: { ...wtOwner.record.sharedDelivery, activeWriter: { issueKey: REPO_KEY + '#603', acquiredAt: '2026-12-29T00:00:00Z' } },
        },
      }),
      worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: target,
      stateDir: f.stateDir, outputRoot: f.outputRoot, artifactRoots: [f.artifactRoot],
      verifySignature,
      deliveryId: 'd-604-1',
    }),
    err => err.code === 'SHARED_WORKTREE_WRITER_CONFLICT',
  )
  assert.equal(f.calls.prompted.length, promptsBefore)
  const rec604 = f.executionStore.getByIssue(REPO_KEY, 604)
  assert.equal(rec604.seats.at(-1).status, 'released')
  assert.equal(rec604.seats.at(-1).releaseReason, 'shared-worktree-writer-conflict')
})

test('recoverIssueExecution rejects redispatch/reopen on artifact tampering, signature failure, or target drift before releasing seat, then forwards verifiers on clean reopen', async t => {
  const f = makeFixture(t)
  const originalContent = 'signed-artifact-content\n'
  const artifact = f.writeArtifact('pkg-v2.bin', originalContent)
  const target = f.makeSignedTarget(artifact)
  const validVerifier = ({ digest }) => {
    f.calls.verifyCalls.push(digest)
    return { valid: digest === artifact.digest, signer: 'ci-bot', algorithm: 'ed25519' }
  }
  const intake = f.addIntake(701, { worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: target })
  const first = await dispatchIssueExecution({
    space: f.space, intake, slot: f.slotOf(701),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    liveSessions: f.liveSessions, setPermission: f.setPermission,
    worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: target,
    stateDir: f.stateDir, outputRoot: f.outputRoot, artifactRoots: [f.artifactRoot],
    verifySignature: validVerifier,
    deliveryId: 'd-701-1',
  })
  assert.equal(first.candidateResolution.reuse, true)
  assert.equal(first.candidateResolution.checks.signature.status, 'verified')

  // Mark delivery lost/rejected for redispatch check first.
  f.executionStore.update(first.id, next => {
    next.deliveries[0].status = 'rejected'
    next.deliveries[0].endKind = 'rejected'
    next.status = 'waiting-verification'
  })

  // 1) Artifact tampering blocks redispatch without releasing seat.
  fs.writeFileSync(artifact.path, 'tampered!\n')
  await assert.rejects(
    () => recoverIssueExecution({
      repoKey: REPO_KEY, number: 701, action: 'redispatch',
      executionStore: f.executionStore, intakeStore: f.intakeStore, worktreeStore: f.worktreeStore,
      sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
      agents: f.agents, subagents: f.subagents, jobs: f.jobs,
      liveSessions: f.liveSessions, setPermission: f.setPermission,
      stateDir: f.stateDir, outputRoot: f.outputRoot, artifactRoots: [f.artifactRoot],
      verifySignature: validVerifier,
      resolveSpace: () => f.space,
    }),
    err => err.code === 'CANDIDATE_MUTATED',
  )
  assert.equal(f.executionStore.getById(first.id).seats.at(-1).status, 'held')
  fs.writeFileSync(artifact.path, originalContent)

  // 2) Missing/failing signature verifier blocks redispatch without releasing seat.
  await assert.rejects(
    () => recoverIssueExecution({
      repoKey: REPO_KEY, number: 701, action: 'redispatch',
      executionStore: f.executionStore, intakeStore: f.intakeStore, worktreeStore: f.worktreeStore,
      sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
      agents: f.agents, subagents: f.subagents, jobs: f.jobs,
      liveSessions: f.liveSessions, setPermission: f.setPermission,
      stateDir: f.stateDir, outputRoot: f.outputRoot, artifactRoots: [f.artifactRoot],
      verifySignature: null,
      resolveSpace: () => f.space,
    }),
    err => err.code === 'CANDIDATE_MUTATED',
  )
  assert.equal(f.executionStore.getById(first.id).seats.at(-1).status, 'held')

  // 3) Simulate lost session and check reopen guards.
  f.executionStore.update(first.id, next => {
    next.deliveries[0].status = 'observed'
    next.deliveries[0].endKind = null
    next.status = 'active'
  })
  f.sessions.delete(first.sessionId)
  f.liveSessions.delete(first.sessionId)
  const createdBefore = f.calls.created.length

  // 3a) Tampered artifact blocks reopen.
  fs.writeFileSync(artifact.path, 'tampered-before-reopen\n')
  await assert.rejects(
    () => recoverIssueExecution({
      repoKey: REPO_KEY, number: 701, action: 'reopen',
      executionStore: f.executionStore, intakeStore: f.intakeStore, worktreeStore: f.worktreeStore,
      sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
      agents: f.agents, subagents: f.subagents, jobs: f.jobs,
      liveSessions: f.liveSessions, setPermission: f.setPermission,
      stateDir: f.stateDir, outputRoot: f.outputRoot, artifactRoots: [f.artifactRoot],
      verifySignature: validVerifier,
      resolveSpace: () => f.space,
    }),
    err => err.code === 'CANDIDATE_MUTATED',
  )
  assert.equal(f.calls.created.length, createdBefore)
  assert.equal(f.executionStore.getById(first.id).seats.at(-1).status, 'held')
  fs.writeFileSync(artifact.path, originalContent)

  // 3b) Invalid signature blocks reopen.
  await assert.rejects(
    () => recoverIssueExecution({
      repoKey: REPO_KEY, number: 701, action: 'reopen',
      executionStore: f.executionStore, intakeStore: f.intakeStore, worktreeStore: f.worktreeStore,
      sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
      agents: f.agents, subagents: f.subagents, jobs: f.jobs,
      liveSessions: f.liveSessions, setPermission: f.setPermission,
      stateDir: f.stateDir, outputRoot: f.outputRoot, artifactRoots: [f.artifactRoot],
      verifySignature: () => ({ valid: false, reason: 'revoked signer' }),
      resolveSpace: () => f.space,
    }),
    err => err.code === 'CANDIDATE_MUTATED',
  )
  assert.equal(f.calls.created.length, createdBefore)
  assert.equal(f.executionStore.getById(first.id).seats.at(-1).status, 'held')

  // 3b-2) Intake target drift (cleanBuild / signatureRequirement / config) blocks reopen without releasing seat.
  const intakeFile = path.join(f.stateDir, 'intake.json')
  const rawIntake = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
  const entry701 = rawIntake.intakes.find(item => item.number === 701)
  const savedTarget701 = structuredClone(entry701.verificationTarget)
  entry701.verificationTarget = { ...savedTarget701, cleanBuild: true }
  fs.writeFileSync(intakeFile, JSON.stringify(rawIntake, null, 2))
  const driftedIntakeStore = openIntakeStore(intakeFile)
  await assert.rejects(
    () => recoverIssueExecution({
      repoKey: REPO_KEY, number: 701, action: 'reopen',
      executionStore: f.executionStore, intakeStore: driftedIntakeStore, worktreeStore: f.worktreeStore,
      sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
      agents: f.agents, subagents: f.subagents, jobs: f.jobs,
      liveSessions: f.liveSessions, setPermission: f.setPermission,
      stateDir: f.stateDir, outputRoot: f.outputRoot, artifactRoots: [f.artifactRoot],
      verifySignature: validVerifier,
      resolveSpace: () => f.space,
    }),
    err => err.code === 'CANDIDATE_MUTATED',
  )
  assert.equal(f.calls.created.length, createdBefore)
  assert.equal(f.executionStore.getById(first.id).seats.at(-1).status, 'held')
  entry701.verificationTarget = savedTarget701
  fs.writeFileSync(intakeFile, JSON.stringify(rawIntake, null, 2))

  // 3c) Clean artifact + valid verifier forwards options to dispatch and reopens read-only.
  const verifyCallsBefore = f.calls.verifyCalls.length
  const reopened = await recoverIssueExecution({
    repoKey: REPO_KEY, number: 701, action: 'reopen',
    executionStore: f.executionStore, intakeStore: f.intakeStore, worktreeStore: f.worktreeStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    liveSessions: f.liveSessions, setPermission: f.setPermission,
    stateDir: f.stateDir, outputRoot: f.outputRoot, artifactRoots: [f.artifactRoot],
    verifySignature: validVerifier,
    resolveSpace: () => f.space,
  })
  assert.ok(f.calls.verifyCalls.length > verifyCallsBefore + 1, 'reopen must re-verify signature in both recovery and dispatch')
  assert.notEqual(reopened.reopen.sessionId, first.sessionId)
  assert.equal(f.liveSessions.get(reopened.reopen.sessionId).preset, 'read-only')
  const after = f.executionStore.getById(first.id)
  assert.equal(after.worktreeMode, 'no-worktree')
  assert.equal(after.candidateResolution.reuse, true)
  assert.equal(after.candidateResolution.checks.signature.status, 'verified')
})

test('resumeManaged refuses auto-reopen on artifact or host-receipt drift and TOCTOU mutation, and reopens read-only when intact', async t => {
  const f = makeFixture(t)
  const originalContent = 'host-receipt-artifact\n'
  const artifact = f.writeArtifact('pkg-receipt.bin', originalContent)
  const target = f.makeSignedTarget(artifact)
  let receipts = [{
    receiptId: 'rcpt-801',
    repoKey: REPO_KEY,
    digest: artifact.digest,
    signatureVerified: true,
    signature: { status: 'verified', signer: 'ci-bot', algorithm: 'ed25519', expiresAt: '2030-01-01T00:00:00Z' },
  }]
  const intake = f.addIntake(801, { worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: target })
  const first = await dispatchIssueExecution({
    space: f.space, intake, slot: f.slotOf(801),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    liveSessions: f.liveSessions, setPermission: f.setPermission,
    worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: target,
    stateDir: f.stateDir, outputRoot: f.outputRoot, artifactRoots: [f.artifactRoot],
    verifiedArtifactReceipts: receipts,
    deliveryId: 'd-801-1',
  })
  assert.equal(first.candidateResolution.reuse, true)
  assert.equal(first.candidateResolution.checks.signature.mode, 'host-receipt')
  f.markObservedOpenRound(first, 'd-801-1')
  f.sessions.delete(first.sessionId)
  f.liveSessions.delete(first.sessionId)

  const makeHost = (readIssue = null, receiptList = receipts) => {
    const services = {
      workspaceRegistry: f.workspaceRegistry,
      sessionController: f.sessionController, workingDirectory: f.workingDirectory,
      agents: f.agents,
      subagents: f.subagents,
      jobs: f.jobs,
      sessions: f.liveSessions,
    }
    return createCapacityService(
      { get: name => services[name] },
      {
        store: { getSpace: () => f.space },
        intakeStore: f.intakeStore,
        executionStore: f.executionStore,
        worktreeStore: f.worktreeStore,
        stateDir: f.stateDir,
        candidateOutputRoot: f.outputRoot,
        artifactRoots: [f.artifactRoot],
        verifiedArtifactReceipts: receiptList,
        liveSessions: f.liveSessions,
        setPermission: f.setPermission,
        nativeServices: () => services,
      },
      {
        capacity: 2,
        capacityResolveSpace: () => f.space,
        capacityReadIssue: readIssue ?? (async ({ ref }) => {
          const cur = f.intakeStore.getTakeover(ref)
          return { state: 'OPEN', bodyExcerpt: cur.bodyExcerpt, bodyTruncated: false }
        }),
      },
    ).capacityService
  }

  // 1) Artifact tampered before resumeManaged -> refuses without calling readIssue or reopening.
  let readCount = 0
  fs.writeFileSync(artifact.path, 'mutated-before-resume\n')
  await makeHost(async ({ ref }) => {
    readCount += 1
    const cur = f.intakeStore.getTakeover(ref)
    return { state: 'OPEN', bodyExcerpt: cur.bodyExcerpt, bodyTruncated: false }
  }).resumeManaged()
  assert.equal(readCount, 0)
  assert.equal(f.executionStore.getById(first.id).sessionId, first.sessionId)
  fs.writeFileSync(artifact.path, originalContent)

  // 2) Host signature receipt revoked/missing -> refuses without reopening.
  await makeHost(null, []).resumeManaged()
  assert.equal(f.executionStore.getById(first.id).sessionId, first.sessionId)

  // 3) Artifact mutated during async readResumeIssue (TOCTOU window) -> refuses reopen.
  await makeHost(async ({ ref }) => {
    fs.writeFileSync(artifact.path, 'toctou-mutated\n')
    const cur = f.intakeStore.getTakeover(ref)
    return { state: 'OPEN', bodyExcerpt: cur.bodyExcerpt, bodyTruncated: false }
  }).resumeManaged()
  assert.equal(f.executionStore.getById(first.id).sessionId, first.sessionId)
  fs.writeFileSync(artifact.path, originalContent)

  // 4) Intact artifact + valid host receipt -> auto-reopens read-only session.
  await makeHost().resumeManaged()
  const reopened = f.executionStore.getById(first.id)
  assert.notEqual(reopened.sessionId, first.sessionId)
  assert.equal(f.liveSessions.get(reopened.sessionId).preset, 'read-only')
  assert.equal(reopened.candidateResolution.reuse, true)
  assert.equal(reopened.candidateResolution.checks.signature.mode, 'host-receipt')
})

test('evaluateVerificationEvidence rejects tampered reused artifact even when reuse metadata is provided', async t => {
  const f = makeFixture(t)
  const originalContent = 'return-check-artifact\n'
  const artifact = f.writeArtifact('pkg-return.bin', originalContent)
  const target = f.makeSignedTarget(artifact)
  const intake = f.addIntake(901, { worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: target })
  const first = await dispatchIssueExecution({
    space: f.space, intake, slot: f.slotOf(901),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    liveSessions: f.liveSessions, setPermission: f.setPermission,
    worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: target,
    stateDir: f.stateDir, outputRoot: f.outputRoot, artifactRoots: [f.artifactRoot],
    verifySignature: ({ digest }) => ({ valid: digest === artifact.digest, signer: 'ci-bot', algorithm: 'ed25519' }),
    deliveryId: 'd-901-1',
  })

  fs.writeFileSync(artifact.path, 'tampered-before-return\n')
  await assert.rejects(
    () => evaluateVerificationEvidence({
      input: {
        target,
        environment: { os: 'macos', arch: 'arm64' },
        kind: 'self-test',
        verdict: 'passed',
        reuse: {
          sourceTarget: target,
          sourceEnvironment: { os: 'macos', arch: 'arm64' },
          changedScopes: [],
          scopes: [{ name: 'smoke', reused: true, reason: 'unchanged' }],
        },
      },
      execution: first,
      executionStore: f.executionStore,
      intake,
      space: f.space,
      sessionId: first.sessionId,
      sessionController: f.sessionController, workingDirectory: f.workingDirectory,
      stateDir: f.stateDir,
      artifactRoots: [f.artifactRoot],
      outputRoot: f.outputRoot,
    }),
    err => err.code === 'CANDIDATE_MUTATED',
  )
})