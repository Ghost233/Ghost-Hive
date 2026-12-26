// Ghost-Hive #184/#105/#106: discovery and takeover MUST enforce the user-owned
// 'discover' and 'takeover' action policies independently (four modes, forbidden
// first), jointly with per-repo discovery rules, across listening, auto takeover,
// manual explicit instructions, cross-batch expansion and visible tool entries.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { openStartAuthorizationStore } from '../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { executeTakeover, resumePendingExpansion } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { createDiscoveryService } from '../../plugin/dsh-ghost-hive/lib/discover/index.js'

const ALPHA_SHORT = 'acme-org/service-alpha'
const BETA_SHORT = 'acme-org/service-beta'
const ALPHA = 'github.com/' + ALPHA_SHORT
const BETA = 'github.com/' + BETA_SHORT

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeLocalGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-b', 'dev'])
  git(dir, ['config', 'user.name', 'Hive Policy Test'])
  git(dir, ['config', 'user.email', 'hive-policy@example.invalid'])
  fs.writeFileSync(path.join(dir, 'README.md'), 'fixture\n')
  git(dir, ['add', 'README.md'])
  git(dir, ['commit', '-m', 'fixture base'])
}

function makeFakeGh(dir) {
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  const log = path.join(dir, 'gh-calls.log')
  fs.writeFileSync(log, '')
  const script = [
    "#!/usr/bin/env node",
    "const fs = require('node:fs')",
    "const args = process.argv.slice(2)",
    "fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\\n')",
    "const scenario = JSON.parse(fs.readFileSync(process.env.FAKE_GH_SCENARIO, 'utf8'))",
    "if (args[0] === 'issue' && args[1] === 'view') {",
    "  const number = Number(args[2])",
    "  const repoIdx = args.indexOf('--repo')",
    "  const repoFull = String(args[repoIdx + 1] || '').replace(/^github\\.com\\//, '')",
    "  const item = (scenario[repoFull] || []).find(entry => entry.number === number)",
    "  if (!item) { process.stderr.write('issue not found'); process.exit(1) }",
    "  const labels = (item.labels || []).map(name => typeof name === 'string' ? { name } : name)",
    "  process.stdout.write(JSON.stringify({",
    "    number: item.number, title: item.title, body: item.body || '', state: String(item.state || 'OPEN').toUpperCase(),",
    "    stateReason: String(item.state).toLowerCase() === 'closed' ? 'COMPLETED' : null,",
    "    labels, url: item.html_url || ('https://github.com/' + repoFull + '/issues/' + number),",
    "    author: { login: (item.user && item.user.login) || item.author || 'unknown' },",
    "    createdAt: item.created_at || new Date().toISOString(), updatedAt: item.updated_at || new Date().toISOString(),",
    "    closedAt: String(item.state).toLowerCase() === 'closed' ? item.updated_at : null,",
    "    subIssues: [], parent: null, blockedBy: [], closedByPullRequestsReferences: [],",
    "  }))",
    "  process.exit(0)",
    "}",
    "if (args[0] !== 'api' || args[1] !== '--method' || args[2] !== 'GET') { process.stderr.write('unsupported mutation'); process.exit(2) }",
    "const endpoint = args[args.length - 1]",
    "const match = /^repos\\/([^/]+)\\/([^/]+)\\/issues\\?/.exec(endpoint)",
    "if (!match) { process.stderr.write('unsupported endpoint'); process.exit(2) }",
    "const repo = decodeURIComponent(match[1]) + '/' + decodeURIComponent(match[2])",
    "const params = new URLSearchParams(endpoint.split('?')[1] || '')",
    "const since = params.get('since')",
    "const perPage = Number(params.get('per_page') || '100')",
    "const all = scenario[repo] || []",
    "const filtered = since ? all.filter(item => Date.parse(item.updated_at) >= Date.parse(since)) : all",
    "const pages = []",
    "for (let i = 0; i < filtered.length; i += perPage) pages.push(filtered.slice(i, i + perPage))",
    "process.stdout.write(JSON.stringify(pages))",
  ].join('\n')
  fs.writeFileSync(path.join(bin, 'gh'), script, { mode: 0o755 })
  return { bin, log }
}

function restIssue(n, { author = 'alice', labels = ['bug'], state = 'OPEN', createdAt = '2026-01-01T00:00:00.000Z', body = '', title = null } = {}) {
  return {
    number: n, title: title ?? ('测试工单 ' + n), body, html_url: 'https://github.com/' + ALPHA_SHORT + '/issues/' + n,
    created_at: createdAt, updated_at: createdAt, state: state.toLowerCase(), user: { login: author },
    labels: labels.map(name => ({ name })),
  }
}

function execFor(sessionId, cwd, sessions) {
  return {
    agent: {
      session: {
        id: sessionId,
        header: { cwd, parentSession: null },
        readEvents: async () => sessions.get(sessionId) ?? [],
      },
    },
  }
}

function setUserTurn(sessions, sessionId, text, { completed = true, startTurn = 1, startSeq = 10, kind = 'user' } = {}) {
  const time = new Date().toISOString()
  const events = [
    { type: 'turn/start', seq: startSeq, time, data: { turn: startTurn } },
    { type: 'user/message', seq: startSeq + 1, time, data: { role: 'user', source: { kind }, turn: startTurn, content: [{ type: 'text', text }] } },
  ]
  if (completed) events.push({ type: 'turn/end', seq: startSeq + 2, time, data: { turn: startTurn, reason: { kind: 'completed' } } })
  sessions.set(sessionId, events)
}

async function bootPlugin(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-action-policy-')))
  const old = {
    PATH: process.env.PATH, FAKE_GH_SCENARIO: process.env.FAKE_GH_SCENARIO, FAKE_GH_LOG: process.env.FAKE_GH_LOG,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  }
  const disposers = []
  t.after(() => {
    for (const dispose of disposers.reverse()) { try { dispose() } catch { /* isolated cleanup */ } }
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  const emptyGitConfig = path.join(root, 'empty.gitconfig')
  fs.writeFileSync(emptyGitConfig, '')
  process.env.GIT_CONFIG_GLOBAL = emptyGitConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  const fake = makeFakeGh(root)
  const scenarioFile = path.join(root, 'scenario.json')
  fs.writeFileSync(scenarioFile, JSON.stringify({}))
  process.env.PATH = fake.bin + path.delimiter + old.PATH
  process.env.FAKE_GH_SCENARIO = scenarioFile
  process.env.FAKE_GH_LOG = fake.log

  const alphaDir = path.join(root, 'alpha')
  const betaDir = path.join(root, 'beta')
  makeLocalGitRepo(alphaDir)
  makeLocalGitRepo(betaDir)
  const workspaces = [
    { id: 'ws-alpha', title: 'service-alpha', path: alphaDir, sessionIds: ['session-main-alpha'] },
    { id: 'ws-beta', title: 'service-beta', path: betaDir, sessionIds: ['session-main-beta'] },
  ]
  const registry = { get: id => workspaces.find(ws => ws.id === id), list: () => workspaces }
  const sessions = new Map()
  const agents = new Map()
  const sessionController = {
    resolveAgent: async id => agents.get(id) ?? null,
    events: async ({ address }) => ({ records: sessions.get(address.sessionId) ?? [] }),
    state: async () => ({ cursor: 0, active: true, running: false, queue: [], pendingInput: [] }),
    list: async () => ({ items: [] }),
    prompt: async () => { throw new Error('policy tests must never prompt or dispatch') },
  }
  const captured = []
  const capturedCommands = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: registry, sessionController, sessions: {}, agents, permissionPresets: {}, llm: {},
    jobs: {}, subagents: {}, commands: { register: def => capturedCommands.push(def) },
    userQuestions: { ask: async request => ({ answers: [{ id: request.questions[0].id, selected: ['确认清除 Hive 数据'] }] }) },
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop, workspaceRegistry: registry,
    effect: factory => { const result = factory(); if (typeof result === 'function') disposers.push(result) },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const stateDir = path.join(root, 'state')
  const policyStore = openStartAuthorizationStore({ filePath: path.join(stateDir, 'start-authorization.json') })
  apply(ctx, { capacity: 0, stateDir, startAuthorizationStore: policyStore, startAuthorizationTimeoutMs: 50 })
  const host = getHostEntry('dsh-ghost-hive')
  const tool = name => captured.find(item => item.name === name)
  const command = name => capturedCommands.find(item => item.name === name)

  const alpha = host.store.createSpace({ name: 'Alpha 空间' })
  const repoFacts = (dir, owner, repo) => ({
    gitRoot: dir, repoName: repo,
    remote: { name: 'origin', url: 'https://github.com/' + owner + '/' + repo + '.git', host: 'github.com', owner, repo },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
  })
  host.store.bindWorkspace({ spaceId: alpha.id, workspace: workspaces[0], repoFacts: repoFacts(alphaDir, 'acme-org', 'service-alpha') })
  const beta = host.store.createSpace({ name: 'Beta 空间' })
  host.store.bindWorkspace({ spaceId: beta.id, workspace: workspaces[1], repoFacts: repoFacts(betaDir, 'acme-org', 'service-beta') })
  // Seed one main session per space so discovery.configure is authorized by the real service.
  const seedBaseline = (space, refKey, sessionId, title) => host.intakeStore.takeOver({
    space: host.store.getSpace(space.id), ref: parseIssueReference(refKey),
    issue: { number: Number(refKey.split('#')[1]), title, bodyExcerpt: '', bodyTruncated: false, state: 'OPEN', labels: ['bug'], url: 'https://github.com/' + refKey.split('#')[0] + '/issues/' + refKey.split('#')[1], author: 'alice', updatedAt: '2026-01-01T00:00:00.000Z' },
    sessionId, startRequested: false,
  })
  seedBaseline(alpha, ALPHA_SHORT + '#1', 'session-main-alpha', '基线已接管单')
  seedBaseline(beta, BETA_SHORT + '#2', 'session-main-beta', 'Beta 基线单')
  const writeScenario = data => fs.writeFileSync(scenarioFile, JSON.stringify(data))
  const ghCalls = () => fs.readFileSync(fake.log, 'utf8').split('\n').filter(Boolean)
  const clearGhLog = () => fs.writeFileSync(fake.log, '')
  return {
    root, host, policyStore, tool, command, alpha, beta, alphaDir, betaDir, sessions, writeScenario, ghCalls, clearGhLog,
    execAlpha: () => execFor('session-main-alpha', alphaDir, sessions),
    execBeta: () => execFor('session-main-beta', betaDir, sessions),
    intakeOf: (repoKey, number) => host.intakeStore.listTakeovers().find(r => r.repoKey === repoKey && Number(r.number) === number) ?? null,
  }
}

const FUTURE = '2099-01-01T00:00:00.000Z'

// Background managedPoll may poll seeded baseline intakes through the fake gh;
// assert specifically on DISCOVERY listings and target-issue reads.
function discoveryListCalls(p) {
  return p.ghCalls().map(line => JSON.parse(line)).filter(args => {
    if (args[0] !== 'api' || !args.includes('GET')) return false
    const endpoint = String(args[args.length - 1] ?? '')
    return /repos\/acme-org\/service-(alpha|beta)\/issues\?/.test(endpoint)
  })
}

function issueReadCalls(p, repoShort, number) {
  return p.ghCalls().map(line => JSON.parse(line)).filter(args => {
    const joined = args.join(' ')
    if (!joined.includes(repoShort)) return false
    if (args[0] === 'issue' && args[1] === 'view' && String(args[2]) === String(number)) return true
    return joined.includes('/issues/' + number)
  })
}

test('discover: forbidden/restricted discover never reads remote; per-repo rules and four-mode policy jointly authorize', async t => {
  const p = await bootPlugin(t)
  const rules = [{ id: 'bug-rule', creator: 'alice', includeLabels: ['bug'] }]
  await p.host.discovery.configure({ spaceId: p.alpha.id, repoKey: ALPHA_SHORT, mode: 'rules', rules, agent: p.execAlpha().agent })
  p.writeScenario({ [ALPHA_SHORT]: [restIssue(1, { author: 'alice', labels: ['bug'] })] })
  assert.equal((await p.host.discovery.tick()).taken, 0, 'baseline tick does not backfill stock')

  // New matching issue appears after the baseline.
  p.writeScenario({ [ALPHA_SHORT]: [restIssue(1, { author: 'alice', labels: ['bug'] }), restIssue(30, { author: 'alice', labels: ['bug'], createdAt: FUTURE })] })
  p.clearGhLog()
  p.policyStore.setForbidden({ scope: 'repo', id: ALPHA }, true, { action: 'discover' })
  p.policyStore.setMode({ scope: 'repo', id: ALPHA }, 'full', { action: 'takeover' })
  const forbiddenTick = await p.host.discovery.tick()
  assert.equal(forbiddenTick.taken, 0, 'forbidden discover must not take over')
  assert.equal(discoveryListCalls(p).length, 0, 'forbidden discover must not read remote (zero discovery listing calls)')
  assert.equal(p.intakeOf(ALPHA, 30), null)
  assert.equal(p.host.discovery.status().notices.some(n => n.repoKey === ALPHA && n.number === 30), false)

  // Explicit manual for discover: confirmation required, background listening must not read remote.
  p.policyStore.setForbidden({ scope: 'repo', id: ALPHA }, false, { action: 'discover' })
  p.policyStore.setMode({ scope: 'repo', id: ALPHA }, 'manual', { action: 'discover' })
  p.clearGhLog()
  assert.equal((await p.host.discovery.tick()).taken, 0)
  assert.equal(discoveryListCalls(p).length, 0, 'explicit manual discover must not read remote without per-action confirmation')
  assert.equal(p.intakeOf(ALPHA, 30), null)

  // Explicit allowlist miss for discover: still zero remote reads.
  p.policyStore.setMode({ scope: 'repo', id: ALPHA }, 'allowlist', { action: 'discover' })
  p.clearGhLog()
  assert.equal((await p.host.discovery.tick()).taken, 0)
  assert.equal(discoveryListCalls(p).length, 0, 'allowlist miss for discover must not read remote')

  // Allowlist hit for discover + rules mode + full takeover: remote read and takeover proceed together.
  p.policyStore.addAllow({ scope: 'repo', id: ALPHA }, ALPHA, { action: 'discover' })
  p.clearGhLog()
  const allowedTick = await p.host.discovery.tick()
  assert.equal(allowedTick.taken, 1, JSON.stringify(allowedTick.results))
  assert.ok(discoveryListCalls(p).length > 0, 'allowlisted discover reads remote')
  assert.ok(p.intakeOf(ALPHA, 30))
  // Never duplicates on the next tick.
  assert.equal((await p.host.discovery.tick()).taken, 0)
})

test('discover: model unavailable never reads remote; takeover forbidden blocks record creation while per-repo discover-only stays respected', async t => {
  const p = await bootPlugin(t)
  await p.host.discovery.configure({ spaceId: p.alpha.id, repoKey: ALPHA_SHORT, mode: 'discover-only', agent: p.execAlpha().agent })
  p.writeScenario({ [ALPHA_SHORT]: [restIssue(40, { author: 'alice', labels: ['bug'], createdAt: FUTURE })] })
  p.clearGhLog()
  // Explicit model mode with no usable model/selection: must fail closed (no remote read).
  p.policyStore.setMode({ scope: 'global', id: null }, 'model', { action: 'discover' })
  assert.equal((await p.host.discovery.tick()).taken, 0)
  assert.equal(discoveryListCalls(p).length, 0, 'model unavailable must not default-allow discover remote reads')
  assert.equal(p.host.discovery.status().notices.some(n => n.number === 40), false)

  // Full discover + full takeover cannot widen an explicit per-repo discover-only configuration.
  p.policyStore.setMode({ scope: 'global', id: null }, 'full', { action: 'discover' })
  p.policyStore.setMode({ scope: 'global', id: null }, 'full', { action: 'takeover' })
  p.clearGhLog()
  const noticeTick = await p.host.discovery.tick()
  assert.equal(noticeTick.taken, 0, 'discover-only config never auto-takes over even with takeover=full')
  assert.equal(p.intakeOf(ALPHA, 40), null)
  assert.equal(p.host.discovery.status().notices.some(n => n.number === 40), true)

  // Switch repo config to rules; forbid takeover action: discovery still reads remote but never produces a takeover record.
  await p.host.discovery.configure({ spaceId: p.alpha.id, repoKey: ALPHA_SHORT, mode: 'rules', rules: [{ id: 'bug-rule', creator: 'alice', includeLabels: ['bug'] }], agent: p.execAlpha().agent })
  p.writeScenario({ [ALPHA_SHORT]: [restIssue(1, { author: 'alice', labels: ['bug'] })] })
  assert.equal((await p.host.discovery.tick()).taken, 0)
  p.writeScenario({ [ALPHA_SHORT]: [restIssue(1, { author: 'alice', labels: ['bug'] }), restIssue(41, { author: 'alice', labels: ['bug'], createdAt: FUTURE })] })
  p.policyStore.setForbidden({ scope: 'repo', id: ALPHA }, true, { action: 'takeover' })
  p.clearGhLog()
  const forbiddenTakeover = await p.host.discovery.tick()
  assert.equal(forbiddenTakeover.taken, 0)
  assert.ok(discoveryListCalls(p).length > 0, 'discover action is still allowed; only takeover is forbidden')
  assert.equal(p.intakeOf(ALPHA, 41), null, 'forbidden takeover produces no takeover record')

  // Explicit takeover allowlist miss: still no takeover record.
  p.policyStore.setForbidden({ scope: 'repo', id: ALPHA }, false, { action: 'takeover' })
  p.policyStore.setMode({ scope: 'repo', id: ALPHA }, 'allowlist', { action: 'takeover' })
  assert.equal((await p.host.discovery.tick()).taken, 0)
  assert.equal(p.intakeOf(ALPHA, 41), null)

  // Explicit takeover model unavailable: no default allow.
  p.policyStore.setMode({ scope: 'repo', id: ALPHA }, 'model', { action: 'takeover' })
  assert.equal((await p.host.discovery.tick()).taken, 0)
  assert.equal(p.intakeOf(ALPHA, 41), null)

  // Allowlist hit for takeover while per-repo rule matches: takeover proceeds.
  p.policyStore.setMode({ scope: 'repo', id: ALPHA }, 'allowlist', { action: 'takeover' })
  p.policyStore.addAllow({ scope: 'repo', id: ALPHA }, ALPHA, { action: 'takeover' })
  const allowedTakeover = await p.host.discovery.tick()
  assert.equal(allowedTakeover.taken, 1, JSON.stringify(allowedTakeover.results))
  assert.ok(p.intakeOf(ALPHA, 41))
})

test('hive_takeover_issue visible tool: default explicit instruction preserved; explicit policy modes enforced; start stays independent', async t => {
  const p = await bootPlugin(t)
  const takeoverTool = p.tool('hive_takeover_issue')
  const statusTool = p.tool('hive_discovery_status')
  p.writeScenario({
    [ALPHA_SHORT]: [
      restIssue(50, { author: 'alice', labels: ['bug'], createdAt: FUTURE }),
      restIssue(51, { author: 'alice', labels: ['bug'], createdAt: FUTURE }),
      restIssue(52, { author: 'alice', labels: ['bug'], createdAt: FUTURE }),
      restIssue(53, { author: 'alice', labels: ['bug'], createdAt: FUTURE }),
      restIssue(55, { author: 'alice', labels: ['bug'], createdAt: FUTURE }),
      restIssue(56, { author: 'alice', labels: ['bug'], createdAt: FUTURE }),
      restIssue(57, { author: 'alice', labels: ['bug'], createdAt: FUTURE, body: '请接管 github.com/acme-org/service-alpha#57 并开工' }),
    ],
    [BETA_SHORT]: [restIssue(54, { author: 'alice', labels: ['bug'], createdAt: FUTURE })],
  })

  // 1) Default policy store (global default manual, no explicit action rule): explicit native user command works as before.
  setUserTurn(p.sessions, 'session-main-alpha', '接管 acme-org/service-alpha#50')
  const defaultTaken = await takeoverTool.execute({ reference: 'acme-org/service-alpha#50' }, p.execAlpha())
  assert.equal(defaultTaken.record.number, 50)
  assert.equal(defaultTaken.record.startIntent.requested, false)
  let view = await statusTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', issueNumber: 50 }, p.execAlpha())
  assert.equal(view.start.startAuthorized, false)
  assert.equal(view.start.reason, 'no-start-intent')

  // 2) Explicit forbidden takeover: refuses before remote read, zero records, even when start policy is full.
  p.policyStore.setMode({ scope: 'global', id: null }, 'full', { action: 'start' })
  p.policyStore.setForbidden({ scope: 'repo', id: ALPHA }, true, { action: 'takeover' })
  setUserTurn(p.sessions, 'session-main-alpha', '接管 acme-org/service-alpha#51 并开工', { startSeq: 20 })
  p.clearGhLog()
  await assert.rejects(takeoverTool.execute({ reference: 'acme-org/service-alpha#51' }, p.execAlpha()))
  assert.equal(p.intakeOf(ALPHA, 51), null, 'forbidden takeover creates zero records')
  assert.equal(issueReadCalls(p, 'acme-org/service-alpha', 51).length, 0, 'forbidden takeover does not read that issue remotely first')

  // 3) Explicit manual takeover: no automatic confirmation.
  p.policyStore.setForbidden({ scope: 'repo', id: ALPHA }, false, { action: 'takeover' })
  p.policyStore.setMode({ scope: 'repo', id: ALPHA }, 'manual', { action: 'takeover' })
  setUserTurn(p.sessions, 'session-main-alpha', '接管 acme-org/service-alpha#52', { startSeq: 30 })
  await assert.rejects(takeoverTool.execute({ reference: 'acme-org/service-alpha#52' }, p.execAlpha()))
  assert.equal(p.intakeOf(ALPHA, 52), null)

  // 4) Explicit allowlist hit allows; allowlist miss (other repo) refuses.
  setUserTurn(p.sessions, 'session-main-alpha', '接管 acme-org/service-alpha#53', { startSeq: 40 })
  p.policyStore.setMode({ scope: 'global', id: null }, 'allowlist', { action: 'takeover' })
  p.policyStore.addAllow({ scope: 'global', id: null }, ALPHA, { action: 'takeover' })
  p.policyStore.clearScope({ scope: 'repo', id: ALPHA }, { action: 'takeover' })
  const allowedTaken = await takeoverTool.execute({ reference: 'acme-org/service-alpha#53' }, p.execAlpha())
  assert.equal(allowedTaken.record.number, 53)
  setUserTurn(p.sessions, 'session-main-beta', '接管 acme-org/service-beta#54', { startSeq: 50 })
  await assert.rejects(takeoverTool.execute({ reference: 'acme-org/service-beta#54' }, p.execBeta()))
  assert.equal(p.intakeOf(BETA, 54), null, 'allowlist miss refuses takeover')

  // 5) Explicit model mode with unavailable model: refuses, never default-allows.
  p.policyStore.removeAllow({ scope: 'global', id: null }, ALPHA, { action: 'takeover' })
  p.policyStore.setMode({ scope: 'global', id: null }, 'model', { action: 'takeover' })
  setUserTurn(p.sessions, 'session-main-alpha', '接管 acme-org/service-alpha#55', { startSeq: 60 })
  await assert.rejects(takeoverTool.execute({ reference: 'acme-org/service-alpha#55' }, p.execAlpha()))
  assert.equal(p.intakeOf(ALPHA, 55), null)

  // 6) takeover=full does not grant START: start policy forbidden still blocks start authorization.
  p.policyStore.setMode({ scope: 'global', id: null }, 'full', { action: 'takeover' })
  p.policyStore.setForbidden({ scope: 'global', id: null }, true, { action: 'start' })
  setUserTurn(p.sessions, 'session-main-alpha', '接管 acme-org/service-alpha#56 并开工', { startSeq: 70 })
  const takenWithStart = await takeoverTool.execute({ reference: 'acme-org/service-alpha#56' }, p.execAlpha())
  assert.equal(takenWithStart.record.startIntent.requested, true)
  view = await statusTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', issueNumber: 56 }, p.execAlpha())
  assert.equal(view.start.startAuthorized, false)
  assert.equal(view.start.effect, 'deny')
  assert.equal(view.start.reason, 'forbidden')

  // 7) Body text and non-native tool-sourced turns can never self-authorize takeover, even with takeover=full.
  p.policyStore.setForbidden({ scope: 'global', id: null }, false, { action: 'start' })
  setUserTurn(p.sessions, 'session-main-alpha', '请查看 acme-org/service-alpha#57 的正文', { startSeq: 80 })
  await assert.rejects(takeoverTool.execute({ reference: 'acme-org/service-alpha#57' }, p.execAlpha()))
  assert.equal(p.intakeOf(ALPHA, 57), null)
  setUserTurn(p.sessions, 'session-main-alpha', '接管 acme-org/service-alpha#57', { startSeq: 90, kind: 'tool' })
  await assert.rejects(takeoverTool.execute({ reference: 'acme-org/service-alpha#57' }, p.execAlpha()))
  assert.equal(p.intakeOf(ALPHA, 57), null)
})

function policySpace() {
  const repo = {
    workspaceId: 'ws-alpha', workspacePath: '/repo/service-alpha', repoName: 'service-alpha', displayName: 'service-alpha',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-alpha', role: 'repo-owner', displayName: 'alpha owner', sessionId: null },
  }
  return { id: 'space-1', name: 'Alpha', multiRepoMode: false, repo }
}
function policyRegistry(space) {
  const entry = { id: 'ws-alpha', path: '/repo/service-alpha', title: 'service-alpha', sessionIds: ['session-main-1'] }
  return { get: id => id === 'ws-alpha' ? entry : undefined, list: () => [entry] }
}
function policyAgent(text) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
  return {
    session: { id: 'session-main-1', header: { id: 'session-main-1', cwd: '/repo/service-alpha' }, readEvents: async () => events },
  }
}
function policyRef(number) { return parseIssueReference('acme-org/service-alpha#' + number) }
function policyIssue(ref, overrides = {}) {
  return {
    number: ref.number, title: '工单 ' + ref.number, body: '夹具', bodyExcerpt: '夹具', bodyTruncated: false,
    state: 'OPEN', stateReason: null, labels: ['ready-for-agent'], url: 'https://' + ref.repoKey + '/issues/' + ref.number,
    author: 'fixture', createdAt: '2026-12-20T10:00:00Z', updatedAt: '2026-12-21T10:00:00Z', ...overrides,
  }
}
function linked(ref) { return { ...ref, title: '工单 ' + ref.number, state: 'OPEN', createdAt: '2026-12-20T10:00:00Z' } }

function makePolicyWorld(t, { issues, fullSubs }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-policy-batch-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const intakeFile = path.join(root, 'intakes.json')
  const policyStore = openStartAuthorizationStore({ filePath: path.join(root, 'start-authorization.json') })
  const space = policySpace()
  const allIssues = new Map(issues)
  for (const [key, value] of allIssues) allIssues.set(key, { ...value, key, repoKey: 'github.com/acme-org/service-alpha' })
  const applyFake = issue => {
    const full = fullSubs.get(issue.key)
    if (!full) return issue
    const first = full.slice(0, 1).map(linked)
    return { ...issue, subIssues: first, subIssuesTotal: full.length, subIssuesTruncated: full.length > first.length }
  }
  const state = { pageCalls: 0, onPage: null }
  const readers = () => {
    const readIssue = async ({ ref }) => {
      const issue = allIssues.get(ref.key)
      if (!issue) throw new Error('unexpected read ' + ref.key)
      return applyFake(issue)
    }
    const readSubIssuesPage = async ({ ref, after, first }) => {
      state.pageCalls += 1
      if (typeof state.onPage === 'function') await state.onPage({ call: state.pageCalls, ref })
      const all = fullSubs.get(ref.key) ?? []
      const start = after ? Number(after.replace('offset:', '')) : 0
      const slice = all.slice(start, start + first).map(linked)
      return {
        items: slice, totalCount: all.length, updatedAt: allIssues.get(ref.key)?.updatedAt ?? '2026-12-21T10:00:00Z',
        relationEvents: [], relationHistoryTruncated: false, relationHistoryComplete: true,
        pageInfo: { hasNextPage: start + slice.length < all.length, endCursor: 'offset:' + (start + slice.length) },
      }
    }
    return { readIssue, readSubIssuesPage }
  }
  const run = async (target, { canExpand, pageSize = 1, batchSize = 1, policyStore: storeOverride = policyStore, authorizeModel = null } = {}) => {
    const store = openIntakeStore(intakeFile)
    return executeTakeover({
      listSpaces: () => [space], workspaceRegistry: policyRegistry(space), intakeStore: store,
      ...readers(), agent: policyAgent('接管 ' + target.owner + '/' + target.repo + '#' + target.number + ' 并开工'),
      reference: target.owner + '/' + target.repo + '#' + target.number,
      expansionBatchSize: batchSize, expansionPageSize: pageSize, now: new Date('2026-12-25T12:00:00Z'),
      canExpand,
      policyStore: storeOverride, authorizeModel,
    })
  }
  const resume = async (target, { policyStore: storeOverride = policyStore, authorizeModel = null } = {}) => {
    const store = openIntakeStore(intakeFile)
    return resumePendingExpansion({
      intakeStore: store, listSpaces: () => [space], rootRecord: store.getTakeover(target), ...readers(),
      now: new Date('2026-12-25T12:00:00Z'), policyStore: storeOverride, authorizeModel,
    })
  }
  const store = () => openIntakeStore(intakeFile)
  return { policyStore, space, run, resume, store, state, allIssues }
}

test('disposal during model authorization cancels the pending read or takeover', async t => {
  const p = await bootPlugin(t)
  await p.host.discovery.configure({ spaceId: p.alpha.id, repoKey: ALPHA_SHORT, mode: 'rules', rules: [{ id: 'bug', creator: 'alice', includeLabels: ['bug'] }], agent: p.execAlpha().agent })
  p.writeScenario({ [ALPHA_SHORT]: [restIssue(1, { author: 'alice', labels: ['bug'] })] })
  await p.host.discovery.tick()
  for (const action of ['takeover', 'discover']) {
    for (const key of ['discover', 'takeover']) p.policyStore.setMode({ scope: 'global', id: null }, key === action ? 'model' : 'full', { action: key })
    let reads = 0, calls = 0
    const stop = async () => { calls++; service.dispose(); return { decision: 'allow', reason: 'fixture' } }
    const service = createDiscoveryService({
      stateDir: path.join(p.root, 'state'), store: p.host.store, intakeStore: p.host.intakeStore, policyStore: p.policyStore,
      workspaceRegistry: { get: () => undefined, list: () => [] }, authorizeDiscoverModel: stop, authorizeTakeoverModel: stop,
      adapter: { async listIssues() { reads++; return [{ number: 47, title: 'bug', author: 'alice', labels: ['bug'], state: 'OPEN', createdAt: FUTURE, updatedAt: FUTURE }] } },
    })
    t.after(() => service.dispose())
    const result = await service.tick()
    assert.equal(calls, 1, action)
    assert.equal(reads, action === 'discover' ? 0 : 1)
    assert.equal(result.taken, 0)
    assert.equal(p.intakeOf(ALPHA, 47), null)
  }
})

test('pausing during child authorization retains the last committed expansion checkpoint', async t => {
  const root = policyRef(800), kids = [801, 802, 803].map(policyRef)
  const world = makePolicyWorld(t, { issues: new Map([root, ...kids].map(r => [r.key, policyIssue(r)])), fullSubs: new Map([[root.key, kids]]) })
  world.policyStore.setMode({ scope: 'global', id: null }, 'model', { action: 'takeover' })
  let active = true
  await assert.rejects(world.run(root, { canExpand: () => active, authorizeModel: async input => {
    if (input.issueKey !== root.key) active = false
    return { decision: 'allow', reason: 'fixture' }
  } }), { code: 'EXPANSION_PAUSED' })
  assert.equal(active, false)
  assert.ok(world.store().listTakeovers().every(item => item.number === 800))
})

test('cross-batch expansion and resumePendingExpansion enforce takeover policy per issue and re-check after async model returns', async t => {
  const root100 = policyRef(100)
  const children = [101, 102, 103, 104].map(policyRef)
  const issues = new Map([[root100.key, policyIssue(root100, { title: '主单 100' })]])
  for (const child of children) issues.set(child.key, policyIssue(child))
  const world = makePolicyWorld(t, { issues, fullSubs: new Map([[root100.key, children]]) })

  // Allow only the explicitly named root and one specific child; other children must not be created.
  world.policyStore.setMode({ scope: 'global', id: null }, 'allowlist', { action: 'takeover' })
  world.policyStore.addAllow({ scope: 'global', id: null }, root100.key, { action: 'takeover' })
  world.policyStore.addAllow({ scope: 'global', id: null }, children[1].key, { action: 'takeover' })
  const partial = await world.run(root100, { pageSize: 1, batchSize: 1 })
  assert.ok(partial.record, 'root record exists')
  // Batch size 1 leaves later pages pending: continue cross-batch resumption until exhausted.
  for (let round = 0; round < 10; round++) {
    const next = await world.resume(root100)
    if (!next.found || next.exhausted) break
  }
  const owned = key => world.store().listTakeovers().some(record => record.repoKey + '#' + record.number === key)
  assert.equal(owned(root100.key), true)
  assert.equal(owned(children[1].key), true, 'allowlisted child included')
  for (const child of [children[0], children[2], children[3]]) {
    assert.equal(owned(child.key), false, 'non-allowlisted child must not produce a takeover record: ' + child.key)
  }

  // Mid-batch tightening: async authorization model returns allow but policy tightens during await -> write-time recheck blocks.
  const root200 = policyRef(200)
  const child201 = policyRef(201)
  const issues2 = new Map([[root200.key, policyIssue(root200)], [child201.key, policyIssue(child201)]])
  const world2 = makePolicyWorld(t, { issues: issues2, fullSubs: new Map([[root200.key, [child201]]]) })
  world2.policyStore.setMode({ scope: 'global', id: null }, 'full', { action: 'takeover' })
  world2.policyStore.setMode({ scope: 'global', id: null }, 'model', { action: 'takeover' })
  let modelCalls = 0
  const mutatingModel = async () => {
    modelCalls += 1
    world2.policyStore.setForbidden({ scope: 'repo', id: 'github.com/acme-org/service-alpha' }, true, { action: 'takeover' })
    return { decision: 'allow', reason: 'synthetic allow', provider: 'fake', model: 'fake' }
  }
  await assert.rejects(world2.run(root200, { pageSize: 1, batchSize: 1, authorizeModel: mutatingModel }))
  assert.ok(modelCalls >= 1, 'model was consulted for model mode')
  assert.equal(world2.store().listTakeovers().length, 0, 'forbidden after async model return writes zero records')

  // Tightening during an async expansion page read: root re-check before write refuses with zero records.
  const root250 = policyRef(250)
  const child251 = policyRef(251)
  const child252 = policyRef(252)
  const worldTighten = makePolicyWorld(t, {
    issues: new Map([[root250.key, policyIssue(root250)], [child251.key, policyIssue(child251)], [child252.key, policyIssue(child252)]]),
    fullSubs: new Map([[root250.key, [child251, child252]]]),
  })
  worldTighten.policyStore.setMode({ scope: 'global', id: null }, 'full', { action: 'takeover' })
  worldTighten.state.onPage = async () => {
    worldTighten.policyStore.setForbidden({ scope: 'repo', id: 'github.com/acme-org/service-alpha' }, true, { action: 'takeover' })
  }
  await assert.rejects(worldTighten.run(root250, { pageSize: 1, batchSize: 1 }))
  assert.equal(worldTighten.store().listTakeovers().length, 0, 'tightening during page read writes zero records')

  // resumePendingExpansion (cross-batch background continuation) obeys takeover policy too.
  const root300 = policyRef(300)
  const kids300 = [301, 302, 303, 304].map(policyRef)
  const issues3 = new Map([[root300.key, policyIssue(root300)]])
  for (const kid of kids300) issues3.set(kid.key, policyIssue(kid))
  const world3 = makePolicyWorld(t, { issues: issues3, fullSubs: new Map([[root300.key, kids300]]) })
  // Start with default policy; use a large page size to create a checkpoint but small batch to leave it truncated/pending.
  world3.policyStore.setMode({ scope: 'global', id: null }, 'full', { action: 'takeover' })
  const firstRun = await world3.run(root300, { pageSize: 1, batchSize: 1 })
  assert.ok(firstRun.record)
  const savedRoot = world3.store().getTakeover(root300)
  if (savedRoot?.plan?.expansionCheckpoint) {
    // Tighten takeover policy to forbid: resumed batches must not add new takeover records.
    const beforeResume = world3.store().listTakeovers().map(r => r.number).sort((a, b) => a - b)
    world3.policyStore.setForbidden({ scope: 'repo', id: 'github.com/acme-org/service-alpha' }, true, { action: 'takeover' })
    const resumedForbidden = await world3.resume(root300)
    assert.equal(world3.store().listTakeovers().some(r => r.number !== root300.number && !beforeResume.includes(r.number)), false,
      'resume after forbid creates no new takeover records')
    if (resumedForbidden?.found === false) assert.equal(resumedForbidden.skipped, 'takeover-policy-denied')

    // Relax to allowlist containing only kid 303 (root already owned): resume may only add kid 303, not other pending children.
    const remaining = kids300.filter(k => !beforeResume.includes(k.number))
    const targetKid = remaining[remaining.length - 1]
    world3.policyStore.setForbidden({ scope: 'repo', id: 'github.com/acme-org/service-alpha' }, false, { action: 'takeover' })
    world3.policyStore.setMode({ scope: 'repo', id: 'github.com/acme-org/service-alpha' }, 'allowlist', { action: 'takeover' })
    world3.policyStore.addAllow({ scope: 'repo', id: 'github.com/acme-org/service-alpha' }, root300.key, { action: 'takeover' })
    world3.policyStore.addAllow({ scope: 'repo', id: 'github.com/acme-org/service-alpha' }, targetKid.key, { action: 'takeover' })
    for (let round = 0; round < 10; round++) {
      const resumed = await world3.resume(root300)
      if (!resumed.found || resumed.exhausted) break
    }
    const after = world3.store().listTakeovers().map(r => r.number)
    assert.ok(after.includes(targetKid.number), 'allowlisted pending child included on resume')
    for (const kid of remaining.filter(k => k.key !== targetKid.key)) {
      assert.equal(after.includes(kid.number), false, 'non-allowlisted pending child excluded on resume: ' + kid.key)
    }
  } else {
    assert.fail('expected a pending expansion checkpoint to resume')
  }
})

test('#106 precedence: task forbid beats repo full; task full relaxes repo manual; task discover forbid skips only that issue', async t => {
  const p = await bootPlugin(t)
  const rules = [{ id: 'bug-rule', creator: 'alice', includeLabels: ['bug'] }]
  await p.host.discovery.configure({ spaceId: p.alpha.id, repoKey: ALPHA_SHORT, mode: 'rules', rules, agent: p.execAlpha().agent })
  p.writeScenario({ [ALPHA_SHORT]: [restIssue(1, { author: 'alice', labels: ['bug'] })] })
  assert.equal((await p.host.discovery.tick()).taken, 0)

  p.writeScenario({ [ALPHA_SHORT]: [
    restIssue(1, { author: 'alice', labels: ['bug'] }),
    restIssue(42, { author: 'alice', labels: ['bug'], createdAt: FUTURE }),
    restIssue(43, { author: 'alice', labels: ['bug'], createdAt: FUTURE }),
    restIssue(44, { author: 'alice', labels: ['bug'], createdAt: FUTURE }),
  ] })
  p.policyStore.setMode({ scope: 'repo', id: ALPHA }, 'full', { action: 'takeover' })
  p.policyStore.setForbidden({ scope: 'task', id: ALPHA + '#42' }, true, { action: 'takeover' })
  const tightened = await p.host.discovery.tick()
  assert.equal(tightened.taken, 2, JSON.stringify(tightened.results))
  assert.equal(p.intakeOf(ALPHA, 42), null, 'task forbid wins over repo full and matching rule')
  assert.ok(p.intakeOf(ALPHA, 43))
  assert.ok(p.intakeOf(ALPHA, 44))

  // Repo explicit manual tightens auto takeover; a task-level full rule relaxes only task #42.
  const scenario = JSON.parse(fs.readFileSync(path.join(p.root, 'scenario.json'), 'utf8'))
  scenario[ALPHA_SHORT].push(restIssue(45, { author: 'alice', labels: ['bug'], createdAt: FUTURE }))
  p.writeScenario(scenario)
  p.policyStore.setMode({ scope: 'repo', id: ALPHA }, 'manual', { action: 'takeover' })
  p.policyStore.setForbidden({ scope: 'task', id: ALPHA + '#42' }, false, { action: 'takeover' })
  p.policyStore.setMode({ scope: 'task', id: ALPHA + '#42' }, 'full', { action: 'takeover' })
  const relaxed = await p.host.discovery.tick()
  assert.equal(relaxed.taken, 1, JSON.stringify(relaxed.results))
  assert.ok(p.intakeOf(ALPHA, 42), 'task-level full locally relaxes repo manual')
  assert.equal(p.intakeOf(ALPHA, 45), null, 'other tasks stay under repo manual')

  // discover per-task forbid: repo-level discover still reads remote, but the forbidden task gets no notice.
  await p.host.discovery.configure({ spaceId: p.alpha.id, repoKey: ALPHA_SHORT, mode: 'discover-only', agent: p.execAlpha().agent })
  const scenario2 = JSON.parse(fs.readFileSync(path.join(p.root, 'scenario.json'), 'utf8'))
  scenario2[ALPHA_SHORT].push(restIssue(46, { author: 'alice', labels: ['bug'], createdAt: FUTURE }))
  p.writeScenario(scenario2)
  p.policyStore.setMode({ scope: 'global', id: null }, 'full', { action: 'discover' })
  p.policyStore.setForbidden({ scope: 'task', id: ALPHA + '#46' }, true, { action: 'discover' })
  p.clearGhLog()
  const discoverTight = await p.host.discovery.tick()
  assert.equal(discoverTight.taken, 0)
  assert.ok(discoveryListCalls(p).length > 0, 'repo-level discover remains allowed')
  assert.equal(p.host.discovery.status().notices.some(n => n.number === 46), false, 'task discover forbid suppresses that notice')

  p.policyStore.setForbidden({ scope: 'task', id: ALPHA + '#46' }, false, { action: 'discover' })
  await p.host.discovery.tick()
  assert.equal(p.host.discovery.status().notices.some(n => n.number === 46), true, 'lifting task forbid re-enables that notice')
  assert.equal(p.intakeOf(ALPHA, 46), null, 'discover-only still never takes over')
})

test('async remote read / model results: tightening before write blocks; model allow/deny/failure never default-allow', async t => {
  const p = await bootPlugin(t)
  const rules = [{ id: 'bug-rule', creator: 'alice', includeLabels: ['bug'] }]
  await p.host.discovery.configure({ spaceId: p.alpha.id, repoKey: ALPHA_SHORT, mode: 'rules', rules, agent: p.execAlpha().agent })
  p.writeScenario({ [ALPHA_SHORT]: [restIssue(1, { author: 'alice', labels: ['bug'] })] })
  assert.equal((await p.host.discovery.tick()).taken, 0)

  // Discovery remote read is allowed, but policy tightens during the async listIssues return: zero writes.
  p.policyStore.setMode({ scope: 'global', id: null }, 'full', { action: 'discover' })
  p.policyStore.setMode({ scope: 'global', id: null }, 'full', { action: 'takeover' })
  let listCalls = 0
  const normalized = item => ({
    number: item.number, title: item.title, body: item.body, url: item.html_url,
    state: item.state, createdAt: item.created_at, updatedAt: item.updated_at,
    author: item.user?.login ?? null, labels: (item.labels ?? []).map(label => typeof label === 'string' ? label : label.name),
  })
  const mutatingAdapter = {
    async listIssues() {
      listCalls += 1
      p.policyStore.setForbidden({ scope: 'repo', id: ALPHA }, true, { action: 'discover' })
      return [restIssue(1, { author: 'alice', labels: ['bug'] }), restIssue(47, { author: 'alice', labels: ['bug'], createdAt: FUTURE })].map(normalized)
    },
  }
  const rogue = createDiscoveryService({
    stateDir: path.join(p.root, 'state'), store: p.host.store, intakeStore: p.host.intakeStore,
    workspaceRegistry: { get: () => undefined, list: () => [] }, adapter: mutatingAdapter, policyStore: p.policyStore,
  })
  t.after(() => rogue.dispose())
  const afterTightening = await rogue.tick()
  assert.equal(listCalls, 1)
  assert.equal(afterTightening.taken, 0)
  assert.equal(p.intakeOf(ALPHA, 47), null)
  assert.equal(rogue.status().notices.some(n => n.number === 47), false, 'tightening during remote read must not write notices')

  // Positive model path for discover: allowlist miss consults model; explicit allow permits read + takeover.
  p.policyStore.setForbidden({ scope: 'repo', id: ALPHA }, false, { action: 'discover' })
  p.policyStore.setMode({ scope: 'global', id: null }, 'model', { action: 'discover' })
  let discoverModelCalls = 0
  const allowModelAdapter = {
    async listIssues() {
      return [restIssue(1, { author: 'alice', labels: ['bug'] }), restIssue(48, { author: 'alice', labels: ['bug'], createdAt: FUTURE })].map(normalized)
    },
  }
  const modelAllowed = createDiscoveryService({
    stateDir: path.join(p.root, 'state'), store: p.host.store, intakeStore: p.host.intakeStore,
    workspaceRegistry: { get: () => undefined, list: () => [] }, adapter: allowModelAdapter, policyStore: p.policyStore,
    authorizeDiscoverModel: async () => { discoverModelCalls += 1; return { decision: 'allow', reason: 'ok', provider: 'fake', model: 'fake' } },
  })
  t.after(() => modelAllowed.dispose())
  const modelTick = await modelAllowed.tick()
  assert.ok(discoverModelCalls >= 1)
  assert.equal(modelTick.taken, 1, JSON.stringify(modelTick.results))
  assert.ok(p.intakeOf(ALPHA, 48))

  // Direct executeTakeover model mode: deny / exception / allow.
  const rootDeny = policyRef(500)
  const worldDeny = makePolicyWorld(t, { issues: new Map([[rootDeny.key, policyIssue(rootDeny)]]), fullSubs: new Map() })
  worldDeny.policyStore.setMode({ scope: 'global', id: null }, 'model', { action: 'takeover' })
  await assert.rejects(worldDeny.run(rootDeny, { authorizeModel: async () => ({ decision: 'deny', reason: 'no' }) }))
  assert.equal(worldDeny.store().listTakeovers().length, 0, 'model deny writes zero records')

  const rootFail = policyRef(600)
  const worldFail = makePolicyWorld(t, { issues: new Map([[rootFail.key, policyIssue(rootFail)]]), fullSubs: new Map() })
  worldFail.policyStore.setMode({ scope: 'global', id: null }, 'model', { action: 'takeover' })
  await assert.rejects(worldFail.run(rootFail, { authorizeModel: async () => { throw new Error('synthetic model outage') } }))
  assert.equal(worldFail.store().listTakeovers().length, 0, 'model failure writes zero records')

  const rootAllow = policyRef(700)
  const worldAllow = makePolicyWorld(t, { issues: new Map([[rootAllow.key, policyIssue(rootAllow)]]), fullSubs: new Map() })
  worldAllow.policyStore.setMode({ scope: 'global', id: null }, 'model', { action: 'takeover' })
  const allowed = await worldAllow.run(rootAllow, { authorizeModel: async () => ({ decision: 'allow', reason: 'ok', provider: 'fake', model: 'fake' }) })
  assert.equal(allowed.record.number, 700)
  assert.ok(worldAllow.store().getTakeover(rootAllow))
})
