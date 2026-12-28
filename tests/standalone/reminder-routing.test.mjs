import { waitForReconciliation } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { resolveManagerSession, createReminderService } from '../../plugin/dsh-ghost-hive/lib/reminders.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'

const ORIGINAL_PATH = process.env.PATH ?? ''
const ORIGINAL_FIXTURE_DIR = process.env.FAKE_GH_DIR
const ORIGINAL_GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL
const ORIGINAL_GIT_CONFIG_NOSYSTEM = process.env.GIT_CONFIG_NOSYSTEM
const ORIGINAL_HIVE_FAKE_NODE = process.env.HIVE_FAKE_NODE
const ORIGINAL_HIVE_FAKE_GH_SCRIPT = process.env.HIVE_FAKE_GH_SCRIPT

function facts(dir, name) {
  return {
    gitRoot: dir, repoName: name,
    remote: { name: 'origin', url: `https://github.com/acme-org/${name}.git`, host: 'github.com', owner: 'acme-org', repo: name },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
  }
}

function makeSpace() {
  return {
    id: 'space-1', name: 'Multi', multiRepoMode: true,
    coordinationRepo: { workspaceId: 'ws-coord', repoName: 'coord', owner: { id: 'owner-coord', sessionId: null }, remote: { host: 'github.com', owner: 'acme-org', repo: 'coord' } },
    businessRepos: [
      { workspaceId: 'ws-alpha', repoName: 'alpha', owner: { id: 'owner-alpha', sessionId: 's-owner-alpha' }, remote: { host: 'github.com', owner: 'acme-org', repo: 'alpha' } },
      { workspaceId: 'ws-beta', repoName: 'beta', owner: { id: 'owner-beta', sessionId: 's-owner-beta' }, remote: { host: 'github.com', owner: 'acme-org', repo: 'beta' } },
    ],
  }
}

function standaloneRecord({ number = 25, repo = 'alpha', mainSessionId = null } = {}) {
  const workspaceId = repo === 'alpha' ? 'ws-alpha' : 'ws-beta'
  return {
    id: `intake-${repo}-${number}`, spaceId: 'space-1', spaceName: 'Multi', mainSessionId,
    repoKey: `github.com/acme-org/${repo}`, owner: 'acme-org', repo, number, title: `${repo}#${number}`,
    activity: [],
    standalone: {
      version: 1, kind: 'business-repo-standalone', repoKey: `github.com/acme-org/${repo}`, workspaceId,
      ownerId: `owner-${repo}`, ownerSessionId: null,
      initiatedBy: { kind: 'ordinary-main', sessionId: `s-origin-${repo}` },
      mergeAuthorized: false,
    },
  }
}

test('standalone reminders resolve business owner session, never coordination main or same-number other repo', () => {
  const space = makeSpace()
  const coordRecord = { id: 'intake-coord-77', spaceId: 'space-1', repoKey: 'github.com/acme-org/coord', mainSessionId: 's-coord-main' }
  const alpha = standaloneRecord({ number: 25, repo: 'alpha', mainSessionId: 's-coord-main' })
  const beta = standaloneRecord({ number: 25, repo: 'beta', mainSessionId: 's-coord-main' })
  const intakes = [coordRecord, alpha, beta]
  const workspaceRegistry = {
    list: () => [
      { id: 'ws-coord', sessionIds: ['s-coord-main'] },
      { id: 'ws-alpha', sessionIds: ['s-owner-alpha', 's-origin-alpha'] },
      { id: 'ws-beta', sessionIds: ['s-owner-beta', 's-origin-beta'] },
    ],
    get(id) { return this.list().find(item => item.id === id) ?? null },
  }
  const store = { getSpace: () => space }
  assert.deepEqual(resolveManagerSession(alpha, intakes, { store, workspaceRegistry }), { ok: true, sessionId: 's-owner-alpha', workspaceId: 'ws-alpha' })
  assert.deepEqual(resolveManagerSession(beta, intakes, { store, workspaceRegistry }), { ok: true, sessionId: 's-owner-beta', workspaceId: 'ws-beta' })
  assert.deepEqual(resolveManagerSession(coordRecord, intakes, { store, workspaceRegistry }), { ok: true, sessionId: 's-coord-main', workspaceId: 'ws-coord' })

  // Standalone records never poison coordination main-session uniqueness even when their snapshot mainSessionId differs.
  const noisyAlpha = { ...standaloneRecord({ number: 26, repo: 'alpha' }), mainSessionId: 's-unrelated' }
  assert.deepEqual(resolveManagerSession(coordRecord, [coordRecord, alpha, noisyAlpha], { store, workspaceRegistry }), { ok: true, sessionId: 's-coord-main', workspaceId: 'ws-coord' })
})

test('standalone reminder resolution prefers current business repo owner session and never falls back outside business workspace', () => {
  const space = makeSpace()
  space.businessRepos[0].owner.sessionId = 's-owner-alpha-new'
  const record = standaloneRecord({ repo: 'alpha', mainSessionId: 's-coord-main' })
  record.standalone.ownerSessionId = 's-owner-alpha-stale'
  const wsList = [
    { id: 'ws-coord', sessionIds: ['s-coord-main'] },
    { id: 'ws-alpha', sessionIds: ['s-owner-alpha-new', 's-owner-alpha-stale', 's-origin-alpha'] },
    { id: 'ws-beta', sessionIds: ['s-owner-beta'] },
  ]
  const workspaceRegistry = {
    list: () => wsList,
    get(id) { return wsList.find(item => item.id === id) ?? null },
  }
  const store = { getSpace: () => space }
  assert.deepEqual(resolveManagerSession(record, [record], { store, workspaceRegistry }), { ok: true, sessionId: 's-owner-alpha-new', workspaceId: 'ws-alpha' })

  // Current non-empty repo.owner.sessionId is the ONLY authoritative candidate: never fall back to a stale snapshot owner.
  workspaceRegistry.list().find(w => w.id === 'ws-alpha').sessionIds = ['s-owner-alpha-stale', 's-origin-alpha']
  space.businessRepos[0].owner.sessionId = 's-owner-alpha-new'
  assert.equal(resolveManagerSession(record, [record], { store, workspaceRegistry }).ok, false, 'new owner not in registry must fail closed, never deliver to stale snapshot owner')
  workspaceRegistry.list().find(w => w.id === 'ws-alpha').sessionIds = ['s-owner-alpha-new', 's-owner-alpha-stale', 's-origin-alpha']
  space.businessRepos[0].owner.sessionId = 's-coord-main'
  assert.equal(resolveManagerSession(record, [record], { store, workspaceRegistry }).ok, false, 'current owner outside business workspace must fail closed, never fall back to snapshot owner')
  // An unbound owner cannot receive notices through an old intake snapshot.
  for (const empty of [null, '']) {
    space.businessRepos[0].owner.sessionId = empty
    assert.equal(resolveManagerSession(record, [record], { store, workspaceRegistry }).ok, false)
  }
  space.businessRepos[0].owner.sessionId = 's-owner-alpha-new'
  // When neither owner candidate is in the business workspace, fail closed (never coordination main or initiator).
  space.businessRepos[0].owner.sessionId = null
  const noOwner = standaloneRecord({ repo: 'alpha' })
  noOwner.standalone.ownerSessionId = 's-owner-alpha-outside'
  assert.equal(resolveManagerSession(noOwner, [noOwner], { store, workspaceRegistry }).ok, false)

  // Never route a standalone record to a coordination-repo binding even if snapshot fields point there.
  const badRepo = standaloneRecord({ repo: 'alpha' })
  badRepo.standalone.workspaceId = 'ws-coord'
  assert.equal(resolveManagerSession(badRepo, [badRepo], { store, workspaceRegistry }).ok, false)
})

for (const duringLoad of [true, false]) {
  test('reminder service after owner reassignment never injects old owner and delivers once to new owner once bound in workspace, during load=' + duringLoad, async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-rem-owner-change-')))
    const space = makeSpace()
    space.businessRepos[0].owner.sessionId = 's-owner-alpha-old'
    const now = new Date().toISOString()
    const record = {
      ...standaloneRecord({ number: 25, repo: 'alpha', mainSessionId: 's-coord-main' }),
      url: 'https://github.com/acme-org/alpha/issues/25', issueState: 'OPEN', issueUpdatedAt: now,
      startIntent: { requested: true, requestedAt: now, sessionId: 's-origin-alpha' },
      activity: [{ type: 'start-requested', at: now, sessionId: 's-origin-alpha' }],
      createdAt: now, updatedAt: now,
    }
    record.standalone.ownerSessionId = 's-owner-alpha-old'
    const workspaceRows = {
      'ws-coord': { id: 'ws-coord', sessionIds: ['s-coord-main'] },
      'ws-alpha': { id: 'ws-alpha', sessionIds: ['s-owner-alpha-old', 's-origin-alpha'] },
    }
    const workspaceRegistry = { get: id => workspaceRows[id] ?? null, list: () => Object.values(workspaceRows) }
    const injectedBySession = { 's-owner-alpha-old': [], 's-owner-alpha-new': [], 's-coord-main': [] }
    const ctx = {
      get: name => ({
        agents: { get: () => null },
        sessionController: { resolveAgent: async id => {
          if (duringLoad) space.businessRepos[0].owner.sessionId = 's-owner-alpha-new'
          return { agent: { id, status: 'idle', inject: msg => injectedBySession[id].push(msg) } }
        }, events: async () => ({ records: [] }) },
        workspaceRegistry, logger: { warn: () => {} },
      })[name],
    }
    const service = createReminderService({
      ctx, stateDir: root, intakeStore: { listTakeovers: () => [record] }, executionStore: { list: () => [] },
      store: { getSpace: () => space },
    })
    t.after(() => { service.dispose(); fs.rmSync(root, { recursive: true, force: true }) })

    if (!duringLoad) space.businessRepos[0].owner.sessionId = 's-owner-alpha-new'
    await service.scan()
    assert.equal(injectedBySession['s-owner-alpha-old'].length, 0, 'reminder must not be injected to previous owner session')
    assert.equal(injectedBySession['s-coord-main'].length, 0)
    let ledger = JSON.parse(fs.readFileSync(path.join(root, 'reminders.json'), 'utf8'))
    const rows = Object.values(ledger.reminders).filter(row => row.issueKey === 'github.com/acme-org/alpha#25')
    assert.ok(rows.length > 0 && rows.every(row => row.status !== 'delivered'), 'no reminder delivered to old owner when current owner unavailable')

    // Once the current owner session joins the business workspace, the pending retry delivers to it (not the old owner).
    workspaceRows['ws-alpha'].sessionIds.push('s-owner-alpha-new')
    await service.scan()
    assert.equal(injectedBySession['s-owner-alpha-old'].length, 0, 'old owner never receives the reminder after new owner joins')
    assert.ok(injectedBySession['s-owner-alpha-new'].length > 0, 'current owner session receives the reminder')
  })
}
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function reminderNoticesOf(session) {
  const out = []
  for (const event of session?.events ?? []) {
    if (event.type !== 'agent/inbox/spliced') continue
    for (const message of event.data?.inserted ?? []) {
      if (message?.source?.kind !== 'hive-reminder') continue
      for (const block of message.content ?? []) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.startsWith('[HIVE-REMINDER] ')) {
          out.push(JSON.parse(block.text.slice('[HIVE-REMINDER] '.length)))
        }
      }
    }
  }
  return out
}

async function waitFor(condition, label, timeoutMs = 4000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`condition not reached: ${label}`)
}

async function setupApplyHarness(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-reminder-140-')))
  const disposers = []
  t.after(() => {
    for (const dispose of disposers.reverse()) { try { dispose() } catch { /* isolated cleanup */ } }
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

  const stateDir = path.join(root, 'state')
  const ghDir = path.join(root, 'gh-fixtures')
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(ghDir, { recursive: true })
  fs.mkdirSync(binDir, { recursive: true })
  const repoDirs = {}
  for (const name of ['coord', 'alpha', 'beta']) {
    const dir = path.join(root, name)
    repoDirs[name] = dir
    fs.mkdirSync(dir, { recursive: true })
    git(dir, ['init', '-b', 'dev'])
    git(dir, ['remote', 'add', 'origin', facts(dir, name).remote.url])
    git(dir, ['config', 'user.name', 'Hive Test'])
    git(dir, ['config', 'user.email', 'hive-test@example.invalid'])
    fs.writeFileSync(path.join(dir, 'README.md'), `${name}\n`)
    git(dir, ['add', 'README.md'])
    git(dir, ['commit', '-m', 'base'])
  }

  const ghScript = [
    "const fs = require('node:fs'); const path = require('node:path');",
    'const args = process.argv.slice(2);',
    "if (args[0] === 'issue' && args[1] === 'view') {",
    "  const ri = args.indexOf('--repo');",
    "  const repoArg = ri >= 0 ? args[ri + 1] : path.basename(process.cwd());",
    "  const repoName = repoArg.split('/').pop();",
    '  const file = path.join(process.env.FAKE_GH_DIR, repoName + "-" + String(args[2]) + ".json");',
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

  const setIssue = (repoName, number) => {
    const doc = {
      number, title: `${repoName} 独立单 ${number}`, body: '独立工单提醒归位验收。',
      state: 'OPEN', labels: [], url: `https://github.com/acme-org/${repoName}/issues/${number}`,
      author: { login: 'ghost233' }, updatedAt: '2026-12-25T10:00:00Z', closedAt: null,
      subIssues: { nodes: [], totalCount: 0 }, parent: null, blockedBy: { nodes: [], totalCount: 0 },
    }
    fs.writeFileSync(path.join(ghDir, `${repoName}-${number}.json`), JSON.stringify(doc))
  }
  setIssue('coord', 77)
  setIssue('alpha', 25)
  setIssue('beta', 25)
  setIssue('beta', 28)
  setIssue('alpha', 26)
  setIssue('alpha', 27)
  setIssue('beta', 26)

  const spacesFile = path.join(stateDir, 'spaces.json')
  const spaces = openHiveStore(spacesFile)
  const created = spaces.createSpace({ name: '提醒归位', multiRepoMode: true })
  spaces.enableMultiRepo({ spaceId: created.id, workspace: { id: 'ws-coord', title: 'coord', path: repoDirs.coord }, repoFacts: facts(repoDirs.coord, 'coord') })
  spaces.bindWorkspace({ spaceId: created.id, workspace: { id: 'ws-alpha', title: 'alpha', path: repoDirs.alpha }, repoFacts: facts(repoDirs.alpha, 'alpha') })
  spaces.bindWorkspace({ spaceId: created.id, workspace: { id: 'ws-beta', title: 'beta', path: repoDirs.beta }, repoFacts: facts(repoDirs.beta, 'beta') })
  spaces.setOwnerSession({ spaceId: created.id, workspaceId: 'ws-beta', sessionId: 'session-beta-owner' })

  const rows = new Map([
    ['ws-coord', { id: 'ws-coord', title: 'coord', path: repoDirs.coord, sessionIds: ['session-coord-main'] }],
    ['ws-alpha', { id: 'ws-alpha', title: 'alpha', path: repoDirs.alpha, sessionIds: ['session-origin-alpha'] }],
    ['ws-beta', { id: 'ws-beta', title: 'beta', path: repoDirs.beta, sessionIds: ['session-origin-beta', 'session-beta-owner'] }],
  ])
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const tools = new Map()
  const prompts = []
  const creates = []
  const injections = []
  const sessions = new Map()
  const sessionCwds = new Map()
  function addSession(id, cwd) {
    const events = []
    const live = {
      id, events,
      append(type, data) { const seq = events.length + 1; const event = { seq, type, data }; events.push(event); return event },
      snapshotEvents() { return events.slice() },
    }
    sessions.set(id, live); sessionCwds.set(id, cwd)
    return live
  }
  addSession('session-coord-main', repoDirs.coord)
  addSession('session-origin-alpha', repoDirs.alpha)
  addSession('session-origin-beta', repoDirs.beta)
  addSession('session-beta-owner', repoDirs.beta)
  function liveAgent(id) {
    const live = sessions.get(id)
    return {
      id, status: 'idle', session: { id, header: { id, cwd: sessionCwds.get(id) } },
      inject(message) {
        injections.push({ sessionId: id, message })
        live.append('agent/inbox/spliced', { inserted: [message] })
      },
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
      const live = sessions.get(request.sessionId)
      live?.append('user/message', { source: { rpcId: request.requestId }, message: { role: 'user', content: request.content } })
      return { accepted: true }
    },
    async resolveAgent(sessionId) { return sessions.has(sessionId) ? { agent: liveAgent(sessionId) } : null },
    async list() { return { items: [...sessions.keys()].map(sessionId => ({ sessionId, cwd: sessionCwds.get(sessionId), parentSessionId: null })) } },
    async events({ address }) { return { records: (sessions.get(address?.sessionId)?.events ?? []).map(event => ({ ...event })), hasMore: false } },
    async state({ sessionId }) { return { queue: [], running: false, pendingInput: false, sessionId } },
  }
  const noop = () => {}
  const workspaceRegistry = { get: id => rows.get(id), list: () => [...rows.values()] }
  const stubs = {
    tools: { register: def => tools.set(def.name, def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry, sessionController,
    workingDirectory: { get: session => sessionCwds.get(session.id) },
    sessions: { get: id => sessions.get(id) },
    agents: { get: id => sessions.has(id) ? liveAgent(id) : undefined },
    permissionPresets: { set: noop },
    llm: {}, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop, reflect: { provide: noop },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
    workspaceRegistry, sessionController, sessions: stubs.sessions, agents: stubs.agents,
    permissionPresets: stubs.permissionPresets, logger: stubs.logger, llm: stubs.llm,
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const { ciFollowUp, hiveRemote } = apply(ctx, { stateDir, capacityExecutionStore: executionStore })
  await waitForReconciliation(tools.get('hive_lifecycle'))
  await hiveRemote.changeScheduling('resume', await hiveRemote.schedulingStatus(), true)
  const tool = name => {
    const found = tools.get(name)
    if (!found) throw new Error(`tool not registered: ${name}`)
    return found
  }
  const timelineAgent = (id, cwd, text) => ({
    id, session: { id, header: { id, cwd }, readEvents: async () => [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
      { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
    ] },
  })
  const execOf = (id, cwd, text) => ({ agent: timelineAgent(id, cwd, text), signal: new AbortController().signal })
  const readLedger = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'reminders.json'), 'utf8'))
  return {
    tool, execOf, repoDirs, stateDir, sessions, rows, sessionCwds, addSession,
    injections, prompts, creates, executionStore, readLedger, ciFollowUp,
    entry: getHostEntry('dsh-ghost-hive'),
  }
}

async function setupChildProgress(t) {
  const { tool, execOf, repoDirs, stateDir, executionStore, ciFollowUp, sessionCwds } = await setupApplyHarness(t)
  const file = path.join(process.env.FAKE_GH_DIR, 'coord-77.json')
  const doc = JSON.parse(fs.readFileSync(file))
  doc.body = '- [ ] acme-org/alpha#25\n- [ ] acme-org/beta#25'
  fs.writeFileSync(file, JSON.stringify(doc))
  await tool('hive_takeover_issue').execute({ reference: 'acme-org/coord#77' }, execOf('session-coord-main', repoDirs.coord, '接管 acme-org/coord#77，立即开工'))
  const repoKey = 'github.com/acme-org/alpha', number = 25, issueKey = repoKey + '#25'
  const intake = openIntakeStore(path.join(stateDir, 'intakes.json')).getTakeover({ repoKey, number })
  assert.equal(intake?.role, 'child')
  const spaceId = intake.spaceId
  const checkout = path.join(stateDir, 'child-checkout')
  git(repoDirs.alpha, ['worktree', 'add', '--detach', checkout, 'HEAD'])
  const { record } = executionStore.acquireSeat({ space: { id: spaceId }, intake, slot: { status: 'granted', slotId: 'slot', issueKey, spaceId } })
  executionStore.update(record.id, row => Object.assign(row, { sessionId: 'worker', originalSessionId: 'worker', sessions: [{ sessionId: 'worker', replaces: null, reason: 'initial' }], worktreePath: checkout, status: 'active' }))
  sessionCwds.set('worker', checkout)
  const args = { reference: 'acme-org/alpha#25' }, query = tool('hive_query_issue_progress')
  const agent = execOf('worker', checkout, '查询本单')
  return { tool, execOf, repoDirs, stateDir, executionStore, ciFollowUp, sessionCwds, checkout, record, issueKey, spaceId, repoKey, number, args, query, agent }
}

test('iteration executor can read only its current worktree CI without logging a progress query', async t => {
  const { tool, execOf, repoDirs, stateDir, executionStore, ciFollowUp, sessionCwds, checkout, record, issueKey, spaceId, repoKey, number, args, query, agent } = await setupChildProgress(t)
  const before = fs.readFileSync(path.join(stateDir, 'intakes.json'))
  const read = async () => query.execute(args, agent)
  const empty = query.output.render(args, await read())[0].text
  assert.match(empty, /暂无.*CI.*无法确认执行 PR.*待核实.*仓库负责人/)
  assert.match(empty, /交付核档.*不用于查询子单 PR/)
  assert.doesNotMatch(empty, /PR #|未创建 PR/)
  const watch = { spaceId, repoKey, number, prNumber: 45, candidateSha: git(checkout, ['rev-parse', 'HEAD']), repoPath: checkout, requiredChecks: ['ci/source'] }
  ciFollowUp.registerCandidate(watch)
  ciFollowUp.observe({ ...watch, checks: [{ name: 'ci/source', candidateSha: watch.candidateSha, status: 'success' }] })
  const result = await read()
  assert.match(query.output.render(args, result)[0].text, /PR #45.*ci\/source.*success/)
  assert.equal(result.record, undefined)
  assert.equal(result.rework, undefined)
  assert.deepEqual(await query.execute({ reference: issueKey }, agent), result)
  await assert.rejects(query.execute({ reference: 'other.example/acme-org/alpha#25' }, agent))
  const wait = tool('hive_register_wait')
  const condition = '等待 PR #45 的 ci/source 检查'
  const pending = await wait.execute({ condition, issueKey }, agent)
  assert.equal(pending.wait.active, true, 'CI success alone cannot clear an executor wait')
  assert.equal(pending.ci?.candidateSha, watch.candidateSha)
  const rendered = wait.output.render({}, pending).map(block => block.text).join('\n')
  assert.match(rendered, /PR #45.*ci\/source.*success/)
  assert.match(rendered, /核实.*resolveRegisteredAt/)
  assert.ok(rendered.includes(pending.wait.registeredAt))
  const cleared = await wait.execute({ condition, issueKey, resolveRegisteredAt: pending.wait.registeredAt }, agent)
  assert.equal(cleared.wait.active, false)
  assert.equal(cleared.ci, undefined)
  git(checkout, ['commit', '--allow-empty', '-m', 'different candidate'])
  const stale = await wait.execute({ condition: '等待新提交的结果' }, agent)
  assert.equal(stale.ci?.state, 'stale')
  const previous = ciFollowUp.progressFor
  ciFollowUp.progressFor = () => { throw new Error('CI unavailable') }
  try {
    const repeated = await wait.execute({ condition: stale.wait.condition }, agent)
    assert.deepEqual(repeated.wait, stale.wait)
    assert.equal(repeated.ci, undefined)
  } finally { ciFollowUp.progressFor = previous }
  assert.doesNotMatch(wait.output.render({}, stale).map(b => b.text).join('\n'), /ci\/source.*success/)
  await assert.rejects(query.execute({ reference: 'acme-org/beta#25' }, agent), { code: 'SPACE_ACCESS_DENIED' })
  await assert.rejects(query.execute(args, execOf('other', checkout, '查询')), { code: 'SPACE_ACCESS_DENIED' })
  sessionCwds.set('worker', repoDirs.beta)
  await assert.rejects(read(), { code: 'SPACE_ACCESS_DENIED' })
  sessionCwds.set('worker', checkout)
  const side = execOf('worker', checkout, '查询')
  side.agent.session.header.origin = 'subagent'
  await assert.rejects(query.execute(args, side), { code: 'MAIN_SESSION_REQUIRED' })
  executionStore.releaseSeat(record.id, { reason: 'settled' })
  executionStore.update(record.id, row => { row.status = 'settled' })
  assert.equal((await read()).ci.prNumber, 45)
  executionStore.update(record.id, row => {
    row.sessions.push({ sessionId: 'replacement', replaces: 'worker', reason: 'handover' })
    row.sessionId = 'replacement'
  })
  await assert.rejects(read(), { code: 'SPACE_ACCESS_DENIED' })
  assert.deepEqual(fs.readFileSync(path.join(stateDir, 'intakes.json')), before)
})

test('manager progress shows registered wait and release without leaking condition or clearing it on read', async t => {
  const { tool, execOf, repoDirs, executionStore, record, issueKey, args, query, agent: worker } = await setupChildProgress(t)
  const actor = () => execOf('session-coord-main', repoDirs.coord, '查询 acme-org/alpha#25 进度')
  const wait = tool('hive_register_wait')
  const condition = 'private dependency detail'
  const pending = await wait.execute({ condition, issueKey }, worker)
  const view = async () => query.output.render(args, await query.execute(args, actor()))[0].text
  const active = await view()
  assert.match(active, /登记等待仍有效/)
  assert.ok(!active.includes(condition))
  assert.deepEqual(executionStore.getById(record.id).registeredWait, pending.wait)
  await wait.execute({ condition, issueKey, resolveRegisteredAt: pending.wait.registeredAt }, worker)
  assert.match(await view(), /登记等待已解除/)
})

test('progress exposes only the bound PR checks and distinguishes pending, failed, recovered and stale', async t => {
  const { tool, execOf, repoDirs, ciFollowUp } = await setupApplyHarness(t)
  const args = { reference: 'acme-org/alpha#25' }
  const actor = () => execOf('session-origin-alpha', repoDirs.alpha, '查询 acme-org/alpha#25 进度')
  const { record } = await tool('hive_takeover_issue').execute(args, execOf('session-origin-alpha', repoDirs.alpha, '接管 acme-org/alpha#25，立即开工'))
  const query = tool('hive_query_issue_progress')
  const read = async () => query.output.render(args, await query.execute(args, actor()))[0].text
  const watch = { spaceId: record.spaceId, repoKey: record.repoKey, number: 25, prNumber: 123, candidateSha: git(repoDirs.alpha, ['rev-parse', 'HEAD']),
    repoPath: repoDirs.alpha, requiredChecks: ['ci/source'] }
  ciFollowUp.registerCandidate({ ...watch, repoKey: 'github.com/acme-org/beta', prNumber: 444 })
  assert.doesNotMatch(await read(), /PR #444/)
  ciFollowUp.registerCandidate(watch)
  assert.match(await read(), /PR #123.*ci\/source.*pending/)
  const observe = status => ciFollowUp.observe({ ...watch, checks: [{ name: 'ci/source', candidateSha: watch.candidateSha, status }] })
  observe('failure')
  assert.match(await read(), /ci\/source.*failure/)
  observe('success')
  const passed = await read()
  assert.ok(passed.includes(watch.candidateSha))
  assert.match(passed, /ci\/source.*success/)
  assert.ok(!passed.includes(repoDirs.alpha))
  git(repoDirs.alpha, ['commit', '--allow-empty', '-m', 'new head'])
  assert.match(await read(), /候选已过期/)
  assert.doesNotMatch(await read(), /ci\/source.*success/)
})

test('progress on an unclaimed issue renders its reference without registering a takeover', async t => {
  const { tool, execOf, repoDirs, entry, prompts } = await setupApplyHarness(t)
  const query = tool('hive_query_issue_progress')
  const args = { reference: 'github.com/acme-org/coord#77' }
  const before = entry.intakeStore.listTakeovers()
  const value = await query.execute(args, execOf('session-coord-main', repoDirs.coord, '查询 acme-org/coord#77 进度'))
  assert.equal(value.found, false)
  assert.match(query.output.render(args, value)[0].text, /acme-org\/coord#77 尚未被 Hive 接管/)
  assert.deepEqual(entry.intakeStore.listTakeovers(), before)
  assert.equal(prompts.length, 0)
})

test('real apply: standalone reminders reach business owner sessions only, never coordinator or same-number sibling repo, without re-execution', async t => {
  const { tool, execOf, repoDirs, sessions, rows, prompts, creates, executionStore, injections, readLedger } = await setupApplyHarness(t)
  // 1. Coordination main session takes over a coordination issue with start intent first,
  // so record.mainSessionId on later standalone records snapshots 'session-coord-main'.
  const coordTake = await tool('hive_takeover_issue').execute(
    { reference: 'acme-org/coord#77' },
    execOf('session-coord-main', repoDirs.coord, '接管 acme-org/coord#77，立即开工'),
  )
  assert.equal(coordTake.created, true)

  // 2. Standalone issues on two different business repos sharing the SAME issue number 25.
  const alphaTake = await tool('hive_takeover_issue').execute(
    { reference: 'acme-org/alpha#25' },
    execOf('session-origin-alpha', repoDirs.alpha, '接管 acme-org/alpha#25，立即开工'),
  )
  const betaTake = await tool('hive_takeover_issue').execute(
    { reference: 'acme-org/beta#25' },
    execOf('session-origin-beta', repoDirs.beta, '接管 acme-org/beta#25，立即开工'),
  )
  assert.equal(alphaTake.record.standalone.kind, 'business-repo-standalone')
  assert.equal(betaTake.record.standalone.kind, 'business-repo-standalone')
  assert.equal(alphaTake.record.mainSessionId, 'session-coord-main', 'standalone record inherits coordination mainSessionId snapshot in current store')
  const alphaOwnerId = alphaTake.standaloneOwner.ownerSessionId
  assert.ok(alphaOwnerId, 'alpha standalone owner session provisioned')
  assert.equal(betaTake.standaloneOwner.ownerSessionId, 'session-beta-owner')

  await waitFor(() => {
    const ledger = readLedger()
    const rowsFor = key => Object.values(ledger.reminders).filter(row => row.issueKey === key && row.lane === 'major' && row.supervision !== true)
    return ['github.com/acme-org/coord#77', 'github.com/acme-org/alpha#25', 'github.com/acme-org/beta#25'].every(key => {
      const rows = rowsFor(key)
      return rows.length > 0 && rows.every(row => row.status === 'delivered' || row.status === 'unavailable')
    })
  }, 'standalone and coordination reminders reach a terminal ledger status')

  const ledger = readLedger()
  const alphaMajor = Object.values(ledger.reminders).filter(row => row.issueKey === 'github.com/acme-org/alpha#25' && row.lane === 'major' && row.supervision !== true)
  const betaMajor = Object.values(ledger.reminders).filter(row => row.issueKey === 'github.com/acme-org/beta#25' && row.lane === 'major' && row.supervision !== true)
  const coordMajor = Object.values(ledger.reminders).filter(row => row.issueKey === 'github.com/acme-org/coord#77' && row.lane === 'major' && row.supervision !== true)
  assert.ok(alphaMajor.length > 0 && alphaMajor.every(row => row.status === 'delivered' && row.sessionId === alphaOwnerId), `alpha reminders must all reach alpha owner, got ${JSON.stringify(alphaMajor.map(r => [r.status, r.sessionId, r.error]))}`)
  assert.ok(betaMajor.length > 0 && betaMajor.every(row => row.status === 'delivered' && row.sessionId === 'session-beta-owner'), `beta reminders must all reach beta owner, got ${JSON.stringify(betaMajor.map(r => [r.status, r.sessionId, r.error]))}`)
  assert.ok(coordMajor.length > 0 && coordMajor.every(row => row.status === 'delivered' && row.sessionId === 'session-coord-main'), 'coordination reminder still reaches coordination main session')

  const coordNotices = reminderNoticesOf(sessions.get('session-coord-main'))
  assert.equal(coordNotices.some(item => item.issueKey === 'github.com/acme-org/alpha#25' || item.issueKey === 'github.com/acme-org/beta#25'), false, 'coordination main must not receive standalone reminders')
  assert.ok(coordNotices.some(item => item.issueKey === 'github.com/acme-org/coord#77'))

  const alphaOwnerNotices = reminderNoticesOf(sessions.get(alphaOwnerId))
  assert.ok(alphaOwnerNotices.length > 0 && alphaOwnerNotices.every(item => item.issueKey === 'github.com/acme-org/alpha#25' && item.sessionId === alphaOwnerId), 'alpha owner receives alpha#25 reminders bound to its own sessionId')
  const betaOwnerNotices = reminderNoticesOf(sessions.get('session-beta-owner'))
  assert.ok(betaOwnerNotices.length > 0 && betaOwnerNotices.every(item => item.issueKey === 'github.com/acme-org/beta#25' && item.sessionId === 'session-beta-owner'), 'beta owner receives beta#25 reminders only')
  assert.equal(reminderNoticesOf(sessions.get('session-origin-alpha')).length, 0)
  assert.equal(reminderNoticesOf(sessions.get('session-origin-beta')).length, 0)

  // Reminders are non-waking notices: no extra prompt turns, no new sessions, no execution seats.
  const handoffPrompts = prompts.filter(p => typeof p.requestId === 'string' && p.requestId.startsWith('hive-standalone-owner-handoff-'))
  assert.equal(handoffPrompts.length, prompts.length, 'only standalone owner handoffs use prompt, reminders never prompt')
  assert.equal(creates.length, 1, 'only alpha owner session provisioned; beta reuses pre-bound owner')
  assert.equal(executionStore.list().length, 0, 'reminder delivery must not create execution or seat records')

  const injectionsAfterFirstDelivery = injections.length
  const attemptsBefore = Object.fromEntries(Object.values(ledger.reminders).map(row => [row.id, row.attempts]))
  for (let i = 0; i < 3; i++) {
    await tool('hive_query_issue_progress').execute({ reference: 'acme-org/alpha#25' }, execOf('session-origin-alpha', repoDirs.alpha, '查询 alpha#25 进度'))
    await tool('hive_query_issue_progress').execute({ reference: 'acme-org/beta#25' }, execOf('session-origin-beta', repoDirs.beta, '查询 beta#25 进度'))
  }
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(injections.length, injectionsAfterFirstDelivery, 'repeated store mutations and scans never re-send an already delivered reminder')
  const ledgerAfter = readLedger()
  for (const row of Object.values(ledgerAfter.reminders)) {
    if (attemptsBefore[row.id] !== undefined) assert.equal(row.attempts, attemptsBefore[row.id], 'retry attempts do not grow for delivered rows')
  }
  assert.equal(creates.length, 1)
  assert.equal(executionStore.list().length, 0)

  // 3. Fail closed when the business owner session is no longer in the business workspace:
  // never fall back to coordination main session or ordinary initiator.
  rows.get('ws-beta').sessionIds = rows.get('ws-beta').sessionIds.filter(id => id !== 'session-beta-owner')
  const beta28 = await tool('hive_takeover_issue').execute(
    { reference: 'acme-org/beta#28' },
    execOf('session-origin-beta', repoDirs.beta, '接管 acme-org/beta#28，立即开工'),
  )
  assert.equal(beta28.record.standalone.kind, 'business-repo-standalone')
  await waitFor(() => {
    const doc = readLedger()
    const rows28 = Object.values(doc.reminders).filter(row => row.issueKey === 'github.com/acme-org/beta#28' && row.lane === 'major' && row.supervision !== true)
    return rows28.length > 0 && rows28.some(row => row.status === 'unavailable')
  }, 'beta#28 reminder records unavailable when owner session outside business workspace')
  await new Promise(resolve => setTimeout(resolve, 120))
  const finalNotices = reminderNoticesOf(sessions.get('session-coord-main'))
  assert.equal(finalNotices.some(item => item.issueKey === 'github.com/acme-org/beta#28'), false)
  assert.equal(reminderNoticesOf(sessions.get('session-origin-beta')).some(item => item.issueKey === 'github.com/acme-org/beta#28'), false)
})

test('real apply: standalone reminders withheld while space paused/archived or Hive gate disabled, deliver once after resume', async t => {
  const { entry, tool, execOf, repoDirs, sessions, executionStore, creates, prompts, readLedger } = await setupApplyHarness(t)

  const a26 = await tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#26' }, execOf('session-origin-alpha', repoDirs.alpha, '接管 acme-org/alpha#26'))
  const b26 = await tool('hive_takeover_issue').execute({ reference: 'acme-org/beta#26' }, execOf('session-origin-beta', repoDirs.beta, '接管 acme-org/beta#26'))
  const alphaOwnerId = a26.standaloneOwner.ownerSessionId
  const betaOwnerId = b26.standaloneOwner.ownerSessionId
  const spaceId = a26.record.spaceId
  await entry.reminders.scan()

  const closeViaProgress = (number, repo, iso) => entry.intakeStore.recordProgressQuery({
    ref: { repoKey: 'github.com/acme-org/' + repo, number },
    sessionId: 'session-origin-alpha',
    issueSnapshot: { state: 'CLOSED', updatedAt: iso },
  })
  const ledgerFor = issueKey => Object.values(readLedger().reminders).filter(row => row.issueKey === issueKey)
  const shapeOf = rows => rows.map(r => [r.id, r.status, r.attempts]).sort()
  const noticesFor = (sessionId, issueKey) => reminderNoticesOf(sessions.get(sessionId)).filter(n => n.issueKey === issueKey)

  // A) Paused space: close alpha#26 while paused -> no inject, no new/sending seal, resume -> delivered and never re-sent.
  const rowsBeforePause = shapeOf(ledgerFor('github.com/acme-org/alpha#26'))
  entry.store.setSpaceLifecycle({ spaceId, state: 'paused', reason: '验证暂停提醒门禁' })
  assert.equal(entry.store.getSpace(spaceId).lifecycle.state, 'paused')
  closeViaProgress(26, 'alpha', '2026-12-26T12:00:00Z')
  await entry.reminders.scan()
  assert.equal(noticesFor(alphaOwnerId, 'github.com/acme-org/alpha#26').length, 0, 'paused space must not inject reminders to business owner')
  assert.deepEqual(shapeOf(ledgerFor('github.com/acme-org/alpha#26')), rowsBeforePause, 'paused space must not write sending seals or bump attempts')
  assert.equal(noticesFor('session-coord-main', 'github.com/acme-org/alpha#26').length, 0)

  entry.store.setSpaceLifecycle({ spaceId, state: 'active', reason: null })
  await entry.reminders.scan()
  const afterResumeCount = noticesFor(alphaOwnerId, 'github.com/acme-org/alpha#26').length
  assert.ok(afterResumeCount > 0, 'after resume the withheld reminder is delivered')
  assert.ok(ledgerFor('github.com/acme-org/alpha#26').some(row => row.status === 'delivered' && row.sessionId === alphaOwnerId))
  await entry.reminders.scan()
  assert.equal(noticesFor(alphaOwnerId, 'github.com/acme-org/alpha#26').length, afterResumeCount, 'repeat scans never re-send a delivered reminder')

  // B) Archived space: close beta#26 while archived -> withheld; restore active -> delivered once to beta owner.
  entry.store.setSpaceLifecycle({ spaceId, state: 'archived', reason: '验证归档提醒门禁' })
  assert.equal(entry.store.getSpace(spaceId).lifecycle.state, 'archived')
  closeViaProgress(26, 'beta', '2026-12-26T12:05:00Z')
  await entry.reminders.scan()
  assert.equal(noticesFor(betaOwnerId, 'github.com/acme-org/beta#26').length, 0, 'archived space must not inject reminders')
  assert.equal(ledgerFor('github.com/acme-org/beta#26').some(row => row.status === 'sending'), false, 'archived space must not write sending seals')

  entry.store.setSpaceLifecycle({ spaceId, state: 'active', reason: null })
  await entry.reminders.scan()
  const betaAfterResumeCount = noticesFor(betaOwnerId, 'github.com/acme-org/beta#26').length
  assert.ok(betaAfterResumeCount > 0, 'archived->active resume delivers withheld reminder')
  await entry.reminders.scan()
  assert.equal(noticesFor(betaOwnerId, 'github.com/acme-org/beta#26').length, betaAfterResumeCount)

  // C) Hive lifecycle gate disabled while space active: alpha#27 closed -> withheld; real resume -> delivered once.
  const a27 = await tool('hive_takeover_issue').execute({ reference: 'acme-org/alpha#27' }, execOf('session-origin-alpha', repoDirs.alpha, '接管 acme-org/alpha#27'))
  assert.equal(a27.record.standalone.kind, 'business-repo-standalone')
  await entry.reminders.scan()
  entry.lifecycle.beginDisable({ reason: '测试 Hive 停用门禁', inFlight: [] })
  assert.equal(entry.lifecycle.canAct(), false)
  closeViaProgress(27, 'alpha', '2026-12-26T12:10:00Z')
  await entry.reminders.scan()
  assert.equal(noticesFor(alphaOwnerId, 'github.com/acme-org/alpha#27').length, 0, 'lifecycle gate disabled must not inject reminders')
  assert.equal(ledgerFor('github.com/acme-org/alpha#27').some(row => row.status === 'sending'), false, 'disabled gate must not write sending seals')

  entry.lifecycle.recordReconciliation({ report: { entries: [] } })
  entry.lifecycle.manualResume({ note: '测试恢复 Hive' })
  assert.equal(entry.lifecycle.canAct(), true)
  await entry.reminders.scan()
  const gateAfterResumeCount = noticesFor(alphaOwnerId, 'github.com/acme-org/alpha#27').length
  assert.ok(gateAfterResumeCount > 0, 'after gate resume the withheld reminder is delivered')
  await entry.reminders.scan()
  assert.equal(noticesFor(alphaOwnerId, 'github.com/acme-org/alpha#27').length, gateAfterResumeCount)

  assert.equal(reminderNoticesOf(sessions.get('session-coord-main')).filter(n => n.issueKey !== 'github.com/acme-org/coord#77').length, 0)
  assert.equal(executionStore.list().length, 0, 'reminder delivery never creates execution seats')
  assert.ok(creates.length >= 1 && prompts.every(p => typeof p.requestId === 'string' && p.requestId.startsWith('hive-standalone-owner-handoff-')), 'reminders never prompt or create owner sessions beyond takeover')
})
