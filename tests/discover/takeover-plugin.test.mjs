// Isolated real-plugin acceptance for #105 (rules/all scoped takeover, START separation and real receipts).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SHORT_ALPHA = 'acme-org/service-alpha'
const SHORT_BETA = 'acme-org/service-beta'
const ALPHA = 'github.com/acme-org/service-alpha'

function makeFakeGh(dir) {
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  const log = path.join(dir, 'gh-calls.log')
  const script = [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    "fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(process.argv.slice(2)) + '\\n')",
    "const args = process.argv.slice(2)",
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
    "    updatedAt: item.updated_at || new Date().toISOString(), closedAt: String(item.state).toLowerCase() === 'closed' ? item.updated_at : null,",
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

function workspace(id, dir, sessionIds) { return { id, title: path.basename(dir), path: dir, sessionIds } }
function repoFacts(dir, owner, repo) {
  return {
    gitRoot: dir, repoName: repo,
    remote: { name: 'origin', url: `https://github.com/${owner}/${repo}.git`, host: 'github.com', owner, repo },
    devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
  }
}
function restIssue(n, { author = 'alice', labels = ['bug'], state = 'OPEN', createdAt = '2026-12-20T00:00:00.000Z', body = '' } = {}) {
  return {
    number: n, title: '测试工单 ' + n, body, html_url: `https://github.com/acme-org/service-alpha/issues/${n}`,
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
  return { userSeq: startSeq + 1, turnSeq: startSeq, turn: startTurn }
}

async function bootPlugin(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-105-plugin-'))
  const oldPath = process.env.PATH
  const oldScenario = process.env.FAKE_GH_SCENARIO
  const oldLog = process.env.FAKE_GH_LOG
  const emptyGitConfig = path.join(root, 'empty.gitconfig')
  fs.writeFileSync(emptyGitConfig, '')
  const oldGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const oldGitNoSystem = process.env.GIT_CONFIG_NOSYSTEM
  process.env.GIT_CONFIG_GLOBAL = emptyGitConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => {
    process.env.PATH = oldPath
    if (oldGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = oldGitGlobal
    if (oldGitNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = oldGitNoSystem
    if (oldScenario === undefined) delete process.env.FAKE_GH_SCENARIO; else process.env.FAKE_GH_SCENARIO = oldScenario
    if (oldLog === undefined) delete process.env.FAKE_GH_LOG; else process.env.FAKE_GH_LOG = oldLog
    fs.rmSync(root, { recursive: true, force: true })
  })
  const fake = makeFakeGh(root)
  const dshModules = '/Applications/Ghost DSH Station.app/Contents/Resources/node_modules'
  if (!fs.existsSync(path.join(dshModules, '@deepseek-ai', 'dsh-tools'))) { t.skip('local DSH tool package unavailable'); return null }
  const staged = path.join(root, 'staged')
  fs.cpSync(path.join(REPO, 'plugin/dsh-ghost-hive'), path.join(staged, 'plugin'), { recursive: true })
  fs.symlinkSync(dshModules, path.join(staged, 'node_modules'), 'dir')
  const { apply } = await import(pathToFileURL(path.join(staged, 'plugin/index.js')).href)
  const { getHostEntry } = await import(pathToFileURL(path.join(staged, 'plugin/lib/host-registry.js')).href)
  const scenarioFile = path.join(root, 'scenario.json')
  fs.writeFileSync(scenarioFile, JSON.stringify({}))
  process.env.PATH = fake.bin + path.delimiter + oldPath
  process.env.FAKE_GH_SCENARIO = scenarioFile
  process.env.FAKE_GH_LOG = fake.log

  const wsAlphaDir = path.join(root, 'alpha')
  const wsBetaDir = path.join(root, 'beta')
  fs.mkdirSync(wsAlphaDir, { recursive: true })
  fs.mkdirSync(wsBetaDir, { recursive: true })
  const workspaces = [
    workspace('ws-alpha', wsAlphaDir, ['session-main-alpha']),
    workspace('ws-beta', wsBetaDir, ['session-main-beta']),
  ]
  const registry = { get: id => workspaces.find(ws => ws.id === id), list: () => workspaces }
  const sessions = new Map()
  const agents = new Map()
  let promptCalls = 0
  const sessionController = {
    resolveAgent: async id => agents.get(id) ?? null,
    events: async ({ address }) => ({ records: sessions.get(address.sessionId) ?? [] }),
    state: async () => ({ cursor: 0, active: true, running: false, queue: [], pendingInput: [] }),
    list: async () => ({ items: [] }),
    prompt: async () => { promptCalls += 1; throw new Error('takeover must never prompt or dispatch by itself') },
  }
  const captured = []
  const capturedCommands = []
  const disposers = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: registry, sessionController, sessions: {}, agents, permissionPresets: {}, llm: {},
    jobs: {}, subagents: {}, commands: { register: def => capturedCommands.push(def) }, userQuestions: { ask: async request => ({ answers: [{ id: request.questions[0].id, selected: ['确认清除 Hive 数据'] }] }) },
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop, workspaceRegistry: registry, effect: factory => { const result = factory(); if (typeof result === 'function') disposers.push(result) },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  // Isolate the manually seeded receipt from automatic backfill.
  apply(ctx, { capacity: 0, stateDir: path.join(root, 'state') })
  t.after(() => { for (const dispose of disposers.reverse()) { try { dispose() } catch {} } })
  const host = getHostEntry('dsh-ghost-hive')
  const tool = name => captured.find(item => item.name === name)
  const command = name => capturedCommands.find(item => item.name === name)

  const alpha = host.store.createSpace({ name: 'Alpha 空间' })
  host.store.bindWorkspace({ spaceId: alpha.id, workspace: workspace('ws-alpha', wsAlphaDir, ['session-main-alpha']), repoFacts: repoFacts(wsAlphaDir, 'acme-org', 'service-alpha') })
  const beta = host.store.createSpace({ name: 'Beta 空间' })
  host.store.bindWorkspace({ spaceId: beta.id, workspace: workspace('ws-beta', wsBetaDir, ['session-main-beta']), repoFacts: repoFacts(wsBetaDir, 'acme-org', 'service-beta') })
  const { parseIssueReference } = await import(pathToFileURL(path.join(staged, 'plugin/lib/github-issue.js')).href)
  const seedBaseline = (space, refKey, sessionId, repoDirName, title) => host.intakeStore.takeOver({
    space: host.store.getSpace(space.id), ref: parseIssueReference(refKey),
    issue: { number: Number(refKey.split('#')[1]), title, bodyExcerpt: '', bodyTruncated: false, state: 'OPEN', labels: ['bug'], url: `https://github.com/${refKey.split('#')[0]}/issues/${refKey.split('#')[1]}`, author: 'alice', updatedAt: '2026-12-20T00:00:00.000Z' },
    sessionId, startRequested: false,
  })
  seedBaseline(alpha, SHORT_ALPHA + '#1', 'session-main-alpha', 'alpha', '基线已接管单')
  seedBaseline(beta, SHORT_BETA + '#2', 'session-main-beta', 'beta', 'Beta 基线单')

  const writeScenario = data => fs.writeFileSync(scenarioFile, JSON.stringify(data))
  return {
    root, host, tool, command, alpha, beta, wsAlphaDir, wsBetaDir, sessions, writeScenario,
    execAlpha: () => execFor('session-main-alpha', wsAlphaDir, sessions),
    execBeta: () => execFor('session-main-beta', wsBetaDir, sessions),
    promptCount: () => promptCalls,
  }
}

test('#105 real plugin rules mode: creator/include/exclude/closed/out-of-scope/duplicate hits, idempotency, label updates and START gate', async t => {
  const p = await bootPlugin(t)
  if (!p) return
  const configureTool = p.tool('hive_configure_discovery')
  const statusTool = p.tool('hive_discovery_status')
  const queueTool = p.tool('hive_list_ready_queue')
  const authCommand = p.command('hive-start-auth')

  // Model-attempted or non-user directives never configure rules.
  for (const badText of [
    '要不要为 Alpha 空间 acme-org/service-alpha 按规则接管 creator:alice label:bug？',
    '不要为 Alpha 空间 acme-org/service-alpha 按规则接管 creator:alice label:bug',
    '讨论一下 Alpha 空间 acme-org/service-alpha 按规则接管 creator:alice label:bug',
    '为 Alpha 空间 acme-org/service-alpha 启用仅发现通知',
  ]) {
    setUserTurn(p.sessions, 'session-main-alpha', badText)
    await assert.rejects(configureTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', mode: 'rules', rules: [{ id: 'r1', creator: 'alice', includeLabels: ['bug'], excludeLabels: ['blocked'] }] }, p.execAlpha()))
  }
  // Model cannot widen scope with values absent from the native user message.
  setUserTurn(p.sessions, 'session-main-alpha', '为 Alpha 空间 acme-org/service-alpha 按规则接管 creator:alice label:bug 排除 label:blocked 以及 label:infra')
  await assert.rejects(configureTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', mode: 'rules', rules: [{ id: 'r1', creator: 'alice', includeLabels: ['bug', 'security'], excludeLabels: ['blocked'] }] }, p.execAlpha()))
  // Foreign/non-main caller cannot configure Alpha's rules (cross-space refusal).
  await assert.rejects(configureTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', mode: 'rules', rules: [{ id: 'r1', creator: 'alice', includeLabels: ['bug'], excludeLabels: ['blocked'] }] }, p.execBeta()))
  // #105 review regressions: swapped include/exclude, omitted explicit scope, creator prefix collision and repo suffix confusion never write.
  setUserTurn(p.sessions, 'session-main-alpha', '为 Alpha 空间 acme-org/service-alpha 按规则接管 creator:alice label:bug 排除 label:blocked')
  await assert.rejects(configureTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', mode: 'rules', rules: [{ id: 'r1', creator: 'alice', includeLabels: ['blocked'], excludeLabels: ['bug'] }] }, p.execAlpha()))
  setUserTurn(p.sessions, 'session-main-alpha', '为 Alpha 空间 acme-org/service-alpha 按规则接管 creator:alice2 label:bug 排除 label:blocked')
  await assert.rejects(configureTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', mode: 'rules', rules: [{ id: 'r1', creator: 'alice', includeLabels: ['bug'], excludeLabels: ['blocked'] }] }, p.execAlpha()))
  setUserTurn(p.sessions, 'session-main-alpha', '为 Alpha 空间 acme-org/service-alpha-fork 按规则接管 creator:alice label:bug 排除 label:blocked')
  await assert.rejects(configureTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', mode: 'rules', rules: [{ id: 'r1', creator: 'alice', includeLabels: ['bug'], excludeLabels: ['blocked'] }] }, p.execAlpha()))
  setUserTurn(p.sessions, 'session-main-alpha', '为 Alpha 空间 acme-org/service-alpha 指定范围全部接管 label:hive-m2 排除 label:draft')
  await assert.rejects(configureTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', mode: 'all', scope: {} }, p.execAlpha()))
  await assert.rejects(configureTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', mode: 'all', scope: { includeLabels: ['hive-m2'] } }, p.execAlpha()))
  await assert.rejects(configureTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', mode: 'all', scope: { includeLabels: ['draft'], excludeLabels: ['hive-m2'] } }, p.execAlpha()))
  setUserTurn(p.sessions, 'session-main-alpha', '为 Alpha 空间 acme-org/service-alpha 按规则接管 creator:alice label:bug 排除 label:blocked 以及 label:infra')
  await assert.rejects(configureTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', mode: 'rules', rules: [{ id: 'bug-rule', creator: 'alice', includeLabels: ['bug'], excludeLabels: ['blocked'] }, { id: 'infra-rule', creator: 'alice', includeLabels: ['infra'] }] }, p.execAlpha()))
  assert.deepEqual(p.host.discovery.status().spaces, {})

  const rules = [
    { id: 'bug-rule', creator: 'alice', includeLabels: ['bug'], excludeLabels: ['blocked'] },
    { id: 'infra-rule', creator: 'alice', includeLabels: ['infra'] },
  ]
  setUserTurn(p.sessions, 'session-main-alpha', '为 Alpha 空间 acme-org/service-alpha 按规则接管 规则1 creator:alice label:bug 排除 label:blocked；规则2 creator:alice label:infra')
  const cfg = await configureTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', mode: 'rules', rules }, p.execAlpha())
  assert.equal(cfg.config.mode, 'rules')

  p.writeScenario({
    'acme-org/service-alpha': [
      restIssue(1, { author: 'alice', labels: ['bug'] }), // already taken by baseline: never re-taken by discovery
      restIssue(10, { author: 'alice', labels: ['chore'] }), // pre-existing before window: baseline stock
      restIssue(11, { author: 'alice', labels: ['bug', 'blocked'] }), // exclude label
      restIssue(12, { author: 'bob', labels: ['bug'] }), // wrong creator
      restIssue(13, { author: 'alice', labels: ['chore'] }), // wrong label
      restIssue(14, { author: 'alice', labels: ['bug'], state: 'CLOSED' }), // closed
      restIssue(16, { author: 'alice', labels: ['chore'] }), // matches r2 after label addition
      restIssue(17, { author: 'alice', labels: ['chore'] }), // matches r1 + r2 after label addition -> once
    ],
    'acme-org/service-beta': [restIssue(30, { author: 'alice', labels: ['bug'] })], // unconfigured repo: never touched
  })
  const baseTick = await p.host.discovery.tick()
  assert.equal(baseTick.taken, 0, '#152 first tick never backfills pre-existing matches')
  {
    const scen = JSON.parse(fs.readFileSync(process.env.FAKE_GH_SCENARIO, 'utf8'))
    const list = scen['acme-org/service-alpha']
    list.find(item => item.number === 10).labels = [{ name: 'chore' }, { name: 'bug' }]
    list.find(item => item.number === 16).labels = [{ name: 'chore' }, { name: 'infra' }]
    list.find(item => item.number === 17).labels = [{ name: 'chore' }, { name: 'bug' }, { name: 'infra' }]
    p.writeScenario(scen)
  }
  const first = await p.host.discovery.tick()
  assert.equal(first.taken, 3, JSON.stringify(first.results))
  const discoveryRecords = () => p.host.intakeStore.listTakeovers().filter(r => r.origin?.kind === 'discovery')
  assert.deepEqual(discoveryRecords().map(r => r.number).sort((a, b) => a - b), [10, 16, 17])
  for (const record of discoveryRecords()) {
    assert.equal(record.spaceId, p.alpha.id)
    assert.equal(record.origin.mode, 'rules')
    assert.equal(record.startIntent.requested, false)
    assert.ok(['bug-rule', 'infra-rule'].includes(record.origin.ruleId))
  }
  assert.equal(discoveryRecords().filter(r => r.number === 17).length, 1)
  assert.equal(p.host.intakeStore.listTakeovers().filter(r => r.repoKey === ALPHA && r.number === 1).length, 1)
  assert.equal(p.host.intakeStore.listTakeovers().some(r => r.repoKey === 'github.com/' + SHORT_BETA && r.number === 30), false)

  // Takeover without START intent never enters dispatchable, even after START policy is relaxed to full.
  let queue = await queueTool.execute({}, p.execAlpha())
  for (const n of [10, 16, 17]) {
    assert.ok(!queue.dispatchable.some(item => item.number === n))
  }
  // A ready explicit takeover without start intent lands in waitingAuthorization, never dispatchable.
  const scenarioWith18 = JSON.parse(fs.readFileSync(process.env.FAKE_GH_SCENARIO, 'utf8'))
  scenarioWith18['acme-org/service-alpha'].push(restIssue(18, { author: 'alice', labels: ['bug'], createdAt: '2026-12-26T00:00:00.000Z' }))
  p.writeScenario(scenarioWith18)
  setUserTurn(p.sessions, 'session-main-alpha', '接管 acme-org/service-alpha#18')
  await p.tool('hive_takeover_issue').execute({ reference: 'acme-org/service-alpha#18' }, p.execAlpha())
  const queuePlain = await queueTool.execute({}, p.execAlpha())
  assert.ok(queuePlain.waitingAuthorization.some(item => item.number === 18))
  assert.ok(!queuePlain.dispatchable.some(item => item.number === 18))
  let view = await statusTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', issueNumber: 10 }, p.execAlpha())
  assert.equal(view.start.startAuthorized, false)
  assert.equal(view.start.reason, 'no-start-intent')
  assert.equal(view.start.startIntentRequested, false)
  assert.equal(view.start.receipt.verified, false)
  const relaxed = await authCommand.handler({ rawInput: 'set task:github.com/acme-org/service-alpha#10 full' })
  assert.equal(relaxed.kind, 'success')
  view = await statusTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', issueNumber: 10 }, p.execAlpha())
  assert.equal(view.start.startAuthorized, false)
  assert.equal(view.start.reason, 'no-start-intent')
  queue = await queueTool.execute({}, p.execAlpha())
  assert.ok(!queue.dispatchable.some(item => item.number === 10))

  // Second tick: no duplicate takeover. Label removal/addition on open issues only takes newly-matching untaken ones.
  const second = await p.host.discovery.tick()
  assert.equal(second.taken, 0)
  const updatedScenario = JSON.parse(fs.readFileSync(process.env.FAKE_GH_SCENARIO, 'utf8'))
  updatedScenario['acme-org/service-alpha'].find(item => item.number === 11).labels = [{ name: 'bug' }] // removal-only never triggers
  updatedScenario['acme-org/service-alpha'].find(item => item.number === 13).labels = [{ name: 'chore' }, { name: 'infra' }] // new label trigger
  updatedScenario['acme-org/service-alpha'].find(item => item.number === 10).labels = [{ name: 'chore' }]
  p.writeScenario(updatedScenario)
  const third = await p.host.discovery.tick()
  assert.equal(third.taken, 1, JSON.stringify(third.results))
  assert.deepEqual(discoveryRecords().map(r => r.number).sort((a, b) => a - b), [10, 13, 16, 17])
  assert.equal(discoveryRecords().filter(r => r.number === 10).length, 1)
  assert.equal(p.promptCount(), 0)

  // Mode switch to explicit scoped-all: only scope labels (minus exclusions) and open, not-already-taken issues.
  setUserTurn(p.sessions, 'session-main-alpha', '为 Alpha 空间 acme-org/service-alpha 指定范围全部接管 label:hive-m2 排除 label:draft')
  const allCfg = await configureTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', mode: 'all', scope: { includeLabels: ['hive-m2'], excludeLabels: ['draft'] } }, p.execAlpha())
  assert.equal(allCfg.config.mode, 'all')
  p.writeScenario({
    'acme-org/service-alpha': [
      restIssue(20, { author: 'bob', labels: ['other'] }), // gains scope label after baseline -> taken
      restIssue(21, { author: 'alice', labels: ['hive-m2', 'draft'] }), // excluded label
      restIssue(22, { author: 'alice', labels: ['other'] }), // outside scope
      restIssue(23, { author: 'alice', labels: ['hive-m2'], state: 'CLOSED' }), // closed
      restIssue(16, { author: 'alice', labels: ['hive-m2'] }), // already taken by rules: not taken again
    ],
  })
  assert.equal((await p.host.discovery.tick()).taken, 0, 'switching to all mode baselines first')
  {
    const scen = JSON.parse(fs.readFileSync(process.env.FAKE_GH_SCENARIO, 'utf8'))
    scen['acme-org/service-alpha'].find(item => item.number === 20).labels = [{ name: 'other' }, { name: 'hive-m2' }]
    p.writeScenario(scen)
  }
  const allRun = await p.host.discovery.tick()
  assert.equal(allRun.taken, 1, JSON.stringify(allRun.results))
  const r20 = p.host.intakeStore.listTakeovers().find(r => r.repoKey === ALPHA && r.number === 20)
  assert.equal(r20.origin.kind, 'discovery')
  assert.equal(r20.origin.mode, 'all')
  assert.equal(r20.origin.matchedBy, 'scope-all')
  assert.equal(r20.startIntent.requested, false)
  assert.equal(p.host.intakeStore.listTakeovers().some(r => r.number === 21 || r.number === 22 || r.number === 23), false)
  assert.equal((await p.host.discovery.tick()).taken, 0)

  // mode=off stops all discovery takeover.
  setUserTurn(p.sessions, 'session-main-alpha', '关闭 Alpha 空间 acme-org/service-alpha 规则接管')
  const offCfg = await configureTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', mode: 'off' }, p.execAlpha())
  assert.equal(offCfg.config.mode, 'off')
  const beforeOff = p.host.intakeStore.listTakeovers().length
  await p.host.discovery.tick()
  assert.equal(p.host.intakeStore.listTakeovers().length, beforeOff)
  assert.equal(p.promptCount(), 0)
})

test('#105 real plugin explicit START: native source verification, pending/completed/revoke turns and verified real receipts', async t => {
  const p = await bootPlugin(t)
  if (!p) return
  const takeoverTool = p.tool('hive_takeover_issue')
  const statusTool = p.tool('hive_discovery_status')
  const queueTool = p.tool('hive_list_ready_queue')
  const authCommand = p.command('hive-start-auth')
  p.writeScenario({ 'acme-org/service-alpha': [restIssue(50, { author: 'alice', labels: ['bug'], createdAt: '2026-12-26T00:00:00.000Z' })] })

  // Non-native (tool/model-sourced) turn cannot call hive_takeover_issue.
  setUserTurn(p.sessions, 'session-main-alpha', '接管 acme-org/service-alpha#50 并开工', { kind: 'tool' })
  await assert.rejects(takeoverTool.execute({ reference: 'acme-org/service-alpha#50' }, p.execAlpha()))
  assert.equal(p.host.intakeStore.listTakeovers().some(r => r.repoKey === ALPHA && r.number === 50), false)

  // Real native user turn, still open: takeover succeeds and records startIntent bound to the native turn.
  setUserTurn(p.sessions, 'session-main-alpha', '接管 acme-org/service-alpha#50 并开工', { completed: false })
  const taken = await takeoverTool.execute({ reference: 'acme-org/service-alpha#50' }, p.execAlpha())
  assert.equal(taken.record.number, 50)
  assert.equal(taken.record.startIntent.requested, true)
  assert.equal(taken.record.startIntent.sessionId, 'session-main-alpha')
  assert.equal(taken.record.origin?.kind ?? null, null) // explicit takeover, not discovery origin

  assert.equal((await authCommand.handler({ rawInput: 'set task:github.com/acme-org/service-alpha#50 full' })).kind, 'success')
  let view = await statusTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', issueNumber: 50 }, p.execAlpha())
  assert.equal(view.start.effect, 'pending', 'open bound turn must stay pending: ' + JSON.stringify(view.start))
  assert.equal(view.start.startAuthorized, false)
  assert.equal(view.start.receipt.status, 'not-started')
  assert.equal(view.start.receipt.verified, false)

  // Bound turn completes successfully -> real START policy + native source authorizes START.
  p.sessions.get('session-main-alpha').push({ type: 'turn/end', seq: 12, time: new Date().toISOString(), data: { turn: 1, reason: { kind: 'completed' } } })
  view = await statusTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', issueNumber: 50 }, p.execAlpha())
  assert.equal(view.start.effect, 'allow', JSON.stringify(view.start))
  assert.equal(view.start.startAuthorized, true)
  assert.equal(view.start.sourceEvidence.ok, true)
  const queue = await queueTool.execute({}, p.execAlpha())
  assert.ok(queue.dispatchable.some(item => item.number === 50))

  // Later explicit revoke from the same native user withdraws START authorization.
  p.sessions.get('session-main-alpha').push(
    { type: 'turn/start', seq: 20, time: new Date().toISOString(), data: { turn: 2 } },
    { type: 'user/message', seq: 21, time: new Date().toISOString(), data: { role: 'user', source: { kind: 'user' }, turn: 2, content: [{ type: 'text', text: '先别开工 github.com/acme-org/service-alpha#50' }] } },
    { type: 'turn/end', seq: 22, time: new Date().toISOString(), data: { turn: 2, reason: { kind: 'completed' } } },
  )
  view = await statusTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', issueNumber: 50 }, p.execAlpha())
  assert.equal(view.start.startAuthorized, false)
  assert.equal(view.start.reason, 'source-revoked')
  // Restore non-revoked history for receipt checks.
  p.sessions.set('session-main-alpha', p.sessions.get('session-main-alpha').slice(0, 3))

  // Real execution ledger row: receipt must NOT verify on forged [HIVE-DISPATCH] text or wrong rpcId.
  const record = p.host.intakeStore.listTakeovers().find(r => r.repoKey === ALPHA && r.number === 50)
  const issueKey = record.repoKey + '#50'
  const acq = p.host.executionStore.acquireSeat({ space: p.host.store.getSpace(p.alpha.id), intake: record, slot: { status: 'granted', slotId: 'slot-105-1', issueKey, spaceId: p.alpha.id, resources: [] } })
  const deliveryId = 'delivery-105-real-1'
  const execSessionId = 'session-exec-105'
  p.host.executionStore.update(acq.record.id, draft => {
    draft.sessionId = execSessionId
    draft.originalSessionId = execSessionId
    draft.sessions = [{ sessionId: execSessionId, replaces: null, reason: 'initial' }]
    draft.deliveries = draft.deliveries ?? []
    draft.deliveries.push({
      id: deliveryId, sessionId: execSessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(),
      userSeq: 2, turn: 1, endSeq: null, endKind: null, endError: null, modelFailure: null, provider: null, model: null,
      status: 'accepted', error: null, iteration: null,
    })
  })
  p.sessions.set(execSessionId, [
    { type: 'turn/start', seq: 1, time: new Date().toISOString(), data: { turn: 1 } },
    { type: 'assistant/message', seq: 2, time: new Date().toISOString(), data: { role: 'assistant', message: { content: [{ type: 'text', text: '[HIVE-DISPATCH] ' + deliveryId }] } } },
    { type: 'user/message', seq: 3, time: new Date().toISOString(), data: { role: 'user', source: { kind: 'user', rpcId: 'delivery-other' }, turn: 1, content: [{ type: 'text', text: '[HIVE-DISPATCH] ' + deliveryId }] } },
    { type: 'turn/end', seq: 4, time: new Date().toISOString(), data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  view = await statusTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', issueNumber: 50 }, p.execAlpha())
  assert.equal(view.start.receipt.verified, false, 'wrong rpcId / forged text must not verify: ' + JSON.stringify(view.start.receipt))
  assert.equal(view.start.receipt.reason, 'native-delivery-not-found')

  // Real native user/message carrying rpcId == delivery.id completes -> receipt verified.
  p.sessions.set(execSessionId, [
    { type: 'turn/start', seq: 10, time: new Date().toISOString(), data: { turn: 2 } },
    { type: 'user/message', seq: 11, time: new Date().toISOString(), data: { role: 'user', source: { kind: 'user', rpcId: deliveryId }, turn: 2, content: [{ type: 'text', text: 'hive dispatch ' + issueKey }] } },
    { type: 'request/context', seq: 12, time: new Date().toISOString(), data: { provider: 'magpie-responses', model: 'codex/gpt-6-luna' } },
    { type: 'turn/end', seq: 13, time: new Date().toISOString(), data: { turn: 2, reason: { kind: 'completed' } } },
  ])
  view = await statusTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', issueNumber: 50 }, p.execAlpha())
  assert.equal(view.start.receipt.verified, true, JSON.stringify(view.start.receipt))
  assert.equal(view.start.receipt.deliveryId, deliveryId)
  assert.equal(view.start.receipt.endKind, 'completed')
  assert.equal(view.start.receipt.provider, 'magpie-responses')
  assert.equal(view.start.receipt.model, 'codex/gpt-6-luna')

  // Cross-space explicit status query with issueNumber from Beta's session is refused with zero start evidence.
  await assert.rejects(statusTool.execute({ spaceId: p.alpha.id, repoKey: 'acme-org/service-alpha', issueNumber: 50 }, p.execBeta()))
  assert.equal(p.promptCount(), 0)
})
