import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { dispatchIssueExecution, buildDispatchPrompt } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { normalizeVerificationTarget, evaluateVerificationEvidence } from '../../plugin/dsh-ghost-hive/lib/no-worktree.js'
import {
  computeArtifactDigest,
  evaluateCandidateArtifact,
  hasCandidateArtifactSpec,
  resolveAuthorizedArtifactPath,
  verifyCandidateArtifactUnchanged,
} from '../../plugin/dsh-ghost-hive/lib/candidate-artifact.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'

const execFileAsync = promisify(execFile)

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args])
  return stdout.trim()
}

function sha256File(filePath) {
  return 'sha256:' + crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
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
  await git(main, ['commit', '-m', 'candidate C1'])
  await git(main, ['remote', 'add', 'origin', origin])
  await git(main, ['push', '-u', 'origin', 'main'])
  const c1 = await git(main, ['rev-parse', 'HEAD'])
  return { main, origin, c1 }
}

function makeWorkspaceRegistry(initial = []) {
  const items = [...initial]
  return {
    items,
    list() { return [...items] },
    get(id) { return items.find(item => item.id === id) },
    async create(workspacePath, title) {
      const real = fs.realpathSync(workspacePath)
      const existing = items.find(item => item.path === real || item.path === workspacePath)
      if (existing) return existing
      const ws = {
        id: 'ws-' + (items.length + 1),
        path: real,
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

function makeSessionController() {
  const sessions = new Map()
  const calls = { created: [], prompted: [], presetCalls: [] }
  let seq = 0
  function push(session, type, data = {}) {
    const nextSeq = session.events.length === 0 ? 1 : session.events.at(-1).seq + 1
    session.events.push({ seq: nextSeq, type, time: Date.now(), data })
    session.state.cursor = nextSeq
  }
  const controller = {
    sessions,
    calls,
    async create({ workspaceId, model }) {
      const sessionId = 'session-' + (++seq)
      const s = { id: sessionId, workspaceId, model, cwd: null, parentSessionId: null, events: [], state: { running: false, cursor: 0, waitingForInput: false } }
      sessions.set(sessionId, s)
      calls.created.push({ sessionId, workspaceId })
      return { sessionId }
    },
    async rename(input) { return input },
    async prompt({ sessionId, requestId, content }) {
      const s = sessions.get(sessionId)
      if (!s) throw new Error('missing session')
      const text = content.map(c => c?.text ?? '').join('\n')
      calls.prompted.push({ sessionId, requestId, text })
      push(s, 'turn/start', { turn: 1 })
      push(s, 'user/message', { source: { kind: 'user', rpcId: requestId }, content })
      push(s, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
      return { accepted: true }
    },
    async events({ address }) {
      const s = sessions.get(address.sessionId)
      if (!s) { const err = new Error('not found'); err.name = 'ApiSessionNotFound'; throw err }
      return { records: s.events.map(event => ({ type: 'event', event })), hasMore: false }
    },
    async state({ sessionId }) {
      const s = sessions.get(sessionId)
      if (!s) { const err = new Error('not found'); err.name = 'ApiSessionNotFound'; throw err }
      return { ...s.state }
    },
    async list() {
      return {
        items: [...sessions.values()].map(s => ({
          sessionId: s.id,
          cwd: s.cwd,
          parentSessionId: s.parentSessionId,
          running: s.state.running,
          agentAvailable: true,
          blank: false,
        })),
      }
    },
  }
  return controller
}

async function setupFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-cand-unit-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const artifactsDir = path.join(root, 'artifacts')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(artifactsDir, { recursive: true })
  const { main, origin, c1 } = await initMainRepo(root, 'service')
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const ws = {
    id: 'ws-main',
    path: main,
    title: 'service',
    sessionIds: ['session-main'],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id) },
  }
  const workspaceRegistry = makeWorkspaceRegistry([ws])
  const space = store.createSpace({ name: 'Candidate Space' })
  store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: ws.id, title: ws.title, path: main },
    repoFacts: {
      gitRoot: main,
      repoName: 'service',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      devBranch: { name: 'main', source: 'local', ref: 'refs/heads/main', remote: null },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  const boundSpace = store.listSpaces().find(s => s.id === space.id)
  const controller = makeSessionController()
  const takeIssue = (number, { title = 'Verify candidate', worktreeMode = 'no-worktree', workKind = 'verification', verificationTarget = null } = {}) => {
    const ref = parseIssueReference('acme-org/service#' + number)
    const { record } = intakeStore.takeOver({
      space: boundSpace,
      ref,
      issue: { number, title, body: '验证稳定候选', state: 'OPEN', labels: [], url: ref.url, author: { login: 'alice' } },
      sessionId: 'session-main',
      startRequested: true,
      startSource: { kind: 'user', text: '接管 ' + ref.key + ' 并开工', sessionId: 'session-main', userSeq: 1 },
      worktreeMode,
      workKind,
      verificationTarget,
    })
    return record
  }
  const dispatch = (intake, opts = {}) => dispatchIssueExecution({
    space: boundSpace,
    intake,
    slot: { status: 'granted', slotId: 'slot-' + intake.number, spaceId: boundSpace.id, issueKey: intake.repoKey + '#' + intake.number },
    intakeStore,
    worktreeStore,
    executionStore,
    sessionController: controller,
    workspaceRegistry,
    stateDir,
    artifactRoots: [artifactsDir],
    verifySignature: ({ requirement, signature }) => ({
      valid: true,
      signer: signature?.signer ?? requirement?.signer ?? 'Acme Corp',
      teamId: signature?.teamId ?? requirement?.teamId ?? 'ACME123',
    }),
    liveSessions: { get: id => controller.sessions.get(id) },
    setPermission: (live, preset) => { controller.calls.presetCalls.push({ sessionId: live.id, preset }) },
    deliveryId: 'dlv-' + intake.number,
    instruction: 'Verify stable candidate',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    ...opts,
  })
  const makeArtifact = (name, bytes = 'binary-v2.4.0') => {
    const filePath = path.join(artifactsDir, name)
    fs.writeFileSync(filePath, bytes)
    return { path: filePath, digest: sha256File(filePath), sizeBytes: Buffer.byteLength(bytes) }
  }
  const baseTarget = (commit, artifact, overrides = {}) => ({
    kind: 'candidate',
    version: '2.4.0',
    commit,
    digest: artifact.digest,
    source: { repoKey: 'github.com/acme-org/service', origin: 'ci', ref: 'refs/tags/v2.4.0' },
    config: { mode: 'release', target: 'macos-arm64', flags: { analytics: false } },
    signatureRequired: true,
    cleanBuild: false,
    artifact: {
      path: artifact.path,
      version: '2.4.0',
      commit,
      digest: artifact.digest,
      sizeBytes: artifact.sizeBytes,
      source: { repoKey: 'github.com/acme-org/service', origin: 'ci', ref: 'refs/tags/v2.4.0' },
      config: { flags: { analytics: false }, target: 'macos-arm64', mode: 'release' },
      signature: { signed: true, status: 'valid', signer: 'Acme Corp', teamId: 'ACME123' },
    },
    ...overrides,
  })
  return { root, stateDir, artifactsDir, main, origin, c1, store, intakeStore, executionStore, worktreeStore, workspaceRegistry, boundSpace, controller, takeIssue, dispatch, makeArtifact, baseTarget }
}

test('reuses verified candidate artifact when version, source, config, signature, and real SHA-256 all match', async t => {
  const fx = await setupFixture(t)
  const art = fx.makeArtifact('app-2.4.0.dmg')
  const target = normalizeVerificationTarget(fx.baseTarget(fx.c1, art))
  assert.equal(hasCandidateArtifactSpec(target), true)

  const evalRes = evaluateCandidateArtifact({
    target,
    intake: { repoKey: 'github.com/acme-org/service', number: 1 },
    space: fx.boundSpace,
    executionStore: fx.executionStore,
    stateDir: fx.stateDir,
    repoWorkspacePath: fx.main,
    artifactRoots: [fx.artifactsDir],
    verifySignature: () => ({ valid: true, signer: 'Acme Corp', teamId: 'ACME123' }),
  })
  assert.equal(evalRes.stable, true)
  assert.equal(evalRes.reuse, true)
  assert.equal(evalRes.decision, 'reuse-artifact')
  assert.equal(evalRes.reason, 'reused')
  assert.equal(evalRes.checks.integrity.mode, 'file-sha256')
  assert.equal(evalRes.checks.integrity.actualDigest, art.digest)
  assert.equal(evalRes.checks.config.ok, true)
  assert.equal(evalRes.checks.signature.ok, true)
  assert.equal(evalRes.checks.source.ok, true)
  assert.equal(evalRes.checks.version.ok, true)
  assert.equal(evalRes.isolation.fallbackToWorktree, false)
})

test('rejects reuse on version, commit, source, config, signature, integrity, and cleanBuild failures', async t => {
  const fx = await setupFixture(t)
  const art = fx.makeArtifact('app-2.4.0.dmg', 'release-bytes')
  const otherBytes = 'tampered-bytes'
  const tamperedPath = path.join(fx.artifactsDir, 'app-tampered.dmg')
  fs.writeFileSync(tamperedPath, otherBytes)

  const cases = [
    ['version-mismatch', { artifact: { ...fx.baseTarget(fx.c1, art).artifact, version: '2.3.9' } }],
    ['commit-mismatch', { artifact: { ...fx.baseTarget(fx.c1, art).artifact, commit: 'b'.repeat(40) } }],
    ['source-repo-mismatch', { artifact: { ...fx.baseTarget(fx.c1, art).artifact, source: { repoKey: 'github.com/other/repo', origin: 'ci', ref: 'refs/tags/v2.4.0' } } }],
    ['source-mismatch', { artifact: { ...fx.baseTarget(fx.c1, art).artifact, source: { repoKey: 'github.com/acme-org/service', origin: 'local-dev', ref: 'refs/tags/v2.4.0' } } }],
    ['config-mismatch', { artifact: { ...fx.baseTarget(fx.c1, art).artifact, config: { mode: 'debug', target: 'macos-arm64', flags: { analytics: false } } } }],
    ['config-mismatch', { artifact: { ...fx.baseTarget(fx.c1, art).artifact, config: { mode: 'release', target: 'macos-arm64', flags: { analytics: false }, extraFlag: true } } }],
    ['config-missing', { artifact: { ...fx.baseTarget(fx.c1, art).artifact, config: undefined } }],
    ['signature-missing', { artifact: { ...fx.baseTarget(fx.c1, art).artifact, signature: undefined } }],
    ['signature-invalid', { artifact: { ...fx.baseTarget(fx.c1, art).artifact, signature: { signed: true, status: 'expired', signer: 'Acme Corp', teamId: 'ACME123' } } }],
    ['signature-invalid', { signatureRequired: false, artifact: { ...fx.baseTarget(fx.c1, art).artifact, signature: { signed: true, status: 'revoked', signer: 'Acme Corp' } } }],
    ['signature-identity-mismatch', { signatureRequirement: { required: true, teamId: 'ACME123' }, artifact: { ...fx.baseTarget(fx.c1, art).artifact, signature: { signed: true, status: 'valid', signer: 'Other', teamId: 'EVIL999' } } }],
    ['integrity-mismatch', { artifact: { ...fx.baseTarget(fx.c1, art).artifact, path: tamperedPath } }],
    ['integrity-mismatch', { artifact: { ...fx.baseTarget(fx.c1, art).artifact, sizeBytes: art.sizeBytes + 10 } }],
    ['artifact-missing', { artifact: { ...fx.baseTarget(fx.c1, art).artifact, path: path.join(fx.artifactsDir, 'missing.dmg') } }],
    ['clean-build-requested', { cleanBuild: true }],
  ]

  for (const [expectedReason, override] of cases) {
    const target = normalizeVerificationTarget(fx.baseTarget(fx.c1, art, override))
    const res = evaluateCandidateArtifact({
      target,
      intake: { repoKey: 'github.com/acme-org/service', number: 10 },
      space: fx.boundSpace,
      executionStore: fx.executionStore,
      stateDir: fx.stateDir,
      repoWorkspacePath: fx.main,
      artifactRoots: [fx.artifactsDir],
      verifySignature: expectedReason === 'signature-missing' ? null : () => ({ valid: true, signer: 'Acme Corp', teamId: 'ACME123' }),
    })
    assert.equal(res.reuse, false, 'expected no reuse for ' + expectedReason)
    assert.ok(res.reasons.includes(expectedReason), `expected ${expectedReason} in ${JSON.stringify(res.reasons)}`)
    assert.equal(res.decision, 'rebuild-isolated')
    assert.equal(res.isolation.isolated, true)
    assert.ok(res.isolation.outputDir && !res.isolation.outputDir.startsWith(fx.main))
  }
})

test('parallel verification of same stable candidate isolates build outputs and ignores continuing main development', async t => {
  const fx = await setupFixture(t)
  const art = fx.makeArtifact('app-c1.dmg', 'c1-bytes')
  const t1 = normalizeVerificationTarget(fx.baseTarget(fx.c1, art, {
    outputIsolation: { required: true, possible: true, profile: 'macos-arm64' },
  }))
  const t2 = normalizeVerificationTarget(fx.baseTarget(fx.c1, art, {
    cleanBuild: true,
    outputIsolation: { required: true, possible: true, profile: 'web' },
  }))
  const i1 = fx.takeIssue(301, { verificationTarget: t1 })
  const i2 = fx.takeIssue(302, { verificationTarget: t2 })

  const r1 = await fx.dispatch(i1)
  const r2 = await fx.dispatch(i2)

  assert.equal(r1.worktreeMode, 'no-worktree')
  assert.equal(r2.worktreeMode, 'no-worktree')
  assert.equal(r1.candidateResolution.reuse, true)
  assert.equal(r2.candidateResolution.reuse, false)
  assert.equal(r2.candidateResolution.reason, 'clean-build-requested')
  assert.equal(r1.candidateResolution.candidateKey, r2.candidateResolution.candidateKey)
  assert.ok(r1.candidateResolution.isolation.outputDir)
  assert.ok(r2.candidateResolution.isolation.outputDir)
  assert.notEqual(r1.candidateResolution.isolation.outputDir, r2.candidateResolution.isolation.outputDir)
  assert.equal(fs.existsSync(r1.candidateResolution.isolation.outputDir), true)
  assert.equal(fs.existsSync(r2.candidateResolution.isolation.outputDir), true)
  assert.equal(r1.candidateResolution.isolation.outputDir.startsWith(fx.main), false)
  assert.equal(r2.candidateResolution.isolation.outputDir.startsWith(fx.main), false)

  const prompt1 = buildDispatchPrompt({ record: r1, deliveryId: 'dlv-301', instruction: 'verify', intake: i1 })
  const prompt2 = buildDispatchPrompt({ record: r2, deliveryId: 'dlv-302', instruction: 'verify', intake: i2 })
  assert.match(prompt1, /reuse-artifact/)
  assert.match(prompt2, /rebuild-isolated/)
  assert.match(prompt2, /clean-build-requested/)

  // Development continues on main (commit C2 + dirty file) while C1 artifact stays valid.
  fs.writeFileSync(path.join(fx.main, 'dev.txt'), 'new dev commit C2\n')
  await git(fx.main, ['add', 'dev.txt'])
  await git(fx.main, ['commit', '-m', 'dev C2'])
  fs.writeFileSync(path.join(fx.main, 'wip.txt'), 'dirty wip\n')

  const v1 = await evaluateVerificationEvidence({
    input: { environment: { platform: 'macos-arm64' }, verdict: 'passed' },
    execution: r1,
    executionStore: fx.executionStore,
    intake: i1,
    space: fx.boundSpace,
    sessionId: r1.sessionId,
    sessionController: fx.controller,
    stateDir: fx.stateDir,
    artifactRoots: [fx.artifactsDir],
  })
  assert.equal(v1.candidate.reused, true)
  assert.equal(v1.candidate.candidateKey, r1.candidateResolution.candidateKey)
  assert.equal(v1.target.commit, fx.c1)
})

test('detects post-dispatch artifact mutation at return time', async t => {
  const fx = await setupFixture(t)
  const art = fx.makeArtifact('app-mut.dmg', 'original-bytes')
  const i = fx.takeIssue(303, { verificationTarget: fx.baseTarget(fx.c1, art) })
  const rec = await fx.dispatch(i)
  assert.equal(rec.candidateResolution.reuse, true)

  fs.writeFileSync(art.path, 'overwritten-bytes')
  await assert.rejects(
    () => evaluateVerificationEvidence({
      input: { environment: { platform: 'macos-arm64' }, verdict: 'passed' },
      execution: rec,
      executionStore: fx.executionStore,
      intake: i,
      space: fx.boundSpace,
      sessionId: rec.sessionId,
      sessionController: fx.controller,
      stateDir: fx.stateDir,
      artifactRoots: [fx.artifactsDir],
    }),
    err => err.code === 'CANDIDATE_MUTATED',
  )
})

test('falls back to isolated worktree pinned to candidate commit when output isolation cannot prevent conflict', async t => {
  const fx = await setupFixture(t)
  const art = fx.makeArtifact('app-shared.dmg', 'c1-bytes')
  // Advance main to C2 BEFORE fallback worktree creation to prove worktree pins to C1.
  fs.writeFileSync(path.join(fx.main, 'c2.txt'), 'dev moved ahead\n')
  await git(fx.main, ['add', 'c2.txt'])
  await git(fx.main, ['commit', '-m', 'dev C2'])
  const c2 = await git(fx.main, ['rev-parse', 'HEAD'])
  assert.notEqual(c2, fx.c1)

  const i1 = fx.takeIssue(304, {
    verificationTarget: fx.baseTarget(fx.c1, art, {
      cleanBuild: true,
      outputIsolation: { required: true, possible: true, sharedOutputKey: 'xcode-derived-data' },
    }),
  })
  const i2 = fx.takeIssue(305, {
    verificationTarget: fx.baseTarget(fx.c1, art, {
      cleanBuild: true,
      outputIsolation: { required: true, possible: true, sharedOutputKey: 'xcode-derived-data' },
    }),
  })
  const i3 = fx.takeIssue(306, {
    verificationTarget: fx.baseTarget(fx.c1, art, {
      cleanBuild: true,
      outputIsolation: { required: true, possible: false, reason: 'hardcoded dist/' },
    }),
  })

  const r1 = await fx.dispatch(i1)
  const r2 = await fx.dispatch(i2)
  const r3 = await fx.dispatch(i3)

  assert.equal(r1.worktreeMode, 'no-worktree')
  assert.equal(r2.worktreeMode, 'worktree')
  assert.equal(r2.candidateResolution.decision, 'allocate-worktree')
  assert.equal(r2.candidateResolution.reason, 'output-isolation-conflict')
  assert.deepEqual(r2.candidateResolution.isolation.conflictWith, ['github.com/acme-org/service#304'])
  assert.equal(r2.baseCommit, fx.c1)
  assert.equal(await git(r2.worktreePath, ['rev-parse', 'HEAD']), fx.c1)
  assert.equal(fs.existsSync(path.join(r2.worktreePath, 'c2.txt')), false)

  assert.equal(r3.worktreeMode, 'worktree')
  assert.equal(r3.candidateResolution.decision, 'allocate-worktree')
  assert.equal(r3.candidateResolution.reason, 'output-isolation-impossible')
  assert.equal(r3.baseCommit, fx.c1)
  assert.equal(await git(r3.worktreePath, ['rev-parse', 'HEAD']), fx.c1)

  // Main checkout keeps C2 on its branch (an automated .worktree .gitignore commit may sit on top of C2).
  assert.equal(fs.existsSync(path.join(fx.main, 'c2.txt')), true)
  await git(fx.main, ['merge-base', '--is-ancestor', c2, 'HEAD'])
})

test('fails closed for unstable mutable candidate without valid artifact or pinned commit', async t => {
  const fx = await setupFixture(t)
  const i = fx.takeIssue(307, {
    verificationTarget: {
      kind: 'candidate',
      version: '2.4.0-dev',
      source: { repoKey: 'github.com/acme-org/service', branch: 'main', mutable: true, dirty: true },
      config: { mode: 'debug' },
      cleanBuild: true,
    },
  })
  await assert.rejects(() => fx.dispatch(i), err => err.code === 'CANDIDATE_UNSTABLE')
})

test('supports directory tree SHA-256 verification and rejects symlink escape', async t => {
  const fx = await setupFixture(t)
  const distDir = path.join(fx.artifactsDir, 'web-dist')
  fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(distDir, 'index.html'), '<h1>v1</h1>')
  fs.writeFileSync(path.join(distDir, 'assets', 'app.js'), 'console.log(1)')
  const d1 = computeArtifactDigest(distDir)
  assert.equal(d1.mode, 'dir-sha256')
  fs.writeFileSync(path.join(distDir, 'assets', 'app.js'), 'console.log(2)')
  const d2 = computeArtifactDigest(distDir)
  assert.notEqual(d1.digest, d2.digest)

  const outsideFile = path.join(fx.root, 'secret.txt')
  fs.writeFileSync(outsideFile, 'outside')
  fs.symlinkSync(outsideFile, path.join(distDir, 'escape.txt'))
  assert.throws(() => computeArtifactDigest(distDir), /symlink|符号链接/i)
})

test('sharedOutputKey without required:true still checks conflicts and commitless fallback fails closed', async t => {
  const fx = await setupFixture(t)
  const art = fx.makeArtifact('app-key.dmg', 'c1-key-bytes')

  const i1 = fx.takeIssue(311, {
    verificationTarget: fx.baseTarget(fx.c1, art, {
      outputIsolation: { sharedOutputKey: 'shared-sdk-cache' },
    }),
  })
  const i2 = fx.takeIssue(312, {
    verificationTarget: fx.baseTarget(fx.c1, art, {
      outputIsolation: { sharedOutputKey: 'shared-sdk-cache' },
    }),
  })
  const r1 = await fx.dispatch(i1)
  const r2 = await fx.dispatch(i2)
  assert.equal(r1.worktreeMode, 'no-worktree')
  assert.equal(r1.candidateResolution.reuse, true)
  assert.equal(r2.worktreeMode, 'worktree')
  assert.equal(r2.candidateResolution.reason, 'output-isolation-conflict')

  // Candidate pinned only by version+digest (no commit) cannot fall back to a worktree at moving devBranch HEAD.
  const noCommitTarget = fx.baseTarget(fx.c1, art, {
    outputIsolation: { required: true, possible: false, reason: 'hardcoded output path' },
  })
  delete noCommitTarget.commit
  delete noCommitTarget.artifact.commit
  const i3 = fx.takeIssue(313, { verificationTarget: noCommitTarget })
  await assert.rejects(() => fx.dispatch(i3), err => err.code === 'CANDIDATE_UNSTABLE')
})

test('signatureRequired rejects self-declared signed/status without trusted verifier or host receipt and supports both trusted paths', async t => {
  const fx = await setupFixture(t)
  const art = fx.makeArtifact('app-sig.dmg', 'signed-bytes')
  const target = normalizeVerificationTarget(fx.baseTarget(fx.c1, art, {
    signatureRequirement: { required: true, teamId: 'ACME123' },
    artifact: {
      ...fx.baseTarget(fx.c1, art).artifact,
      signature: { signed: true, status: 'valid', signer: 'Acme Corp', teamId: 'ACME123', verified: true, signatureVerified: true },
    },
    verifiedArtifactReceipts: [{ digest: art.digest, signatureVerified: true, teamId: 'ACME123' }],
  }))
  // Model-supplied proof flags must be stripped during normalization.
  assert.equal('verified' in target.artifact.signature, false)
  assert.equal('signatureVerified' in target.artifact.signature, false)
  assert.equal('verifiedArtifactReceipts' in target, false)

  const common = {
    target,
    intake: { repoKey: 'github.com/acme-org/service', number: 20 },
    space: fx.boundSpace,
    executionStore: fx.executionStore,
    stateDir: fx.stateDir,
    repoWorkspacePath: fx.main,
    artifactRoots: [fx.artifactsDir],
  }

  // No host verifier and no host receipt -> fails closed as signature-unverified.
  const noVerifier = evaluateCandidateArtifact(common)
  assert.equal(noVerifier.reuse, false)
  assert.equal(noVerifier.reason, 'signature-unverified')
  assert.equal(noVerifier.checks.signature.status, 'unverified')
  assert.match(noVerifier.checks.signature.detail, /待核实/)
  assert.match(
    buildDispatchPrompt({ record: { issueKey: 'github.com/acme-org/service#20', dispatchId: 'd', worktreeMode: 'no-worktree', candidateResolution: noVerifier }, deliveryId: 'dlv', instruction: '' }),
    /签名待核实/,
  )

  // Verifier throws / returns Promise / returns false / mismatches teamId.
  const thrown = evaluateCandidateArtifact({ ...common, verifySignature: () => { throw new Error('codesign missing') } })
  assert.equal(thrown.reuse, false)
  assert.equal(thrown.reason, 'signature-unverified')
  assert.equal(evaluateCandidateArtifact({ ...common, verifySignature: async () => ({ valid: true }) }).reason, 'signature-unverified')
  assert.equal(evaluateCandidateArtifact({ ...common, verifySignature: () => ({ valid: false, reason: 'bad sig' }) }).reason, 'signature-invalid')
  assert.equal(evaluateCandidateArtifact({ ...common, verifySignature: () => ({ valid: true, teamId: 'EVIL999' }) }).reason, 'signature-identity-mismatch')

  // Host receipt with matching digest + repo + commit + version + teamId passes.
  const receiptOk = evaluateCandidateArtifact({
    ...common,
    verifiedArtifactReceipts: [{
      receiptId: 'rcpt-1',
      digest: art.digest,
      repoKey: 'github.com/acme-org/service',
      commit: fx.c1,
      version: '2.4.0',
      signatureVerified: true,
      signature: { status: 'valid', signer: 'Acme Corp', teamId: 'ACME123' },
    }],
  })
  assert.equal(receiptOk.reuse, true)
  assert.equal(receiptOk.checks.signature.mode, 'host-receipt')
  assert.equal(receiptOk.checks.signature.receiptId, 'rcpt-1')

  // Receipt missing required teamId or mismatched digest fails closed.
  const missingTeam = evaluateCandidateArtifact({
    ...common,
    verifiedArtifactReceipts: [{ digest: art.digest, signatureVerified: true, signature: { status: 'valid', signer: 'Acme Corp' } }],
  })
  assert.equal(missingTeam.reuse, false)
  assert.equal(missingTeam.reason, 'signature-identity-mismatch')
  const wrongDigest = evaluateCandidateArtifact({
    ...common,
    verifiedArtifactReceipts: [{ digest: 'sha256:' + 'f'.repeat(64), signatureVerified: true, teamId: 'ACME123' }],
  })
  assert.equal(wrongDigest.reuse, false)
  assert.equal(wrongDigest.reason, 'signature-unverified')
})

test('artifact.path enforces containment, blocks traversal, prefix collision, .git, and parent directory symlinks', async t => {
  const fx = await setupFixture(t)
  const outsideDir = path.join(fx.root, 'outside')
  const prefixDir = fx.artifactsDir + '-evil'
  fs.mkdirSync(outsideDir, { recursive: true })
  fs.mkdirSync(prefixDir, { recursive: true })
  const outsideFile = path.join(outsideDir, 'secret.dmg')
  const prefixFile = path.join(prefixDir, 'app.dmg')
  fs.writeFileSync(outsideFile, 'secret')
  fs.writeFileSync(prefixFile, 'prefix-collision')

  const realSub = path.join(fx.artifactsDir, 'real-sub')
  fs.mkdirSync(realSub, { recursive: true })
  const realSubFile = path.join(realSub, 'app.dmg')
  fs.writeFileSync(realSubFile, 'inside-bytes')

  const escapeLink = path.join(fx.artifactsDir, 'link-escape')
  const intraLink = path.join(fx.artifactsDir, 'link-intra')
  fs.symlinkSync(outsideDir, escapeLink)
  fs.symlinkSync(realSub, intraLink)

  const gitFile = path.join(fx.main, '.git', 'HEAD')
  const badPaths = [
    outsideFile,
    prefixFile,
    fx.artifactsDir + '/../outside/secret.dmg',
    fx.artifactsDir + '/real-sub/../real-sub/app.dmg',
    path.join(escapeLink, 'secret.dmg'),
    path.join(intraLink, 'app.dmg'),
    gitFile,
  ]
  for (const p of badPaths) {
    assert.throws(
      () => resolveAuthorizedArtifactPath(p, [fx.main, fx.artifactsDir]),
      err => err.code === 'ARTIFACT_PATH_UNAUTHORIZED',
      'expected ARTIFACT_PATH_UNAUTHORIZED for ' + p,
    )
  }
  // Empty authorizedRoots must fail closed.
  assert.throws(
    () => resolveAuthorizedArtifactPath(realSubFile, []),
    err => err.code === 'ARTIFACT_PATH_UNAUTHORIZED',
  )

  // Verifier must NOT be invoked when artifact.path fails containment.
  let verifierCalls = 0
  const art = { path: path.join(escapeLink, 'secret.dmg'), digest: sha256File(outsideFile), sizeBytes: 6 }
  const res = evaluateCandidateArtifact({
    target: normalizeVerificationTarget(fx.baseTarget(fx.c1, art)),
    intake: { repoKey: 'github.com/acme-org/service', number: 25 },
    space: fx.boundSpace,
    executionStore: fx.executionStore,
    stateDir: fx.stateDir,
    repoWorkspacePath: fx.main,
    artifactRoots: [fx.artifactsDir],
    verifySignature: () => { verifierCalls += 1; return { valid: true } },
  })
  assert.equal(res.reuse, false)
  assert.equal(res.reason, 'artifact-path-unauthorized')
  assert.equal(res.checks.integrity.ok, false)
  assert.equal(verifierCalls, 0)

  // Swapping a parent directory to a symlink after dispatch must fail return-time check.
  const mutableParent = path.join(fx.artifactsDir, 'sub-swap')
  fs.mkdirSync(mutableParent, { recursive: true })
  const swapFile = path.join(mutableParent, 'app.dmg')
  fs.writeFileSync(swapFile, 'swap-bytes')
  const swapArt = { path: swapFile, digest: sha256File(swapFile), sizeBytes: Buffer.byteLength('swap-bytes') }
  const good = evaluateCandidateArtifact({
    target: normalizeVerificationTarget(fx.baseTarget(fx.c1, swapArt)),
    intake: { repoKey: 'github.com/acme-org/service', number: 26 },
    space: fx.boundSpace,
    executionStore: fx.executionStore,
    stateDir: fx.stateDir,
    repoWorkspacePath: fx.main,
    artifactRoots: [fx.artifactsDir],
    verifySignature: () => ({ valid: true, signer: 'Acme Corp', teamId: 'ACME123' }),
  })
  assert.equal(good.reuse, true)
  fs.copyFileSync(swapFile, path.join(outsideDir, 'app.dmg'))
  fs.rmSync(mutableParent, { recursive: true, force: true })
  fs.symlinkSync(outsideDir, mutableParent)
  assert.throws(
    () => verifyCandidateArtifactUnchanged(good, { authorizedRoots: [fx.main, fx.artifactsDir] }),
    err => err.code === 'CANDIDATE_MUTATED',
  )
})
