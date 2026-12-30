import test from 'node:test'
import assert from 'node:assert/strict'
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

function bootApply(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-no-wt-apply-')))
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
  const ghDir = path.join(root, 'gh-fixtures')
  const binDir = path.join(root, 'bin')
  for (const dir of [repoDir, stateDir, ghDir, binDir]) fs.mkdirSync(dir, { recursive: true })
  git(root, ['init', '--bare', originDir])
  git(repoDir, ['init', '-b', 'main'])
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'service\n')
  git(repoDir, ['add', 'README.md'])
  git(repoDir, ['commit', '-m', 'init'])
  git(repoDir, ['remote', 'add', 'origin', originDir])
  git(repoDir, ['push', '-u', 'origin', 'main'])

  const ghScript = [
    "const fs = require('node:fs'); const path = require('node:path');",
    'const args = process.argv.slice(2);',
    "if (args[0] === 'api' && args.includes('user')) { console.log('alice'); process.exit(0) }",
    "if (args[0] === 'issue' && args[1] === 'view') {",
    '  const file = path.join(process.env.FAKE_GH_DIR, String(args[2]) + ".json");',
    '  if (!fs.existsSync(file)) { process.stderr.write("missing fake issue " + file + "\\n"); process.exit(1); }',
    '  process.stdout.write(fs.readFileSync(file, "utf8"));',
    '  process.exit(0);',
    '}',
    'process.stderr.write("unsupported fake gh command: " + args.join(" ") + "\\n"); process.exit(1);',
  ].join('\n')
  const fakeScriptPath = path.join(root, 'fake-gh.cjs')
  fs.writeFileSync(fakeScriptPath, ghScript)
  const ghPath = path.join(binDir, 'gh')
  fs.writeFileSync(ghPath, '#!/bin/sh\nexec "$HIVE_FAKE_NODE" "$HIVE_FAKE_GH_SCRIPT" "$@"\n', { mode: 0o755 })
  process.env.HIVE_FAKE_NODE = process.execPath
  process.env.HIVE_FAKE_GH_SCRIPT = fakeScriptPath
  process.env.PATH = binDir + path.delimiter + ORIGINAL_PATH
  process.env.FAKE_GH_DIR = ghDir

  let currentUserText = ''
  const tools = new Map()
  const sessions = new Map()
  const injections = []
  const presetCalls = []
  const promptCalls = []
  const presetBeforePrompt = []
  let createdCount = 0

  const workspace = {
    id: 'ws-service',
    path: repoDir,
    title: 'service',
    sessionIds: ['session-main'],
    async attachSession(sessionId) {
      if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId)
    },
  }
  const workspaceRegistry = {
    get(id) { return id === workspace.id ? workspace : undefined },
    list() { return [workspace] },
    async create(dir) {
      if (dir !== repoDir) throw new Error('unexpected workspace create: ' + dir)
      return workspace
    },
  }

  function makeLiveSession(id) {
    const events = []
    const session = {
      id,
      cwd: repoDir,
      parentSessionId: null,
      events,
      state: { running: false, active: true, pendingInput: [], queue: [], cursor: 0 },
      append(type, data) {
        const seq = events.length + 1
        const ev = { seq, type, time: Date.now(), data }
        events.push(ev)
        session.state.cursor = seq
        return ev
      },
    }
    sessions.set(id, session)
    return session
  }
  makeLiveSession('session-main')

  function agentObj(id) {
    return {
      id,
      status: 'idle',
      session: {
        id,
        header: { id, cwd: repoDir },
        readEvents: async () => {
          const live = sessions.get(id)
          if (id === 'session-main' && live?.events.length) {
            return live.events.slice()
          }
          return [
            { type: 'turn/start', seq: 1, data: { turn: 1 } },
            { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: currentUserText }] } },
            { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
          ]
        },
      },
      model: { current: () => ({ provider: 'mock', model: 'mock-echo' }), select() {} },
      whenIdle: async () => {},
      inject(message) { injections.push({ sessionId: id, message }) },
    }
  }

  let promptBehavior = null
  const sessionController = {
    async create({ workspaceId }) {
      assert.equal(workspaceId, workspace.id)
      const sessionId = 'session-nw-' + (++createdCount)
      workspace.sessionIds.push(sessionId)
      makeLiveSession(sessionId)
      return { sessionId }
    },
    async rename(input) { return input },
    async prompt(request) {
      const text = request.content.map(part => part?.text ?? '').join('\n')
      promptCalls.push({ requestId: request.requestId, sessionId: request.sessionId, text })
      const applied = presetCalls.filter(call => call.sessionId === request.sessionId).at(-1)?.preset ?? null
      presetBeforePrompt.push({ requestId: request.requestId, sessionId: request.sessionId, preset: applied })
      const live = sessions.get(request.sessionId)
      if (!live) throw new Error('missing session ' + request.sessionId)
      if (promptBehavior === 'reject') {
        promptBehavior = null
        return { accepted: false, reason: 'simulated-reject' }
      }
      live.append('turn/start', { turn: live.events.filter(e => e.type === 'turn/start').length + 1 })
      live.append('user/message', { source: { kind: 'user', rpcId: request.requestId }, content: request.content })
      live.append('turn/end', { turn: live.events.filter(e => e.type === 'turn/start').length, reason: { kind: 'completed' } })
      return { accepted: true }
    },
    async events({ address }) {
      const s = sessions.get(address.sessionId)
      if (!s) {
        const err = new Error('Session not found')
        err.name = 'ApiSessionNotFound'
        throw err
      }
      return { records: s.events.map(event => ({ type: 'event', event })), hasMore: false }
    },
    async state({ sessionId }) {
      const s = sessions.get(sessionId)
      if (!s) {
        const err = new Error('Session not found')
        err.name = 'ApiSessionNotFound'
        throw err
      }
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
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    workspaceRegistry,
    sessionController,
    sessions: stubs.sessions,
    agents: stubs.agents,
    subagents: stubs.subagents,
    permissionPresets: stubs.permissionPresets,
    logger: stubs.logger,
    llm: stubs.llm,
    jobs: stubs.jobs,
  }
  const startAuthorizationStore = openStartAuthorizationStore({ filePath: path.join(stateDir, 'start-authorization.json') })
  startAuthorizationStore.setMode({ scope: 'repo', id: 'github.com/acme-org/service' }, 'full', { action: 'start' })
  const { hiveRemote, capacityService } = apply(ctx, { stateDir, startAuthorizationStore })
  const host = getHostEntry('dsh-ghost-hive')
  const space = host.store.createSpace({ name: 'Apply No-WT' })
  host.store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: workspace.id, title: workspace.title, path: repoDir },
    repoFacts: {
      gitRoot: repoDir,
      repoName: 'service',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      devBranch: { name: 'main', source: 'remote', ref: 'refs/remotes/origin/main', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  const manager = makeUserAgent('session-main', repoDir, () => currentUserText)
  const setIssue = (number, body, title = 'Verify packaged release') => {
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
    root, repoDir, stateDir, tools, sessions, host, hiveRemote, capacityService,
    manager, agentObj, injections, presetCalls, promptCalls, presetBeforePrompt,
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
    setPromptBehavior(mode) { promptBehavior = mode },
    setIssue,
    tool(name) {
      const def = tools.get(name)
      assert.ok(def, 'missing tool ' + name)
      return def
    },
    execOf(agent) { return { agent, signal: new AbortController().signal } },
  }
}

test('real apply() end-to-end: hive_takeover_issue -> capacityService.backfill -> read-only no-worktree dispatch -> recovery reopen -> hive_return_task_result', async t => {
  const fx = bootApply(t)
  await waitForReconciliation(fx.tool('hive_lifecycle'))
  await fx.hiveRemote.changeScheduling('resume', await fx.hiveRemote.schedulingStatus(), true)

  const beforeBranches = git(fx.repoDir, ['branch', '--list'])
  const beforeWorktrees = git(fx.repoDir, ['worktree', 'list', '--porcelain'])

  const schemaProps = def => def?.inputSchema?.properties ?? def?.parameters?.properties ?? def?.parameters ?? {}
  // Public tool schema must never accept arbitrary workspacePath or model-declared developerSessionIds.
  assert.equal('workspacePath' in schemaProps(fx.tool('hive_takeover_issue')), false)
  assert.equal('developerSessionIds' in (schemaProps(fx.tool('hive_return_task_result')).verification?.properties ?? {}), false)

  fx.setIssue(262, '仅需调研报告，无需代码变更，不要求合入。', 'Verify packaged app 2.4.0')
  fx.setUserText('接管 acme-org/service#262 并开工')

  const taken = await fx.tool('hive_takeover_issue').execute({
    reference: 'acme-org/service#262',
    worktreeMode: 'no-worktree',
    workKind: 'verification',
    verificationTarget: {
      kind: 'package',
      version: '2.4.0',
      digest: 'sha256:' + 'd'.repeat(64),
      label: 'macOS DMG 2.4.0',
      environment: { os: 'macOS 15.2' },
    },
  }, fx.execOf(fx.manager))

  assert.equal(taken.record.worktreeMode, 'no-worktree')
  assert.equal(taken.record.workKind, 'verification')
  assert.equal(taken.record.verificationTarget.version, '2.4.0')

  fx.finishMainTurn()
  // First dispatch flows through the REAL production capacityService without overrides.
  const tickResult = await fx.capacityService.tick()
  await Promise.allSettled(tickResult.pending ?? [])
  const execution = fx.host.executionStore.getByIssue('github.com/acme-org/service', 262)
  assert.ok(execution, 'capacityService must dispatch the taken-over no-worktree issue: ' + JSON.stringify({ tickResult, preview: fx.capacityService.backfill.preview(), sched: await fx.hiveRemote.schedulingStatus() }))
  assert.equal(execution.worktreeMode, 'no-worktree')
  assert.equal(execution.workKind, 'verification')
  assert.equal(execution.worktreePath, null)
  assert.equal(execution.branch, null)
  assert.equal(execution.permissionPreset, 'read-only')
  assert.ok(fx.presetBeforePrompt[0], 'expected prompt call, got ' + JSON.stringify({ promptCalls: fx.promptCalls, presetCalls: fx.presetCalls, status: execution.status, lastError: execution.lastError, deliveries: execution.deliveries }))
  assert.equal(fx.presetBeforePrompt[0].preset, 'read-only')
  assert.match(fx.promptCalls[0].text, /mode=no-worktree/)
  assert.match(fx.promptCalls[0].text, /2\.4\.0/)
  assert.equal(git(fx.repoDir, ['branch', '--list']), beforeBranches)
  assert.equal(git(fx.repoDir, ['worktree', 'list', '--porcelain']), beforeWorktrees)

  // Real hive_return_task_result records verified independent external artifact result.
  const executorAgent = fx.agentObj(execution.sessionId)
  const returned = await fx.tool('hive_return_task_result').execute({
    reference: 'acme-org/service#262',
    summary: 'DMG 2.4.0 verified on macOS 15.2.',
    evidence: ['https://github.com/acme-org/service/issues/262#issuecomment-1'],
    verification: {
      target: { kind: 'package', version: '2.4.0', digest: 'sha256:' + 'd'.repeat(64) },
      environment: { os: 'macOS 15.2' },
      kind: 'independent',
      verdict: 'pass',
    },
  }, fx.execOf(executorAgent))
  assert.equal(returned.accepted, true)
  assert.equal(returned.delivery.verification.verificationKind, 'independent')
  assert.equal(returned.delivery.verification.versionStatus, 'known')

  // Simulate lost no-worktree session with held seat -> real hive_recover_issue_execution inspect + reopen.
  const lostSessionId = execution.sessionId
  fx.sessions.delete(lostSessionId)
  if (fx.host.executionStore.getById(execution.id).seats.at(-1)?.status !== 'held') {
    fx.host.executionStore.acquireSeat({
      space: fx.host.store.getSpace(execution.spaceId),
      intake: fx.host.intakeStore.getTakeover(taken.ref),
      slot: { slotId: 'slot-lost-262', status: 'granted', spaceId: execution.spaceId, issueKey: execution.issueKey },
    })
  }
  fx.setUserText('恢复 acme-org/service#262 的派单')
  const inspected = await fx.tool('hive_recover_issue_execution').execute({
    reference: 'acme-org/service#262',
    action: 'inspect',
  }, fx.execOf(fx.manager))
  assert.equal(inspected.classification.state, 'session-unrecoverable')
  assert.equal(inspected.worktree.mode, 'no-worktree')
  assert.equal(inspected.worktree.readable, true)

  fx.setUserText('恢复 acme-org/service#262 并另开会话')
  const reopened = await fx.tool('hive_recover_issue_execution').execute({
    reference: 'acme-org/service#262',
    action: 'reopen',
  }, fx.execOf(fx.manager))
  assert.ok(reopened.reopen)
  assert.notEqual(reopened.reopen.sessionId, lostSessionId)
  const afterReopen = fx.host.executionStore.getByIssue('github.com/acme-org/service', 262)
  assert.equal(afterReopen.worktreeMode, 'no-worktree')
  assert.equal(afterReopen.worktreePath, null)
  assert.equal(afterReopen.originalSessionId, lostSessionId)
  assert.equal(afterReopen.permissionPreset, 'read-only')
  assert.equal(fx.presetBeforePrompt.at(-1).preset, 'read-only')
  assert.equal(git(fx.repoDir, ['branch', '--list']), beforeBranches)
  assert.equal(git(fx.repoDir, ['worktree', 'list', '--porcelain']), beforeWorktrees)
})

test('real apply(): report-only issue auto-infers no-worktree investigation without explicit flag and stays paused when management is paused', async t => {
  const fx = bootApply(t)
  await waitForReconciliation(fx.tool('hive_lifecycle'))
  // Keep scheduling paused to prove pause gate still blocks dispatch.
  fx.setIssue(270, '仅需调研报告，无需代码变更，不要求合入。', 'Investigate outage')
  fx.setUserText('接管 acme-org/service#270 并开工')

  const taken = await fx.tool('hive_takeover_issue').execute({
    reference: 'acme-org/service#270',
  }, fx.execOf(fx.manager))
  assert.equal(taken.record.worktreeMode, 'no-worktree')
  assert.equal(taken.record.workKind, 'investigation')

  fx.finishMainTurn()
  await fx.capacityService.tick()
  assert.equal(fx.host.executionStore.getByIssue('github.com/acme-org/service', 270), undefined)
  assert.equal(fx.promptCalls.length, 0)

  await fx.hiveRemote.changeScheduling('resume', await fx.hiveRemote.schedulingStatus(), true)
  const resumedTick = await fx.capacityService.tick()
  await Promise.allSettled(resumedTick.pending ?? [])

  const exec = fx.host.executionStore.getByIssue('github.com/acme-org/service', 270)
  assert.ok(exec)
  assert.equal(exec.worktreeMode, 'no-worktree')
  assert.equal(exec.workKind, 'investigation')
  assert.equal(exec.permissionPreset, 'read-only')
  assert.equal(fx.presetBeforePrompt[0].preset, 'read-only')
})
