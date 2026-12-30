import { waitForReconciliation } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { parseIssueReference, readGitHubIssue } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { managerProof } from '../../plugin/dsh-ghost-hive/lib/manager-instruction.js'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openAdjudicationStore } from '../../plugin/dsh-ghost-hive/lib/adjudicate-store.js'
import { openLifecycleGate } from '../../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'

const ORIGINAL_PATH = process.env.PATH ?? ''
const ORIGINAL_FIXTURE_DIR = process.env.FAKE_GH_DIR
const ORIGINAL_GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL
const ORIGINAL_GIT_CONFIG_NOSYSTEM = process.env.GIT_CONFIG_NOSYSTEM
const ORIGINAL_HIVE_FAKE_NODE = process.env.HIVE_FAKE_NODE
const ORIGINAL_HIVE_FAKE_GH_SCRIPT = process.env.HIVE_FAKE_GH_SCRIPT
const COORD_KEY = 'github.com/acme-org/coord'
const BIZ_KEY = 'github.com/acme-org/alpha'
const BRANCH = 'issue/42'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function facts(dir, name) {
  return {
    gitRoot: dir, repoName: name,
    remote: { name: 'origin', url: `https://github.com/acme-org/${name}.git`, host: 'github.com', owner: 'acme-org', repo: name },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
  }
}

function timelineAgent(id, cwd, text) {
  return {
    id,
    session: {
      id, header: { id, cwd },
      readEvents: async () => [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
        { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
      ],
    },
    model: { current: () => ({ provider: 'mock', model: 'mock-echo' }) },
  }
}

async function bootRealApply(t, { manager = false, ownerSession = false, disabled = false, legacy = null, spaceName = 'Multi' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-standalone-apply-')))
  const disposers = []
  t.after(() => {
    for (const dispose of disposers.reverse()) { try { dispose() } catch { /* best-effort isolated cleanup */ } }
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
  // Isolate Git from the developer's credential helpers and signing configuration.
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  const coordDir = path.join(root, 'coord')
  const bizDir = path.join(root, 'alpha')
  const stateDir = path.join(root, 'state')
  const ghDir = path.join(root, 'gh-fixtures')
  const binDir = path.join(root, 'bin')
  for (const dir of [coordDir, bizDir, stateDir, ghDir, binDir]) fs.mkdirSync(dir, { recursive: true })
  git(coordDir, ['init', '-b', 'dev'])
  git(coordDir, ['config', 'user.name', 'Hive Test'])
  git(coordDir, ['config', 'user.email', 'hive-test@example.invalid'])
  fs.writeFileSync(path.join(coordDir, 'README.md'), 'coord\n')
  git(coordDir, ['add', 'README.md'])
  git(coordDir, ['commit', '-m', 'coord base'])
  git(bizDir, ['init', '-b', 'dev'])
  git(bizDir, ['config', 'user.name', 'Hive Test'])
  git(bizDir, ['config', 'user.email', 'hive-test@example.invalid'])
  fs.writeFileSync(path.join(bizDir, 'README.md'), 'base\n')
  git(bizDir, ['add', 'README.md'])
  git(bizDir, ['commit', '-m', 'base'])
  const baseCommit = git(bizDir, ['rev-parse', 'HEAD'])
  git(bizDir, ['checkout', '-b', BRANCH])
  fs.writeFileSync(path.join(bizDir, 'feature.txt'), 'candidate\n')
  git(bizDir, ['add', 'feature.txt'])
  git(bizDir, ['commit', '-m', 'candidate'])
  const candidateHead = git(bizDir, ['rev-parse', 'HEAD'])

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
  // The Host Node binary path contains spaces, so use a portable sh -c wrapper
  // instead of a shebang that the kernel cannot split reliably.
  fs.writeFileSync(ghPath, '#!/bin/sh\nexec "$HIVE_FAKE_NODE" "$HIVE_FAKE_GH_SCRIPT" "$@"\n', { mode: 0o755 })
  process.env.HIVE_FAKE_NODE = process.execPath
  process.env.HIVE_FAKE_GH_SCRIPT = fakeScriptPath
  process.env.PATH = binDir + path.delimiter + ORIGINAL_PATH
  process.env.FAKE_GH_DIR = ghDir

  const spacesFile = path.join(stateDir, 'spaces.json')
  const intakesFile = path.join(stateDir, 'intakes.json')
  const spaces = openHiveStore(spacesFile)
  const created = spaces.createSpace({ name: spaceName, multiRepoMode: true })
  spaces.enableMultiRepo({ spaceId: created.id, workspace: { id: 'ws-coord', title: 'coord', path: coordDir }, repoFacts: facts(coordDir, 'coord') })
  spaces.bindWorkspace({ spaceId: created.id, workspace: { id: 'ws-biz', title: 'alpha', path: bizDir }, repoFacts: facts(bizDir, 'alpha') })
  if (ownerSession) spaces.setOwnerSession({ spaceId: created.id, workspaceId: 'ws-biz', sessionId: 'session-owner' })
  if (manager) {
    spaces.setManagerSession({ spaceId: created.id, sessionId: 'session-coordinator' })
    git(bizDir, ['remote', 'add', 'origin', 'https://github.com/acme-org/alpha.git'])
  }
  const space = spaces.getSpace(created.id)
  const rows = new Map([
    ['ws-coord', { id: 'ws-coord', title: 'coord', path: coordDir, sessionIds: ['session-coordinator'] }],
    ['ws-biz', { id: 'ws-biz', title: 'alpha', path: bizDir, sessionIds: [...(ownerSession ? ['session-owner'] : []), 'session-origin', 'session-executor', 'session-reviewer', 'session-adjudicator', 'session-outsider'] }],
  ])
  if (disabled) openLifecycleGate(path.join(stateDir, 'lifecycle.json')).beginDisable({ reason: 'test-disabled', inFlight: [] })
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))

  const tools = new Map()
  const prompts = []
  const creates = []
  const injections = []
  const presetCalls = []
  const sessions = new Map()
  const sessionCwds = new Map()
  const sessionParents = new Map()
  const host = { promptBehavior: legacy === 'lost' ? req => req.requestId.startsWith('hive-standalone-owner-handoff-') ? 'throw' : 'accepted' : null }
  function addSession(id, cwd, parentSessionId = null) {
    const events = []
    const live = {
      id, events,
      append(type, data) { const seq = events.length + 1; const event = { seq, type, data }; events.push(event); return event },
      snapshotEvents() { return events.slice() },
    }
    sessions.set(id, live); sessionCwds.set(id, cwd); sessionParents.set(id, parentSessionId)
    return live
  }
  addSession('session-coordinator', coordDir)
  for (const id of ['session-owner', 'session-origin', 'session-executor', 'session-reviewer', 'session-adjudicator', 'session-outsider']) {
    if (id === 'session-owner' && !ownerSession) continue
    addSession(id, bizDir)
  }
  function liveAgent(id) {
    return {
      id, session: { id, header: { id, cwd: sessionCwds.get(id) ?? bizDir } },
      inject(message) { injections.push({ sessionId: id, message }) },
    }
  }
  let createdCount = 0
  const sessionController = {
    async create({ workspaceId }) {
      const sessionId = `session-owner-created-${++createdCount}`
      creates.push({ sessionId, workspaceId })
      const ws = rows.get(workspaceId)
      if (!ws) throw new Error(`unknown workspace ${workspaceId}`)
      ws.sessionIds.push(sessionId)
      addSession(sessionId, ws.path)
      return { sessionId }
    },
    async rename(input) { return input },
    async prompt(request) {
      const text = Array.isArray(request.content) ? request.content.map(part => part?.text ?? '').join('') : String(request.content ?? '')
      prompts.push({ requestId: request.requestId, sessionId: request.sessionId, mode: request.mode, text })
      const behavior = host.promptBehavior ? await host.promptBehavior(request) : 'accepted'
      if (behavior === 'throw') throw new Error('simulated transport loss before native receipt')
      if (behavior === 'event-and-throw') {
        const live = sessions.get(request.sessionId)
        live?.append('user/message', { source: { rpcId: request.requestId }, message: { role: 'user', content: request.content } })
        throw new Error('simulated transport loss after durable enqueue')
      }
      if (behavior === 'reject') return { accepted: false }
      const live = sessions.get(request.sessionId)
      live?.append('user/message', { source: { rpcId: request.requestId }, message: { role: 'user', content: request.content } })
      return { accepted: true }
    },
    async resolveAgent(sessionId) { return sessions.has(sessionId) ? { agent: liveAgent(sessionId) } : null },
    async list() {
      return { items: [...sessions.keys()].map(sessionId => ({ sessionId, cwd: sessionCwds.get(sessionId), parentSessionId: sessionParents.get(sessionId) ?? null })) }
    },
    async events({ address }) { return { records: (sessions.get(address?.sessionId)?.events ?? []).map(event => ({ ...event })), hasMore: false } },
    async state({ sessionId }) { return { queue: [], running: false, pendingInput: false, sessionId } },
  }
  const noop = () => {}
  const workspaceRegistry = { get: id => rows.get(id), list: () => [...rows.values()] }
  const stubs = {
    tools: { register: def => tools.set(def.name, def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry,
    sessionController,
    sessions: { get: id => sessions.get(id) },
    agents: { get: id => sessions.has(id) ? liveAgent(id) : undefined },
    permissionPresets: { set(session, preset) { presetCalls.push({ sessionId: session.id, preset }) } },
    llm: {}, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop, reflect: { provide: noop },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
    workspaceRegistry: stubs.workspaceRegistry, sessionController: stubs.sessionController, sessions: stubs.sessions,
    agents: stubs.agents, permissionPresets: stubs.permissionPresets, logger: stubs.logger, llm: stubs.llm,
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  if (legacy) {
    const ref = parseIssueReference('acme-org/alpha#24')
    const sessionId = 'session-coordinator'
    const text = '之前两张按顺序做吧'
    const live = sessions.get(sessionId)
    live.append('turn/start', { turn: 1 })
    live.append('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    live.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    if (legacy === 'revoked') {
      live.append('turn/start', { turn: 2 })
      live.append('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '先别开工' }] })
      live.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    }
    const issue = { ...ref, state: 'OPEN', title: 'Legacy root', body: '修复对照观测', labels: [], subIssues: { nodes: [], totalCount: 0 }, blockedBy: { nodes: [], totalCount: 0 }, parent: null, updatedAt: '2026-12-25T10:00:00Z' }
    fs.writeFileSync(path.join(ghDir, '24.json'), JSON.stringify(issue))
    const original = await readGitHubIssue({ repoPath: bizDir, originUrl: space.businessRepos[0].remote.url, ref })
    openIntakeStore(intakesFile).takeOver({ space, ref, issue: original, sessionId, claimMainSession: false, startRequested: true,
      startSource: { userSeq: 2, turnSeq: 1, turn: 1, managerProof: managerProof(text, ref.key) }, queue: { ready: true, blockers: [] } })
  }
  const { hiveRemote } = apply(ctx, { stateDir, capacityExecutionStore: executionStore })
  if (!disabled) {
    await waitForReconciliation(tools.get('hive_lifecycle'))
    await hiveRemote.changeScheduling('resume', await hiveRemote.schedulingStatus(), true)
  }
  const tool = name => {
    const found = tools.get(name)
    if (!found) throw new Error(`tool not registered: ${name}`)
    return found
  }
  const execOf = agentValue => ({ agent: agentValue, signal: new AbortController().signal })
  const setIssue = (number, options = {}) => {
    const blockedBy = options.blockedBy ?? { nodes: [], totalCount: 0 }
    const doc = {
      number, title: options.title ?? `业务仓独立单 ${number}`, body: options.body ?? '实现业务仓独立单并完成独立审查。',
      state: 'OPEN', labels: [], url: `https://github.com/acme-org/alpha/issues/${number}`,
      author: { login: 'ghost233' }, updatedAt: '2026-12-25T10:00:00Z', closedAt: null,
      subIssues: { nodes: [], totalCount: 0 }, parent: options.parent ?? null, blockedBy,
    }
    fs.writeFileSync(path.join(ghDir, `${number}.json`), JSON.stringify(doc))
  }
  const prepareExecution = record => {
    const executor = `session-executor-${record.number}`
    if (!sessions.has(executor)) {
      addSession(executor, bizDir)
      rows.get('ws-biz').sessionIds.push(executor)
    }
    const freshSpace = openHiveStore(spacesFile).getSpace(record.spaceId)
    const slot = { status: 'granted', slotId: `slot-${record.number}`, issueKey: `${record.repoKey}#${record.number}`, spaceId: record.spaceId, resources: [] }
    const acquired = executionStore.acquireSeat({ space: freshSpace, intake: record, slot })
    executionStore.releaseSeat(acquired.record.id, { reason: 'candidate ready for independent review', evidence: null })
    executionStore.update(acquired.record.id, item => {
      item.sessionId = executor; item.originalSessionId = executor
      item.sessions = [{ sessionId: executor, replaces: null, reason: 'initial' }]
      item.worktreePath = bizDir; item.branch = BRANCH; item.baseCommit = baseCommit; item.status = 'settled'
    })
    return acquired.record.id
  }
  const recordNativePassingTest = (executionId, issueNumber) => {
    const command = 'node --test'
    const commandDigest = createHash('sha256').update(command).digest('hex')
    const executor = executionStore.getById(executionId).sessionId
    const callId = `call-pass-${issueNumber}`
    executionStore.recordTestRun({ executionId, spaceId: created.id, sessionId: executor, rootCallId: callId, callSeq: 1, commandDigest, cwd: bizDir, head: candidateHead, branch: BRANCH, exitCode: 0 })
    const live = sessions.get(executor)
    live.append('tool/call', { callId, turn: 1, step: 1 })
    live.append('tool/result', { turn: 1, step: 1, message: { toolCallId: callId, isError: false } })
  }
  const commitNextCandidate = message => {
    git(bizDir, ['commit', '--allow-empty', '-m', message])
    return git(bizDir, ['rev-parse', 'HEAD'])
  }
  return {
    root, coordDir, bizDir, stateDir, spacesFile, intakesFile, space, tool, execOf, setIssue, prepareExecution, recordNativePassingTest, commitNextCandidate,
    prompts, creates, injections, presetCalls, sessions, host, executionStore, baseCommit, candidateHead, spaceName,
    agent: timelineAgent,
  }
}

const axes = () => Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: `${key} 已核对。` }]))
const finding = round => [{ category: 'requirement-omission', summary: `第 ${round} 轮仍未覆盖验收项`, evidence: '对照工单验收项，候选缺少对应实现。', location: 'feature.txt:1' }]

test('real apply: ordinary takeover creates one read-only owner and confirmed handoff is never resent', async t => {
  const h = await bootRealApply(t)
  h.setIssue(10, { title: '普通主会话独立单' })
  const origin = h.agent('session-origin', h.bizDir, '接管 acme-org/alpha#10')
  const first = await h.tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#10' }, h.execOf(origin))
  assert.equal(first.created, true)
  assert.equal(first.record.standalone.kind, 'business-repo-standalone')
  assert.equal(first.record.standalone.initiatedBy.kind, 'ordinary-main')
  assert.equal(first.record.mainSessionId, null, 'independent issue must not claim the coordination main session')
  assert.equal(first.standaloneOwner.ownerSessionId, 'session-owner-created-1')
  assert.equal(first.standaloneOwner.delivery.outcome, 'accepted')
  assert.equal(h.creates.length, 1)
  assert.equal(h.creates[0].workspaceId, 'ws-biz')
  assert.deepEqual(h.presetCalls.filter(call => call.sessionId === 'session-owner-created-1').map(call => call.preset), ['read-only'])
  const handoffId = `hive-standalone-owner-handoff-${first.record.id}`
  const handoffPrompts = () => h.prompts.filter(prompt => prompt.requestId === handoffId)
  assert.equal(handoffPrompts().length, 1)
  assert.equal(handoffPrompts()[0].sessionId, 'session-owner-created-1')
  assert.match(handoffPrompts()[0].text, /^\[HIVE-STANDALONE-OWNER-HANDOFF\]/)
  assert.match(handoffPrompts()[0].text, /不接替空间主管/)
  const persisted = openIntakeStore(h.intakesFile).getTakeover(first.ref)
  assert.equal(persisted.standalone.ownerSessionId, 'session-owner-created-1')
  assert.equal(persisted.standalone.ownerHandoff.deliveryId, handoffId)
  assert.equal(persisted.standalone.ownerHandoff.outcome, 'accepted')
  const again = await h.tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#10' }, h.execOf(origin))
  assert.equal(again.created, false)
  assert.equal(h.creates.length, 1, 'repeat designation must reuse the one owner session')
  assert.equal(handoffPrompts().length, 1, 'confirmed handoff must not be prompted again')
  assert.equal(again.standaloneOwner.delivery.outcome, 'accepted')
  assert.equal(again.standaloneOwner.reused, true)
  const owned = openIntakeStore(h.intakesFile).getTakeover(first.ref)
  assert.equal(owned.standalone.initiatedBy.kind, 'ordinary-main')
  assert.equal(owned.standalone.ownerSessionId, 'session-owner-created-1')
})

test('real apply: unconfirmed handoff probes native evidence before resending the same stable request key', async t => {
  const h = await bootRealApply(t)
  h.setIssue(11, { title: '未确认投递恢复' })
  const origin = h.agent('session-origin', h.bizDir, '接管 acme-org/alpha#11')
  h.host.promptBehavior = request => request.requestId.startsWith('hive-standalone-owner-handoff-') ? 'throw' : 'accepted'
  const first = await h.tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#11' }, h.execOf(origin))
  const requestId = `hive-standalone-owner-handoff-${first.record.id}`
  assert.equal(first.standaloneOwner.delivery.outcome, 'unknown')
  assert.equal(h.prompts.filter(prompt => prompt.requestId === requestId).length, 1)
  const uncertain = openIntakeStore(h.intakesFile).getTakeover(first.ref)
  assert.equal(uncertain.standalone.ownerHandoff.outcome, 'unknown')
  assert.equal(uncertain.standalone.ownerHandoff.attempts, 1)
  h.host.promptBehavior = null
  const retried = await h.tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#11' }, h.execOf(origin))
  const matching = h.prompts.filter(prompt => prompt.requestId === requestId)
  assert.equal(matching.length, 2, 'only the unconfirmed handoff is restored')
  assert.equal(matching[0].requestId, matching[1].requestId, 'retry keeps the same stable native request key')
  assert.equal(retried.standaloneOwner.delivery.outcome, 'accepted')
  assert.equal(h.creates.length, 1)
  const confirmed = openIntakeStore(h.intakesFile).getTakeover(first.ref)
  assert.equal(confirmed.standalone.ownerHandoff.outcome, 'accepted')
  await h.tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#11' }, h.execOf(origin))
  assert.equal(h.prompts.filter(prompt => prompt.requestId === requestId).length, 2, 'confirmed retry is not sent again')
})

test('real apply: native probe observes an already queued handoff instead of resending it', async t => {
  const h = await bootRealApply(t)
  h.setIssue(12, { title: '探针观测已入队移交' })
  const origin = h.agent('session-origin', h.bizDir, '接管 acme-org/alpha#12')
  h.host.promptBehavior = request => request.requestId.startsWith('hive-standalone-owner-handoff-') ? 'throw' : 'accepted'
  const first = await h.tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#12' }, h.execOf(origin))
  const requestId = `hive-standalone-owner-handoff-${first.record.id}`
  assert.equal(first.standaloneOwner.delivery.outcome, 'unknown')
  const ownerSessionId = first.standaloneOwner.ownerSessionId
  h.sessions.get(ownerSessionId).append('user/message', { source: { rpcId: requestId }, message: { role: 'user' } })
  h.host.promptBehavior = null
  const observed = await h.tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#12' }, h.execOf(origin))
  assert.equal(h.prompts.filter(prompt => prompt.requestId === requestId).length, 1, 'probe-detected receipt must suppress resend')
  assert.equal(observed.standaloneOwner.delivery.outcome, 'observed')
  assert.equal(openIntakeStore(h.intakesFile).getTakeover(first.ref).standalone.ownerHandoff.outcome, 'observed')
})

test('real apply: paused space and closed lifecycle gate do not create an owner or send handoff', async t => {
  for (const mode of ['paused', 'disabled']) {
    const h = await bootRealApply(t, { ownerSession: false, disabled: mode === 'disabled' })
    if (mode === 'paused') {
      await h.tool('hive_pause_space').execute({ spaceId: h.space.id, reason: '返修回归' }, h.execOf(h.agent('session-origin', h.bizDir, `暂停空间 ${h.spaceName}`)))
    }
    h.setIssue(13, { title: `闸门 ${mode}` })
    const result = await h.tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#13' }, h.execOf(h.agent('session-origin', h.bizDir, '接管 acme-org/alpha#13')))
    assert.equal(result.record.standalone.kind, 'business-repo-standalone', `${mode}: the intake keeps explicit standalone provenance`)
    assert.equal(h.creates.length, 0, `${mode}: no business owner session may be created`)
    assert.equal(h.prompts.length, 0, `${mode}: no handoff prompt may be sent`)
    assert.equal(result.record.standalone.ownerSessionId, null)
    assert.equal(result.standaloneOwner.ownerId, result.record.standalone.ownerId)
    assert.match(result.standaloneOwner.error, mode === 'paused' ? /暂停/ : /停用/)
    const rendered = h.tool('hive_takeover_issue').output.render({}, result).map(block => block.text).join('\n')
    assert.match(rendered, new RegExp(mode === 'paused' ? '暂停' : '停用'))
    assert.equal(openIntakeStore(h.intakesFile).getTakeover(result.ref).standalone.ownerSessionId, null)
  }
})

test('real apply: business child with coordination or unowned parent is rejected with zero writes', async t => {
  const h = await bootRealApply(t, { ownerSession: false })
  h.setIssue(16, { title: '带协调父单的子单', parent: { number: 2, url: 'https://github.com/acme-org/coord/issues/2', title: '协调主单', state: 'OPEN' } })
  h.setIssue(17, { title: '带未接管父单的子单', parent: { number: 15, url: 'https://github.com/acme-org/alpha/issues/15', title: '未接管父单', state: 'OPEN' } })
  for (const number of [16, 17]) {
    const before = fs.readFileSync(h.intakesFile, 'utf8')
    await assert.rejects(
      h.tool('hive_takeover_issue').execute({ reference: `acme-org/alpha#${number}` }, h.execOf(h.agent('session-origin', h.bizDir, `接管 acme-org/alpha#${number}`))),
      error => error.code === 'STANDALONE_PARENT_REQUIRES_MANAGER' && /父单/.test(error.message) && /空间主管/.test(error.message) && /未接管/.test(error.message),
    )
    assert.equal(fs.readFileSync(h.intakesFile, 'utf8'), before, `#${number}: rejected parent ownership must write nothing`)
  }
  assert.deepEqual(h.creates, [])
  assert.deepEqual(h.prompts, [])
  assert.equal(openIntakeStore(h.intakesFile).listTakeovers().length, 0)
})

test('real apply: dependency-bearing independent issue keeps standalone and owner review passes to owner and origin', async t => {
  const h = await bootRealApply(t, { ownerSession: false })
  h.setIssue(17, { title: '同仓前置' })
  h.setIssue(18, { title: '带前置的独立单', blockedBy: { nodes: [{ number: 17, url: 'https://github.com/acme-org/alpha/issues/17', title: '同仓前置', state: 'OPEN' }], totalCount: 1 } })
  const origin = h.agent('session-origin', h.bizDir, '接管 acme-org/alpha#18')
  const taken = await h.tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#18' }, h.execOf(origin))
  assert.equal(taken.record.standalone.kind, 'business-repo-standalone')
  assert.equal(taken.record.mainSessionId, null)
  assert.equal(taken.record.standalone.initiatedBy.kind, 'ordinary-main')
  assert.ok(taken.dependencies.includes(`${BIZ_KEY}#17`))
  assert.deepEqual(taken.record.plan ?? null, null, 'dependency-only standalone must not be downgraded to a coordination plan')
  assert.equal(taken.readyToStart, false)
  assert.equal(taken.standaloneOwner.delivery.outcome, 'accepted')
  const ownerSessionId = taken.standaloneOwner.ownerSessionId
  const executionId = h.prepareExecution(taken.record)
  const owner = h.agent(ownerSessionId, h.bizDir, '发起本仓独立审查')
  const started = await h.tool('hive_start_issue_review').execute({ reference: 'acme-org/alpha#18', reviewer: 'session-reviewer' }, h.execOf(owner))
  assert.equal(started.record.status, 'in-review')
  assert.equal(started.record.standalone.kind, 'business-repo-standalone')
  assert.equal(started.record.standalone.initiatedBy.kind, 'ordinary-main')
  assert.equal(started.briefing.outcome, 'accepted')
  h.recordNativePassingTest(executionId, 18)
  const submitted = await h.tool('hive_submit_review_round').execute({ reviewId: started.record.id, axes: axes(), findings: [], tests: [{ command: 'node --test', summary: '原生测试通过' }] }, h.execOf(h.agent('session-reviewer', h.bizDir, '提交独立审查')))
  assert.equal(submitted.verdict, 'pass')
  assert.equal(submitted.record.status, 'passed')
  assert.equal(submitted.record.mergeAuthorized, false)
  assert.equal(submitted.resultRouting.standalone, true)
  assert.deepEqual(submitted.resultRouting.deliveries.map(entry => [entry.audience, entry.sessionId, entry.outcome]), [
    ['repo-owner', ownerSessionId, 'accepted'],
    ['origin-initiator', 'session-origin', 'accepted'],
  ])
  const resultPrompts = h.prompts.filter(prompt => prompt.requestId.startsWith(`hive-standalone-${started.record.id}-`))
  assert.deepEqual(resultPrompts.map(prompt => [prompt.requestId, prompt.sessionId]), [
    [`hive-standalone-${started.record.id}-round-1-owner`, ownerSessionId],
    [`hive-standalone-${started.record.id}-final-passed-origin`, 'session-origin'],
  ])
  assert.match(resultPrompts[0].text, /审查通过/)
  assert.match(resultPrompts[0].text, /合入仍须仓库规则与用户针对该固定候选的明确批准/)
  assert.match(resultPrompts[1].text, /最终审查结果回传原发起人/)
})

test('real apply: ordinary main can launch review while an owner-initiated pass returns only to that owner', async t => {
  const h = await bootRealApply(t, { ownerSession: true })
  h.setIssue(10, { title: '普通主会话发起审查' })
  h.setIssue(11, { title: '负责人发起的独立单' })
  const ordinaryTaken = await h.tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#10' }, h.execOf(h.agent('session-origin', h.bizDir, '接管 acme-org/alpha#10')))
  const ordinaryExecution = h.prepareExecution(ordinaryTaken.record)
  const ordinaryStarted = await h.tool('hive_start_issue_review').execute({ reference: 'acme-org/alpha#10', reviewer: 'session-reviewer' }, h.execOf(h.agent('session-origin', h.bizDir, '发起独立审查')))
  assert.equal(ordinaryStarted.record.status, 'in-review')
  assert.equal(ordinaryStarted.record.standalone.initiatedBy.kind, 'ordinary-main')
  assert.equal(ordinaryStarted.briefing.outcome, 'accepted')
  h.recordNativePassingTest(ordinaryExecution, 10)
  const ordinaryPass = await h.tool('hive_submit_review_round').execute({ reviewId: ordinaryStarted.record.id, axes: axes(), findings: [], tests: [{ command: 'node --test' }] }, h.execOf(h.agent('session-reviewer', h.bizDir, '提交独立审查')))
  assert.equal(ordinaryPass.verdict, 'pass')
  assert.deepEqual(ordinaryPass.resultRouting.deliveries.map(entry => [entry.audience, entry.sessionId, entry.outcome]), [
    ['repo-owner', 'session-owner', 'accepted'], ['origin-initiator', 'session-origin', 'accepted'],
  ])
  const ownerTaken = await h.tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#11' }, h.execOf(h.agent('session-owner', h.bizDir, '接管 acme-org/alpha#11')))
  assert.equal(ownerTaken.record.standalone.initiatedBy.kind, 'repo-owner')
  assert.equal(ownerTaken.standaloneOwner.ownerSessionId, 'session-owner')
  assert.equal(ownerTaken.standaloneOwner.createdSession, false)
  assert.equal(ownerTaken.standaloneOwner.delivery, null, 'owner-initiated takeover needs no handoff prompt')
  assert.equal(h.prompts.filter(prompt => prompt.requestId === `hive-standalone-owner-handoff-${ownerTaken.record.id}`).length, 0, 'owner-initiated takeover for this issue needs no handoff prompt')
  const ownerExecution = h.prepareExecution(ownerTaken.record)
  const ownerStarted = await h.tool('hive_start_issue_review').execute({ reference: 'acme-org/alpha#11', reviewer: 'session-reviewer' }, h.execOf(h.agent('session-owner', h.bizDir, '负责人发起独立审查')))
  assert.equal(ownerStarted.record.status, 'in-review')
  assert.equal(ownerStarted.record.standalone.initiatedBy.kind, 'repo-owner')
  h.recordNativePassingTest(ownerExecution, 11)
  const ownerPass = await h.tool('hive_submit_review_round').execute({ reviewId: ownerStarted.record.id, axes: axes(), findings: [], tests: [{ command: 'node --test' }] }, h.execOf(h.agent('session-reviewer', h.bizDir, '提交独立审查')))
  assert.equal(ownerPass.verdict, 'pass')
  assert.deepEqual(ownerPass.resultRouting.deliveries.map(entry => [entry.audience, entry.sessionId, entry.outcome]), [['repo-owner', 'session-owner', 'accepted']])
  assert.equal(h.prompts.filter(prompt => prompt.requestId.startsWith(`hive-standalone-${ownerStarted.record.id}-`) && prompt.sessionId === 'session-origin').length, 0)
  assert.equal(h.prompts.filter(prompt => prompt.requestId === `hive-standalone-${ownerStarted.record.id}-round-1-owner` && prompt.sessionId === 'session-owner').length, 1)
})

test('real apply: standalone owner may start adjudication after four failed rounds; all other callers are denied', async t => {
  const h = await bootRealApply(t, { ownerSession: true })
  h.setIssue(20, { title: '四轮未过后独立裁定' })
  const owner = h.agent('session-owner', h.bizDir, '接管 acme-org/alpha#20 并开工')
  const taken = await h.tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#20' }, h.execOf(owner))
  const executionId = h.prepareExecution(taken.record)
  const started = await h.tool('hive_start_issue_review').execute({ reference: 'acme-org/alpha#20', reviewer: 'session-reviewer' }, h.execOf(owner))
  const reviewer = h.agent('session-reviewer', h.bizDir, '提交审查')
  const executor = h.agent(h.executionStore.getById(executionId).sessionId, h.bizDir, '提交修复复审')
  let last
  for (let round = 1; round <= 3; round += 1) {
    last = await h.tool('hive_submit_review_round').execute({ reviewId: started.record.id, axes: axes(), findings: finding(round), tests: [] }, h.execOf(reviewer))
    assert.equal(last.verdict, 'fail')
    if (round < 3) {
      assert.equal(last.autoFix.receipt, 'accepted', JSON.stringify(last.autoFix))
      assert.equal(last.autoFix.targetSessionId, executor.session.id)
      assert.equal(h.prompts.filter(p => p.requestId === last.autoFix.deliveryId).length, 1)
      h.executionStore.releaseSeat(executionId, { reason: 'fixture executor completed the repair', evidence: { deliveryId: last.autoFix.deliveryId } })
      h.commitNextCandidate(`fix round ${round + 1}`)
      const next = await h.tool('hive_resubmit_review').execute({ reviewId: started.record.id }, h.execOf(executor))
      assert.equal(next.round, round + 1)
      assert.equal(next.briefing.outcome, 'accepted')
    }
  }
  assert.equal(last.record.status, 'adjudication-required')
  assert.equal(h.executionStore.getById(executionId).issueKey, `${BIZ_KEY}#20`)
  const before = openAdjudicationStore(path.join(h.stateDir, 'adjudications.json')).list().length
  const args = { reference: 'acme-org/alpha#20', reviewId: started.record.id, adjudicator: 'session-adjudicator' }
  const denied = [
    ['coordinator', h.agent('session-coordinator', h.coordDir, '开始裁定'), 'REPO_ACCESS_DENIED'],
    ['ordinary origin', h.agent('session-origin', h.bizDir, '开始裁定'), 'OWNER_AUTHORITY_REQUIRED'],
    ['bystander', h.agent('session-outsider', h.bizDir, '开始裁定'), 'OWNER_AUTHORITY_REQUIRED'],
    ['owner outside this repo', h.agent('session-owner', h.coordDir, '开始裁定'), 'REPO_ACCESS_DENIED'],
  ]
  for (const [label, caller, code] of denied) {
    await assert.rejects(h.tool('hive_start_adjudication').execute(args, h.execOf(caller)), error => {
      assert.equal(error.code, code, label)
      return true
    })
  }
  assert.equal(openAdjudicationStore(path.join(h.stateDir, 'adjudications.json')).list().length, before, 'denied callers must not create an adjudication')
  const opened = await h.tool('hive_start_adjudication').execute(args, h.execOf(owner))
  assert.equal(opened.record.reviewId, started.record.id)
  assert.equal(opened.record.issueKey, `${BIZ_KEY}#20`)
  assert.equal(opened.record.adjudicator.sessionId, 'session-adjudicator')
  assert.equal(openAdjudicationStore(path.join(h.stateDir, 'adjudications.json')).list().length, before + 1)
})

test('real apply: standalone recovery rechecks business repo scene and never borrows coordinator authority', async t => {
  const h = await bootRealApply(t, { ownerSession: true })
  git(h.bizDir, ['remote', 'add', 'origin', 'https://github.com/acme-org/alpha.git'])
  h.setIssue(30, { title: '独立单恢复核对' })
  const owner = h.agent('session-owner', h.bizDir, '接管 acme-org/alpha#30')
  const taken = await h.tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#30' }, h.execOf(owner))
  const freshSpace = openHiveStore(h.spacesFile).getSpace(taken.record.spaceId)
  const slot = { status: 'granted', slotId: 'slot-30', issueKey: `${BIZ_KEY}#30`, spaceId: taken.record.spaceId, resources: [] }
  const acquired = h.executionStore.acquireSeat({ space: freshSpace, intake: taken.record, slot })
  const baseline = h.executionStore.getById(acquired.record.id)
  const promptBaseline = h.prompts.length
  const coordinator = h.agent('session-coordinator', h.coordDir, '恢复 acme-org/alpha#30 的派单')
  await assert.rejects(h.tool('hive_recover_issue_execution').execute({ reference: 'acme-org/alpha#30', action: 'inspect' }, h.execOf(coordinator)), error => error.code === 'REPO_ACCESS_DENIED')
  assert.deepEqual(h.executionStore.getById(acquired.record.id), baseline, 'coordinator denial must not mutate the execution ledger')
  assert.equal(h.prompts.length, promptBaseline)
  const inspected = await h.tool('hive_recover_issue_execution').execute({ reference: 'acme-org/alpha#30', action: 'inspect' }, h.execOf(h.agent('session-owner', h.bizDir, '恢复 acme-org/alpha#30 的派单')))
  assert.equal(inspected.action, 'inspect')
  assert.equal(inspected.standalone.ok, true)
  assert.equal(inspected.standalone.repoKey, BIZ_KEY)
  assert.equal(h.prompts.length, promptBaseline, 'inspect never sends a prompt')
  git(h.bizDir, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/coord.git'])
  const beforeMismatch = h.executionStore.getById(acquired.record.id)
  const degraded = await h.tool('hive_recover_issue_execution').execute({ reference: 'acme-org/alpha#30', action: 'inspect' }, h.execOf(h.agent('session-owner', h.bizDir, '恢复 acme-org/alpha#30 的派单')))
  assert.equal(degraded.standalone.ok, false)
  assert.equal(degraded.standalone.code, 'STANDALONE_REMOTE_MISMATCH')
  assert.equal(degraded.classification.state, 'needs-verification')
  assert.deepEqual(h.executionStore.getById(acquired.record.id), beforeMismatch, 'failed scene inspect must not sync or mutate the ledger')
  await assert.rejects(h.tool('hive_recover_issue_execution').execute({ reference: 'acme-org/alpha#30', action: 'redispatch' }, h.execOf(h.agent('session-owner', h.bizDir, '检查 acme-org/alpha#30 现场并明确重投'))), error => error.code === 'STANDALONE_REMOTE_MISMATCH')
  assert.deepEqual(h.executionStore.getById(acquired.record.id), beforeMismatch, 'failed scene redispatch must not release or deliver')
  assert.equal(h.prompts.length, promptBaseline)
})

test('real apply: resume repairs an authorized legacy root and hands off once without another user turn', async t => {
  const h = await bootRealApply(t, { manager: true, legacy: 'valid' })
  const ref = parseIssueReference('acme-org/alpha#24')
  const read = () => openIntakeStore(h.intakesFile).getTakeover(ref)
  const deadline = Date.now() + 8000
  while (Date.now() < deadline && !['accepted', 'observed'].includes(read().standalone?.ownerHandoff?.outcome)) await new Promise(resolve => setTimeout(resolve, 40))
  const saved = read()
  assert.equal(saved.standalone?.initiatedBy.kind, 'space-manager', JSON.stringify(h.prompts.map(p => p.requestId)))
  assert.equal(saved.startIntent.source.userSeq, 2)
  assert.equal(h.prompts.filter(p => p.requestId === 'hive-standalone-owner-handoff-' + saved.id).length, 1)
  assert.equal(h.prompts.filter(p => p.requestId.startsWith('hive:repo-note:')).length, 1)
  const status = await h.tool('hive_query_issue_progress').execute({ reference: ref.url }, h.execOf(h.agent('session-coordinator', h.coordDir, '查进度')))
  assert.equal(status.start.startAuthorized, true, JSON.stringify(status.start))
  while (Date.now() < deadline && !h.executionStore.getByIssue(ref.repoKey, ref.number)) await new Promise(resolve => setTimeout(resolve, 40))
  const execution = h.executionStore.getByIssue(ref.repoKey, ref.number)
  assert.equal(execution?.seats.length, 1, JSON.stringify(h.prompts.map(p => p.requestId)))
  assert.ok(!h.prompts.some(p => p.requestId.startsWith('hive-dispatch-fail:') && p.requestId.endsWith('source-unverified')))
})

test('real apply: repaired root reports missing owner receipt instead of stale authorization failure', async t => {
  const h = await bootRealApply(t, { manager: true, legacy: 'lost' })
  const notice = () => h.prompts.find(p => p.requestId.startsWith('hive-dispatch-fail:'))
  const deadline = Date.now() + 8000
  while (!notice() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 40))
  assert.match(notice()?.text ?? '', /waiting-for-owner-receipt/)
  assert.doesNotMatch(notice().text, /source-unverified/)
  assert.equal(h.prompts.filter(p => p.requestId.startsWith('hive-standalone-owner-handoff-')).length, 1)
  assert.ok(!h.executionStore.getByIssue('github.com/acme-org/alpha', 24))
})

test('real apply: a revoked request cannot repair or wake an old owner', async t => {
  const h = await bootRealApply(t, { manager: true, legacy: 'revoked' })
  const status = await h.tool('hive_query_issue_progress').execute({ reference: 'acme-org/alpha#24' }, h.execOf(h.agent('session-coordinator', h.coordDir, '查进度')))
  assert.equal(status.start.startAuthorized, false)
  assert.ok(!status.record.standalone)
  assert.ok(!h.prompts.some(p => p.requestId.startsWith('hive-standalone-owner-handoff-')))
})

test('manager follow-up notices cannot supply new user authority', async t => {
  const h = await bootRealApply(t, { manager: true })
  h.setIssue(24)
  for (const marker of ['HIVE-REPO-NOTE-READY', 'HIVE-REPO-NOTE-FAILED', 'HIVE-DISPATCH-FAILURE']) {
    const agent = h.agent('session-coordinator', h.coordDir, `[${marker}] 接管 acme-org/alpha#24 并开工`)
    await assert.rejects(h.tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#24' }, h.execOf(agent)), /用户消息/)
  }
  assert.equal(h.prompts.length, 0)
})

test('real apply: registered manager hands off to the business owner once, then reads status', async t => {
  const h = await bootRealApply(t, { manager: true })
  h.setIssue(24, { title: 'Cross-repo assignment' })
  const manager = h.agent('session-coordinator', h.coordDir, '接管 acme-org/alpha#24 并开工')
  const args = { reference: 'acme-org/alpha#24' }
  const take = () => h.tool('hive_takeover_issue').execute(args, h.execOf(manager))
  const first = await take()
  assert.equal(first.standaloneOwner.delivery.outcome, 'accepted')
  assert.equal(first.readyToStart, true, JSON.stringify(first.blockers))
  assert.equal(first.record.startIntent.requested, true)
  assert.equal((await take()).standaloneOwner.reused, true)
  assert.equal(h.prompts.filter(p => p.requestId === 'hive-standalone-owner-handoff-' + first.record.id).length, 1)
  const status = await h.tool('hive_query_issue_progress').execute(args, h.execOf(manager))
  assert.equal(status.found, true)
  assert.equal(status.record.id, first.record.id)
  const render = h.tool('hive_query_issue_progress').output.render
  const text = render({}, status)[0].text
  assert.match(text, /开工核对/)
  assert.match(text, /未核实.*no-execution-record/)
  const denied = render({}, { ...status, start: { ...status.start, effect: 'deny', reason: 'source-unverified' } })[0].text
  assert.match(denied, /source-unverified/)
  assert.match(denied, /归属/)
  assert.equal(first.repoDescription?.status, 'pending', JSON.stringify(first.repoDescription))
  assert.equal(h.prompts.filter(p => p.sessionId === first.standaloneOwner.ownerSessionId && !p.requestId.startsWith('hive-standalone-owner-handoff-')).length, 1)
  assert.match(h.tool('hive_takeover_issue').output.render({}, first)[0].text, /仓库简介/)
  assert.equal((await take()).repoDescription?.status, 'pending')
})

test('manager tool preflights account writes before creating an owner or sending a message', async t => {
  const h = await bootRealApply(t, { manager: true })
  const manager = h.agent('session-coordinator', h.coordDir, '固定 GitHub 账号')
  const result = await h.tool('hive_consult_owner').execute({ spaceId: h.space.id, repositories: ['acme-org/alpha'], question: '请将 GitHub 账号固定为 fixture' }, h.execOf(manager))
  assert.equal(result.status, 'preflight-blocked')
  assert.match(result.summary, /hive-configure-gh-account/)
  assert.equal(h.creates.length, 0)
  assert.equal(h.prompts.length, 0)
})
