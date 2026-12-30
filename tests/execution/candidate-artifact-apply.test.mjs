import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { openStartAuthorizationStore } from '../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { waitForReconciliation } from '../resume-management.mjs'

const ORIGINAL_PATH = process.env.PATH ?? ''
const ORIGINAL_FIXTURE_DIR = process.env.FAKE_GH_DIR
const ORIGINAL_GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL
const ORIGINAL_GIT_CONFIG_NOSYSTEM = process.env.GIT_CONFIG_NOSYSTEM
const ORIGINAL_HIVE_FAKE_NODE = process.env.HIVE_FAKE_NODE
const ORIGINAL_HIVE_FAKE_GH_SCRIPT = process.env.HIVE_FAKE_GH_SCRIPT

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Hive Test',
      GIT_AUTHOR_EMAIL: 'hive@example.invalid',
      GIT_COMMITTER_NAME: 'Hive Test',
      GIT_COMMITTER_EMAIL: 'hive@example.invalid',
    },
  }).trim()
}

function sha256File(filePath) {
  return 'sha256:' + crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function makeUserAgent(id, cwd, getText) {
  return {
    id,
    status: 'idle',
    session: {
      id,
      header: { id, cwd },
      readEvents: async () => [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: getText() }] } },
        { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
      ],
    },
    model: { current: () => ({ provider: 'mock', model: 'mock-echo' }) },
    whenIdle: async () => {},
    inject() {},
  }
}

function bootApply(t, extraConfig = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-cand-apply-')))
  const disposers = []
  t.after(() => {
    for (const dispose of disposers.reverse()) { try { dispose() } catch {} }
    process.env.PATH = ORIGINAL_PATH
    if (ORIGINAL_FIXTURE_DIR === undefined) delete process.env.FAKE_GH_DIR
    else process.env.FAKE_GH_DIR = ORIGINAL_FIXTURE_DIR
    if (ORIGINAL_GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = ORIGINAL_GIT_CONFIG_GLOBAL
    if (ORIGINAL_GIT_CONFIG_NOSYSTEM === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
    else process.env.GIT_CONFIG_NOSYSTEM = ORIGINAL_GIT_CONFIG_NOSYSTEM
    if (ORIGINAL_HIVE_FAKE_NODE === undefined) delete process.env.HIVE_FAKE_NODE
    else process.env.HIVE_FAKE_NODE = ORIGINAL_HIVE_FAKE_NODE
    if (ORIGINAL_HIVE_FAKE_GH_SCRIPT === undefined) delete process.env.HIVE_FAKE_GH_SCRIPT
    else process.env.HIVE_FAKE_GH_SCRIPT = ORIGINAL_HIVE_FAKE_GH_SCRIPT
    fs.rmSync(root, { recursive: true, force: true })
  })

  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'

  const repoDir = path.join(root, 'service')
  const originDir = path.join(root, 'service-origin.git')
  const stateDir = path.join(root, 'state')
  const artifactsDir = path.join(root, 'artifacts')
  const ghDir = path.join(root, 'gh-fixtures')
  const binDir = path.join(root, 'bin')
  for (const dir of [repoDir, stateDir, artifactsDir, ghDir, binDir]) fs.mkdirSync(dir, { recursive: true })
  git(root, ['init', '--bare', originDir])
  git(repoDir, ['init', '-b', 'main'])
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'service\n')
  git(repoDir, ['add', 'README.md'])
  git(repoDir, ['commit', '-m', 'init C1'])
  git(repoDir, ['remote', 'add', 'origin', originDir])
  git(repoDir, ['push', '-u', 'origin', 'main'])
  const c1 = git(repoDir, ['rev-parse', 'HEAD'])

  const ghScript = [
    "const fs = require('node:fs'); const path = require('node:path');",
    'const args = process.argv.slice(2);',
    "if (args[0] === 'api' && args.includes('user')) { console.log('alice'); process.exit(0) }",
    "if (args[0] === 'issue' && args[1] === 'view') {",
    '  const num = String(args[2]);',
    "  const file = path.join(process.env.FAKE_GH_DIR, num + '.json');",
    '  if (!fs.existsSync(file)) { console.error("not found"); process.exit(1) }',
    "  process.stdout.write(fs.readFileSync(file, 'utf8')); process.exit(0)",
    '}',
    "if (args[0] === 'issue' && args[1] === 'list') { console.log('[]'); process.exit(0) }",
    "if (args[0] === 'pr' && args[1] === 'list') { console.log('[]'); process.exit(0) }",
    "console.log('{}')",
  ].join('\n')
  const ghScriptPath = path.join(binDir, 'fake-gh.cjs')
  fs.writeFileSync(ghScriptPath, ghScript)
  const ghBin = path.join(binDir, 'gh')
  fs.writeFileSync(ghBin, '#!/bin/sh\nexec "$HIVE_FAKE_NODE" "$HIVE_FAKE_GH_SCRIPT" "$@"\n', { mode: 0o755 })
  process.env.PATH = binDir + path.delimiter + ORIGINAL_PATH
  process.env.FAKE_GH_DIR = ghDir
  process.env.HIVE_FAKE_NODE = process.execPath
  process.env.HIVE_FAKE_GH_SCRIPT = ghScriptPath

  const tools = new Map()
  const sessions = new Map()
  const presetCalls = []
  const promptCalls = []
  const injections = []
  let createdCount = 0
  let currentUserText = ''

  const workspaces = []
  const addWorkspace = (wp, title) => {
    const real = fs.realpathSync(wp)
    const existing = workspaces.find(w => w.path === real)
    if (existing) return existing
    const ws = {
      id: 'ws-' + (workspaces.length + 1),
      path: real,
      title: title ?? 'ws',
      sessionIds: [],
      async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id) },
    }
    workspaces.push(ws)
    return ws
  }
  const mainWs = addWorkspace(repoDir, 'service')
  mainWs.sessionIds.push('session-main')
  const workspaceRegistry = {
    list: () => [...workspaces],
    get: id => workspaces.find(w => w.id === id),
    create: async (wp, title) => addWorkspace(wp, title),
  }

  const makeLiveSession = (id, cwd = repoDir) => {
    const s = {
      id,
      cwd,
      parentSessionId: null,
      events: [],
      state: { running: false, cursor: 0, waitingForInput: false, queue: [] },
      append(type, data = {}) {
        const seq = this.events.length === 0 ? 1 : this.events.at(-1).seq + 1
        this.events.push({ seq, type, time: Date.now(), data })
        this.state.cursor = seq
      },
    }
    sessions.set(id, s)
    return s
  }
  makeLiveSession('session-main', repoDir)

  const agentObj = id => {
    const live = sessions.get(id)
    return {
      id,
      status: 'idle',
      session: {
        id,
        header: { id, cwd: live?.cwd ?? repoDir },
        readEvents: async () => id === 'session-main' && live?.events.length
          ? live.events.slice()
          : [
              { type: 'turn/start', seq: 1, data: { turn: 1 } },
              { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: currentUserText }] } },
              { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
            ],
      },
      model: { current: () => ({ provider: 'mock', model: 'mock-echo' }), select() {} },
      whenIdle: async () => {},
      inject(message) { injections.push({ sessionId: id, message }) },
    }
  }

  const sessionController = {
    async create({ workspaceId }) {
      const ws = workspaceRegistry.get(workspaceId)
      assert.ok(ws, 'workspace missing: ' + workspaceId)
      const sessionId = 'session-cand-' + (++createdCount)
      ws.sessionIds.push(sessionId)
      makeLiveSession(sessionId, ws.path)
      return { sessionId }
    },
    async rename(input) { return input },
    async prompt(request) {
      const text = request.content.map(part => part?.text ?? '').join('\n')
      promptCalls.push({ requestId: request.requestId, sessionId: request.sessionId, text })
      const live = sessions.get(request.sessionId)
      if (!live) throw new Error('missing session ' + request.sessionId)
      live.append('turn/start', { turn: live.events.filter(e => e.type === 'turn/start').length + 1 })
      live.append('user/message', { source: { kind: 'user', rpcId: request.requestId }, content: request.content })
      live.append('turn/end', { turn: live.events.filter(e => e.type === 'turn/start').length, reason: { kind: 'completed' } })
      return { accepted: true }
    },
    async events({ address }) {
      const s = sessions.get(address.sessionId)
      if (!s) { const err = new Error('Session not found'); err.name = 'ApiSessionNotFound'; throw err }
      return { records: s.events.map(event => ({ type: 'event', event })), hasMore: false }
    },
    async state({ sessionId }) {
      const s = sessions.get(sessionId)
      if (!s) { const err = new Error('Session not found'); err.name = 'ApiSessionNotFound'; throw err }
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
    async resolveAgent(sessionId) {
      return sessions.has(sessionId) ? { agent: agentObj(sessionId) } : null
    },
  }

  const noop = () => {}
  const stubs = {
    tools: { register: def => tools.set(def.name, def) },
    commands: { register: noop },
    userQuestions: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry,
    sessionController,
    sessions: { get: id => sessions.get(id) },
    agents: { get: id => sessions.has(id) ? agentObj(id) : undefined },
    subagents: { waitForTreeWork: async () => true },
    permissionPresets: { set(live, preset) { presetCalls.push({ sessionId: live.id, preset }) } },
    llm: { listProviders: () => [{ id: 'mock' }], listModels: async () => [{ provider: 'mock', id: 'mock-echo', name: 'Mock Echo' }] },
    jobs: { list: () => [] },
  }
  const ctx = {
    get: name => stubs[name],
    on: noop,
    emit: noop,
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
    reflect: { provide: noop },
    inject: (_deps, callback) => callback(ctx),
    ...stubs,
  }
  fs.writeFileSync(path.join(stateDir, 'capacity.json'), JSON.stringify({ version: 1, defaultCapacity: extraConfig.defaultCapacity ?? 4, paused: false }))
  const startAuthorizationStore = openStartAuthorizationStore({ filePath: path.join(stateDir, 'start-authorization.json') })
  startAuthorizationStore.setMode({ scope: 'repo', id: 'github.com/acme-org/service' }, 'full', { action: 'start' })
  const { hiveRemote, capacityService } = apply(ctx, {
    stateDir,
    startAuthorizationStore,
    maxConcurrentExecutions: 4,
    ...extraConfig,
  })
  const host = getHostEntry('dsh-ghost-hive')
  const space = host.store.createSpace({ name: 'Apply Candidate' })
  host.store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: mainWs.id, title: mainWs.title, path: repoDir },
    repoFacts: {
      gitRoot: repoDir,
      repoName: 'service',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      devBranch: { name: 'main', source: 'local', ref: 'refs/heads/main', remote: null },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  const manager = agentObj('session-main')
  const setIssue = (number, body, title = 'Verify candidate release') => {
    fs.writeFileSync(path.join(ghDir, number + '.json'), JSON.stringify({
      number, title, body, state: 'OPEN', labels: [],
      url: 'https://github.com/acme-org/service/issues/' + number,
      author: { login: 'alice' },
      updatedAt: '2026-12-29T00:00:00Z',
      closedAt: null,
      subIssues: { nodes: [], totalCount: 0 },
      parent: null,
      blockedBy: { nodes: [], totalCount: 0 },
    }))
  }
  return {
    root, repoDir, stateDir, artifactsDir, c1, tools, host, hiveRemote, capacityService,
    manager, agentObj, presetCalls, promptCalls, injections,
    setUserText(text, { finishTurn = false } = {}) {
      currentUserText = text
      const main = sessions.get('session-main')
      const turn = main.events.filter(e => e.type === 'turn/start').length + 1
      main.append('turn/start', { turn })
      main.append('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
      if (finishTurn) main.append('turn/end', { turn, reason: { kind: 'completed' } })
    },
    finishMainTurn() {
      const main = sessions.get('session-main')
      const turn = main.events.filter(e => e.type === 'turn/start').length
      main.append('turn/end', { turn, reason: { kind: 'completed' } })
    },
    setIssue,
    tool(name) { const def = tools.get(name); assert.ok(def, 'missing tool ' + name); return def },
    execOf(agent) { return { agent, signal: new AbortController().signal } },
  }
}

test('real apply() end-to-end: reuses artifact across platforms, isolates outputs, falls back on conflict, and rejects post-dispatch tampering', async t => {
  const fx = bootApply(t, {
    artifactRoots: [],
    verifyCandidateSignature: ({ requirement, signature }) => ({
      valid: true,
      signer: signature?.signer ?? requirement?.signer ?? 'Acme Corp',
    }),
  })
  await waitForReconciliation(fx.tool('hive_lifecycle'))

  const schemaProps = def => def?.inputSchema?.properties ?? def?.parameters?.properties ?? def?.parameters ?? {}
  assert.equal('workspacePath' in schemaProps(fx.tool('hive_takeover_issue')), false)
  assert.equal('developerSessionIds' in (schemaProps(fx.tool('hive_return_task_result')).verification?.properties ?? {}), false)
  for (const forbidden of ['artifactRoots', 'verifySignature', 'verifyCandidateSignature', 'verifiedArtifactReceipts', 'candidateOutputRoot']) {
    assert.equal(forbidden in schemaProps(fx.tool('hive_takeover_issue')), false)
    assert.equal(forbidden in schemaProps(fx.tool('hive_return_task_result')), false)
  }

  // Artifact placed inside the bound repo workspace (dist/) is authorized without extra artifactRoots.
  const artifactDir = path.join(fx.repoDir, 'dist')
  fs.mkdirSync(artifactDir, { recursive: true })
  const artifactPath = path.join(artifactDir, 'service-2.4.0.tar.gz')
  fs.writeFileSync(artifactPath, 'verified-release-2.4.0')
  const digest = sha256File(artifactPath)
  const makeTarget = (overrides = {}) => ({
    kind: 'candidate',
    version: '2.4.0',
    commit: fx.c1,
    digest,
    source: { repoKey: 'github.com/acme-org/service', origin: 'ci', ref: 'refs/tags/v2.4.0' },
    config: { mode: 'release', target: 'universal' },
    signatureRequired: true,
    cleanBuild: false,
    artifact: {
      path: artifactPath,
      version: '2.4.0',
      commit: fx.c1,
      digest,
      sizeBytes: Buffer.byteLength('verified-release-2.4.0'),
      source: { repoKey: 'github.com/acme-org/service', origin: 'ci', ref: 'refs/tags/v2.4.0' },
      config: { target: 'universal', mode: 'release' },
      signature: { signed: true, status: 'valid', signer: 'Acme Corp' },
    },
    ...overrides,
  })

  // Issue 301: macOS reuses artifact with isolated output dir.
  fx.setIssue(301, '仅需验证报告，无需代码变更，不要求合入。', 'Verify candidate macOS')
  fx.setUserText('接管 acme-org/service#301 并开工')
  await fx.tool('hive_takeover_issue').execute({
    reference: 'acme-org/service#301',
    worktreeMode: 'no-worktree',
    workKind: 'verification',
    verificationTarget: makeTarget({ outputIsolation: { required: true, possible: true, sharedOutputKey: 'shared-xcode' } }),
  }, fx.execOf(fx.manager))
  fx.finishMainTurn()

  // Issue 302: Web hits config mismatch -> no reuse, isolated output dir.
  fx.setIssue(302, '仅需验证报告，无需代码变更，不要求合入。', 'Verify candidate Web')
  fx.setUserText('接管 acme-org/service#302 并开工')
  await fx.tool('hive_takeover_issue').execute({
    reference: 'acme-org/service#302',
    worktreeMode: 'no-worktree',
    workKind: 'verification',
    verificationTarget: makeTarget({
      config: { mode: 'release', target: 'web' },
      outputIsolation: { required: true, possible: true, profile: 'web' },
    }),
  }, fx.execOf(fx.manager))
  fx.finishMainTurn()

  // Advance main to C2 before dispatching so we prove #301 keeps C1 artifact and later #303 worktree pins to C1!
  fs.writeFileSync(path.join(fx.repoDir, 'c2.txt'), 'main moved ahead\n')
  git(fx.repoDir, ['add', 'c2.txt'])
  git(fx.repoDir, ['commit', '-m', 'main C2'])

  await fx.hiveRemote.changeScheduling('resume', await fx.hiveRemote.schedulingStatus(), true)
  const waitIdle = async () => {
    for (let i = 0; i < 80 && (fx.capacityService.settings().inFlight?.length ?? 0) > 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  const tick1 = await fx.capacityService.tick()
  await Promise.allSettled(tick1.pending ?? [])
  await waitIdle()

  // Issue 303: Second active user of sharedOutputKey conflicts with #301 -> allocates isolated worktree pinned to C1.
  fx.setIssue(303, '仅需验证报告，无需代码变更，不要求合入。', 'Verify candidate iOS')
  fx.setUserText('接管 acme-org/service#303 并开工')
  await fx.tool('hive_takeover_issue').execute({
    reference: 'acme-org/service#303',
    worktreeMode: 'no-worktree',
    workKind: 'verification',
    verificationTarget: makeTarget({
      cleanBuild: true,
      outputIsolation: { required: true, possible: true, sharedOutputKey: 'shared-xcode' },
    }),
  }, fx.execOf(fx.manager))
  fx.finishMainTurn()
  const tick = await fx.capacityService.tick()
  await Promise.allSettled(tick.pending ?? [])
  await waitIdle()

  const e301 = fx.host.executionStore.getByIssue('github.com/acme-org/service', 301)
  const e302 = fx.host.executionStore.getByIssue('github.com/acme-org/service', 302)
  const e303 = fx.host.executionStore.getByIssue('github.com/acme-org/service', 303)

  assert.equal(e301?.worktreeMode, 'no-worktree')
  assert.equal(e301?.candidateResolution?.reuse, true)
  assert.equal(e301?.candidateResolution?.decision, 'reuse-artifact')

  assert.equal(e302?.worktreeMode, 'no-worktree')
  assert.equal(e302?.candidateResolution?.reuse, false)
  assert.equal(e302?.candidateResolution?.reason, 'config-mismatch')
  assert.notEqual(e302?.candidateResolution?.isolation?.outputDir, e301?.candidateResolution?.isolation?.outputDir)

  assert.equal(e303?.worktreeMode, 'worktree', JSON.stringify({ tick, settings: fx.capacityService.settings(), e301: { status: e301?.status, mode: e301?.worktreeMode, err: e301?.lastError, cand: e301?.candidateResolution?.reason }, e302: { status: e302?.status, mode: e302?.worktreeMode, err: e302?.lastError, cand: e302?.candidateResolution?.reason }, e303 }))
  assert.equal(e303?.candidateResolution?.decision, 'allocate-worktree')
  assert.equal(e303?.candidateResolution?.reason, 'output-isolation-conflict')
  assert.equal(e303?.baseCommit, fx.c1)
  assert.equal(git(e303.worktreePath, ['rev-parse', 'HEAD']), fx.c1)

  // #262 independence guard must remain intact: candidate without trusted developer record cannot claim independent.
  await assert.rejects(
    () => fx.tool('hive_return_task_result').execute({
      reference: 'acme-org/service#301',
      summary: 'macOS reused C1 artifact claiming independent without lineage',
      evidence: [artifactPath],
      verification: {
        environment: { platform: 'macos-arm64' },
        kind: 'independent',
        verdict: 'passed',
      },
    }, fx.execOf(fx.agentObj(e301.sessionId))),
    err => err.code === 'LINEAGE_UNVERIFIED',
  )

  // Return result for #301 while artifact is unchanged -> succeeds with reused metadata.
  const ret301 = await fx.tool('hive_return_task_result').execute({
    reference: 'acme-org/service#301',
    summary: 'macOS reused C1 artifact and passed smoke check',
    evidence: [artifactPath],
    verification: {
      environment: { platform: 'macos-arm64' },
      verdict: 'passed',
    },
  }, fx.execOf(fx.agentObj(e301.sessionId)))
  assert.equal(ret301.accepted, true)
  assert.equal(ret301.delivery.verification.verificationKind, 'unverified')
  assert.equal(ret301.delivery.verification.conclusionLimited, true)
  assert.equal(ret301.delivery.verification.candidate.reused, true)
  assert.equal(ret301.delivery.verification.candidate.decision, 'reuse-artifact')

  // Tamper artifact after dispatch -> #301 duplicate/different retry or fresh check rejects mutation.
  fs.writeFileSync(artifactPath, 'tampered-after-dispatch')
  await assert.rejects(
    () => fx.tool('hive_return_task_result').execute({
      reference: 'acme-org/service#301',
      summary: 'tampered retry',
      evidence: [artifactPath],
      receiptId: 'receipt-after-tamper',
      verification: {
        environment: { platform: 'macos-arm64' },
        verdict: 'passed',
      },
    }, fx.execOf(fx.agentObj(e301.sessionId))),
    err => err.code === 'CANDIDATE_MUTATED',
  )
})

test('real apply() enforces trusted signature verification and rejects unauthorized/traversal/symlink-parent artifact paths', async t => {
  const receiptHolder = { list: [] }
  const fx = bootApply(t, {
    defaultCapacity: 6,
    verifiedArtifactReceipts: ctx => receiptHolder.list.find(r => r.digest === ctx.digest) ?? null,
  })
  await waitForReconciliation(fx.tool('hive_lifecycle'))

  // Place outside/untrusted artifact and a symlink-parent inside bound repo workspace.
  const outsideDir = path.join(fx.root, 'untrusted-outside')
  fs.mkdirSync(outsideDir, { recursive: true })
  const outsideArtifact = path.join(outsideDir, 'outside.tar.gz')
  fs.writeFileSync(outsideArtifact, 'outside-bytes')
  const outsideDigest = sha256File(outsideArtifact)

  const distDir = path.join(fx.repoDir, 'dist')
  fs.mkdirSync(distDir, { recursive: true })
  const linkParent = path.join(distDir, 'link-parent')
  fs.symlinkSync(outsideDir, linkParent)
  const symlinkArtifact = path.join(linkParent, 'outside.tar.gz')

  const validArtifact = path.join(distDir, 'signed.tar.gz')
  fs.writeFileSync(validArtifact, 'signed-inside-repo')
  const validDigest = sha256File(validArtifact)

  const makeTarget = (artifactPath, digest, bytes, overrides = {}) => ({
    kind: 'candidate',
    version: '2.4.0',
    commit: fx.c1,
    digest,
    source: { repoKey: 'github.com/acme-org/service', origin: 'ci', ref: 'refs/tags/v2.4.0' },
    config: { mode: 'release', target: 'universal' },
    signatureRequired: true,
    signatureRequirement: { required: true, teamId: 'ACME123' },
    cleanBuild: false,
    artifact: {
      path: artifactPath,
      version: '2.4.0',
      commit: fx.c1,
      digest,
      sizeBytes: Buffer.byteLength(bytes),
      source: { repoKey: 'github.com/acme-org/service', origin: 'ci', ref: 'refs/tags/v2.4.0' },
      config: { mode: 'release', target: 'universal' },
      signature: { signed: true, status: 'valid', signer: 'Acme Corp', teamId: 'ACME123', verified: true },
    },
    ...overrides,
  })

  // #401: self-declared signed/status with NO host verifier and NO matching receipt -> rejected (signature-unverified).
  fx.setIssue(401, '仅需验证报告，无需代码变更，不要求合入。', 'Unverified signature candidate')
  fx.setUserText('接管 acme-org/service#401 并开工')
  await fx.tool('hive_takeover_issue').execute({
    reference: 'acme-org/service#401',
    worktreeMode: 'no-worktree',
    workKind: 'verification',
    verificationTarget: makeTarget(validArtifact, validDigest, 'signed-inside-repo'),
  }, fx.execOf(fx.manager))
  fx.finishMainTurn()

  // #402: artifact.path outside authorized roots -> rejected (artifact-path-unauthorized).
  fx.setIssue(402, '仅需验证报告，无需代码变更，不要求合入。', 'Outside artifact path')
  fx.setUserText('接管 acme-org/service#402 并开工')
  await fx.tool('hive_takeover_issue').execute({
    reference: 'acme-org/service#402',
    worktreeMode: 'no-worktree',
    workKind: 'verification',
    verificationTarget: makeTarget(outsideArtifact, outsideDigest, 'outside-bytes'),
  }, fx.execOf(fx.manager))
  fx.finishMainTurn()

  // #403: parent directory symlink inside repo pointing outside -> rejected (artifact-path-unauthorized).
  fx.setIssue(403, '仅需验证报告，无需代码变更，不要求合入。', 'Symlink parent artifact path')
  fx.setUserText('接管 acme-org/service#403 并开工')
  await fx.tool('hive_takeover_issue').execute({
    reference: 'acme-org/service#403',
    worktreeMode: 'no-worktree',
    workKind: 'verification',
    verificationTarget: makeTarget(symlinkArtifact, outsideDigest, 'outside-bytes'),
  }, fx.execOf(fx.manager))
  fx.finishMainTurn()

  // #404: traversal path with .. -> rejected (artifact-path-unauthorized).
  fx.setIssue(404, '仅需验证报告，无需代码变更，不要求合入。', 'Traversal artifact path')
  fx.setUserText('接管 acme-org/service#404 并开工')
  await fx.tool('hive_takeover_issue').execute({
    reference: 'acme-org/service#404',
    worktreeMode: 'no-worktree',
    workKind: 'verification',
    verificationTarget: makeTarget(distDir + '/../../untrusted-outside/outside.tar.gz', outsideDigest, 'outside-bytes'),
  }, fx.execOf(fx.manager))
  fx.finishMainTurn()

  await fx.hiveRemote.changeScheduling('resume', await fx.hiveRemote.schedulingStatus(), true)
  const waitIdle = async () => {
    for (let i = 0; i < 80 && (fx.capacityService.settings().inFlight?.length ?? 0) > 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  const t1 = await fx.capacityService.tick()
  await Promise.allSettled(t1.pending ?? [])
  await waitIdle()

  const e401 = fx.host.executionStore.getByIssue('github.com/acme-org/service', 401)
  const e402 = fx.host.executionStore.getByIssue('github.com/acme-org/service', 402)
  const e403 = fx.host.executionStore.getByIssue('github.com/acme-org/service', 403)
  const e404 = fx.host.executionStore.getByIssue('github.com/acme-org/service', 404)

  assert.equal(e401?.candidateResolution?.reuse, false)
  assert.equal(e401?.candidateResolution?.reason, 'signature-unverified')
  assert.equal(e401?.candidateResolution?.checks?.signature?.status, 'unverified')
  assert.match(
    fx.promptCalls.find(c => c.sessionId === e401.sessionId)?.text ?? '',
    /签名待核实/,
  )

  for (const rec of [e402, e403, e404]) {
    assert.equal(rec?.candidateResolution?.reuse, false)
    assert.equal(rec?.candidateResolution?.reason, 'artifact-path-unauthorized')
    assert.equal(rec?.candidateResolution?.checks?.integrity?.ok, false)
  }

  // Now add a trusted host receipt for #405 pointing at the authorized artifact in repo workspace -> reuse succeeds!
  receiptHolder.list.push({
    receiptId: 'host-rcpt-405',
    digest: validDigest,
    repoKey: 'github.com/acme-org/service',
    commit: fx.c1,
    version: '2.4.0',
    signatureVerified: true,
    signature: { status: 'valid', signer: 'Acme Corp', teamId: 'ACME123' },
  })
  fx.setIssue(405, '仅需验证报告，无需代码变更，不要求合入。', 'Receipt-verified candidate')
  fx.setUserText('接管 acme-org/service#405 并开工')
  await fx.tool('hive_takeover_issue').execute({
    reference: 'acme-org/service#405',
    worktreeMode: 'no-worktree',
    workKind: 'verification',
    verificationTarget: makeTarget(validArtifact, validDigest, 'signed-inside-repo'),
  }, fx.execOf(fx.manager))
  fx.finishMainTurn()
  const t2 = await fx.capacityService.tick()
  await Promise.allSettled(t2.pending ?? [])
  await waitIdle()
  const e405 = fx.host.executionStore.getByIssue('github.com/acme-org/service', 405)
  assert.equal(e405?.candidateResolution?.reuse, true)
  assert.equal(e405?.candidateResolution?.checks?.signature?.mode, 'host-receipt')
  assert.equal(e405?.candidateResolution?.checks?.signature?.receiptId, 'host-rcpt-405')
})

test('real apply() skips host signature verifier for unauthorized, symlink-parent, and traversal artifact paths', async t => {
  const verifierCalls = []
  const fx = bootApply(t, {
    defaultCapacity: 4,
    verifyCandidateSignature: info => { verifierCalls.push(info); return { valid: true, teamId: 'ACME123' } },
  })
  await waitForReconciliation(fx.tool('hive_lifecycle'))
  const outDir = path.join(fx.root, 'outside-2')
  fs.mkdirSync(outDir, { recursive: true })
  const outFile = path.join(outDir, 'x.tar.gz')
  fs.writeFileSync(outFile, 'outside-2')
  const outDigest = sha256File(outFile)
  const distDir = path.join(fx.repoDir, 'dist')
  fs.mkdirSync(distDir, { recursive: true })
  const linkParent = path.join(distDir, 'lnk')
  fs.symlinkSync(outDir, linkParent)

  const makeTarget = artPath => ({
    kind: 'candidate',
    version: '2.4.0',
    commit: fx.c1,
    digest: outDigest,
    source: { repoKey: 'github.com/acme-org/service', origin: 'ci', ref: 'refs/tags/v2.4.0' },
    config: { mode: 'release', target: 'universal' },
    signatureRequired: true,
    signatureRequirement: { required: true, teamId: 'ACME123' },
    artifact: {
      path: artPath,
      version: '2.4.0',
      commit: fx.c1,
      digest: outDigest,
      sizeBytes: Buffer.byteLength('outside-2'),
      source: { repoKey: 'github.com/acme-org/service', origin: 'ci', ref: 'refs/tags/v2.4.0' },
      config: { mode: 'release', target: 'universal' },
      signature: { signed: true, status: 'valid', signer: 'Acme Corp', teamId: 'ACME123' },
    },
  })

  for (const [num, artPath] of [
    [421, outFile],
    [422, path.join(linkParent, 'x.tar.gz')],
    [423, distDir + '/../../outside-2/x.tar.gz'],
  ]) {
    fx.setIssue(num, '仅需验证报告，无需代码变更，不要求合入。', 'Verify blocked path ' + num)
    fx.setUserText('接管 acme-org/service#' + num + ' 并开工')
    await fx.tool('hive_takeover_issue').execute({
      reference: 'acme-org/service#' + num,
      worktreeMode: 'no-worktree',
      workKind: 'verification',
      verificationTarget: makeTarget(artPath),
    }, fx.execOf(fx.manager))
    fx.finishMainTurn()
  }
  await fx.hiveRemote.changeScheduling('resume', await fx.hiveRemote.schedulingStatus(), true)
  const tick = await fx.capacityService.tick()
  await Promise.allSettled(tick.pending ?? [])
  for (let i = 0; i < 80 && (fx.capacityService.settings().inFlight?.length ?? 0) > 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  for (const num of [421, 422, 423]) {
    const rec = fx.host.executionStore.getByIssue('github.com/acme-org/service', num)
    assert.equal(rec?.candidateResolution?.reuse, false)
    assert.equal(rec?.candidateResolution?.reason, 'artifact-path-unauthorized')
    assert.equal(rec?.candidateResolution?.checks?.integrity?.ok, false)
  }
  assert.equal(verifierCalls.length, 0)
})

test('real apply() allows artifact in host-configured artifactRoots and rejects parent symlink swap at return', async t => {
  const extraArtifacts = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-cand-roots-')))
  t.after(() => fs.rmSync(extraArtifacts, { recursive: true, force: true }))
  const sub = path.join(extraArtifacts, 'release-2.4')
  fs.mkdirSync(sub, { recursive: true })
  const artPath = path.join(sub, 'pkg.tar.gz')
  fs.writeFileSync(artPath, 'authorized-root-bytes')
  const artDigest = sha256File(artPath)

  const fx = bootApply(t, {
    artifactRoots: [extraArtifacts],
    verifyCandidateSignature: ({ resolvedPath, digest }) => {
      assert.equal(resolvedPath, fs.realpathSync(artPath))
      assert.equal(digest, artDigest)
      return { valid: true, signer: 'Acme Corp', teamId: 'ACME123' }
    },
  })
  await waitForReconciliation(fx.tool('hive_lifecycle'))

  fx.setIssue(410, '仅需验证报告，无需代码变更，不要求合入。', 'Authorized artifact root test')
  fx.setUserText('接管 acme-org/service#410 并开工')
  await fx.tool('hive_takeover_issue').execute({
    reference: 'acme-org/service#410',
    worktreeMode: 'no-worktree',
    workKind: 'verification',
    verificationTarget: {
      kind: 'candidate',
      version: '2.4.0',
      commit: fx.c1,
      digest: artDigest,
      source: { repoKey: 'github.com/acme-org/service', origin: 'ci', ref: 'refs/tags/v2.4.0' },
      config: { mode: 'release', target: 'macos' },
      signatureRequired: true,
      signatureRequirement: { required: true, teamId: 'ACME123' },
      artifact: {
        path: artPath,
        version: '2.4.0',
        commit: fx.c1,
        digest: artDigest,
        sizeBytes: Buffer.byteLength('authorized-root-bytes'),
        source: { repoKey: 'github.com/acme-org/service', origin: 'ci', ref: 'refs/tags/v2.4.0' },
        config: { mode: 'release', target: 'macos' },
        signature: { signed: true, status: 'valid', signer: 'Acme Corp', teamId: 'ACME123' },
      },
    },
  }, fx.execOf(fx.manager))
  fx.finishMainTurn()
  await fx.hiveRemote.changeScheduling('resume', await fx.hiveRemote.schedulingStatus(), true)
  const tick = await fx.capacityService.tick()
  await Promise.allSettled(tick.pending ?? [])
  for (let i = 0; i < 80 && (fx.capacityService.settings().inFlight?.length ?? 0) > 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  const e410 = fx.host.executionStore.getByIssue('github.com/acme-org/service', 410)
  assert.equal(e410?.candidateResolution?.reuse, true)
  assert.equal(e410?.candidateResolution?.checks?.signature?.mode, 'host-verifier')

  // Swap parent dir with a symlink pointing to an identical copy outside the authorized root.
  const outsideCopyDir = path.join(fx.root, 'outside-copy')
  fs.mkdirSync(outsideCopyDir, { recursive: true })
  fs.copyFileSync(artPath, path.join(outsideCopyDir, 'pkg.tar.gz'))
  fs.rmSync(sub, { recursive: true, force: true })
  fs.symlinkSync(outsideCopyDir, sub)

  await assert.rejects(
    () => fx.tool('hive_return_task_result').execute({
      reference: 'acme-org/service#410',
      summary: 'should reject symlink-swapped parent',
      evidence: [artPath],
      verification: { environment: { platform: 'macos' }, verdict: 'passed' },
    }, fx.execOf(fx.agentObj(e410.sessionId))),
    err => err.code === 'CANDIDATE_MUTATED',
  )
})
