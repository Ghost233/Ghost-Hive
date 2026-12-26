// Isolated real-plugin wiring acceptance for #103.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function makeFakeGh(dir) {
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  const log = path.join(dir, 'gh-calls.log')
  const script = [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    "fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(process.argv.slice(2)) + '\\n')",
    "const args = process.argv.slice(2)",
    "if (args[0] !== 'api' || args[1] !== '--method' || args[2] !== 'GET') { process.stderr.write('unsupported mutation'); process.exit(2) }",
    "const endpoint = args[args.length - 1]",
    "const match = /^repos\\/([^/]+)\\/([^/]+)\\/issues\\?/.exec(endpoint)",
    "if (!match) { process.stderr.write('unsupported endpoint'); process.exit(2) }",
    "const repo = decodeURIComponent(match[1]) + '/' + decodeURIComponent(match[2])",
    "const params = new URLSearchParams(endpoint.split('?')[1] || '')",
    "const since = params.get('since')",
    "const perPage = Number(params.get('per_page') || '100')",
    "const all = JSON.parse(fs.readFileSync(process.env.FAKE_GH_SCENARIO, 'utf8'))[repo] || []",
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
function issue(n, createdAt, title = '新单 ' + n) {
  return { number: n, title, html_url: `https://github.com/acme-org/service-alpha/issues/${n}`, created_at: createdAt, updated_at: createdAt, state: 'OPEN', user: { login: 'external' } }
}

test('real plugin: default OFF, explicit user tool enables, fake gh background tick injects once, inbox shows one row', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-103-plugin-'))
  const oldPath = process.env.PATH
  const oldScenario = process.env.FAKE_GH_SCENARIO
  const oldLog = process.env.FAKE_GH_LOG
  t.after(() => { process.env.PATH = oldPath; if (oldScenario === undefined) delete process.env.FAKE_GH_SCENARIO; else process.env.FAKE_GH_SCENARIO = oldScenario; if (oldLog === undefined) delete process.env.FAKE_GH_LOG; else process.env.FAKE_GH_LOG = oldLog; fs.rmSync(root, { recursive: true, force: true }) })
  const fake = makeFakeGh(root)
  const dshModules = '/Applications/Ghost DSH Station.app/Contents/Resources/node_modules'
  if (!fs.existsSync(path.join(dshModules, '@deepseek-ai', 'dsh-tools'))) { t.skip('local DSH tool package unavailable'); return }
  const staged = path.join(root, 'staged')
  fs.cpSync(path.join(REPO, 'plugin/dsh-ghost-hive'), path.join(staged, 'plugin'), { recursive: true })
  fs.symlinkSync(dshModules, path.join(staged, 'node_modules'), 'dir')
  const { apply } = await import(pathToFileURL(path.join(staged, 'plugin/index.js')).href)
  const { getHostEntry } = await import(pathToFileURL(path.join(staged, 'plugin/lib/host-registry.js')).href)
  const scenario = path.join(root, 'scenario.json')
  const t0 = Date.parse('2026-12-22T00:00:00Z')
  fs.writeFileSync(scenario, JSON.stringify({ 'acme-org/service-alpha': [issue(1, new Date(t0 - 60_000).toISOString())], 'acme-org/service-beta': [issue(2, new Date(t0 + 120_000).toISOString(), 'Beta 新单')] }))
  process.env.PATH = fake.bin + path.delimiter + oldPath
  process.env.FAKE_GH_SCENARIO = scenario
  process.env.FAKE_GH_LOG = fake.log

  const wsAlphaDir = path.join(root, 'alpha')
  const wsBetaDir = path.join(root, 'beta')
  const workspaces = [
    workspace('ws-alpha', wsAlphaDir, ['session-main-alpha']),
    workspace('ws-beta', wsBetaDir, ['session-main-beta']),
  ]
  const registry = { get: id => workspaces.find(ws => ws.id === id), list: () => workspaces }
  const injected = []
  const sessions = new Map()
  const agents = new Map()
  const sessionController = {
    resolveAgent: async id => agents.get(id) ?? null,
    events: async ({ address }) => ({ records: sessions.get(address.sessionId) ?? [] }),
    prompt: async () => { throw new Error('discovery must never prompt') },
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
  const stateDir = path.join(root, 'state')
  // The fixture counts only discovery API calls. Already-managed issue polling uses separate endpoints.
  apply(ctx, { stateDir, pollEnabled: false })
  t.after(() => { for (const dispose of disposers.reverse()) { try { dispose() } catch {} } })
  const host = getHostEntry('dsh-ghost-hive')
  const tool = name => captured.find(item => item.name === name)
  assert.ok(tool('hive_configure_discovery'))
  assert.ok(tool('hive_discovery_status'))

  const alpha = host.store.createSpace({ name: 'Alpha 空间' })
  host.store.bindWorkspace({ spaceId: alpha.id, workspace: workspace('ws-alpha', wsAlphaDir, ['session-main-alpha']), repoFacts: repoFacts(wsAlphaDir, 'acme-org', 'service-alpha') })
  const beta = host.store.createSpace({ name: 'Beta 空间' })
  host.store.bindWorkspace({ spaceId: beta.id, workspace: workspace('ws-beta', wsBetaDir, ['session-main-beta']), repoFacts: repoFacts(wsBetaDir, 'acme-org', 'service-beta') })
  const { parseIssueReference } = await import(pathToFileURL(path.join(staged, 'plugin/lib/github-issue.js')).href)
  host.intakeStore.takeOver({ space: host.store.getSpace(alpha.id), ref: parseIssueReference('acme-org/service-alpha#1'), issue: { number: 1, title: '旧单', bodyExcerpt: '已有', bodyTruncated: false, state: 'OPEN', labels: [], url: 'https://github.com/acme-org/service-alpha/issues/1', author: 'x', updatedAt: new Date(t0).toISOString() }, sessionId: 'session-main-alpha', startRequested: false })

  // Default OFF: the real background loop must not call gh or notify.
  const before = await host.discovery.tick()
  assert.equal(before.checked, 0)
  assert.equal(fs.existsSync(fake.log), false)
  assert.equal(injected.length, 0)
  assert.deepEqual(host.discovery.status().spaces, {})

  const userText = '为 Alpha 空间 的 acme-org/service-alpha 启用仅发现通知'
  const exec = { agent: { session: { id: 'session-main-alpha', header: { cwd: wsAlphaDir, parentSession: null }, readEvents: async () => [{ type: 'turn/start' }, { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }] } } }
  // A question or unbound repo is refused with zero writes.
  await assert.rejects(() => tool('hive_configure_discovery').execute({ spaceId: alpha.id, repoKey: 'acme-org/service-alpha', enabled: true }, { agent: { session: { ...exec.agent.session, readEvents: async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '要不要启用仅发现通知？' }] } }] } } }))
  await assert.rejects(() => tool('hive_configure_discovery').execute({ spaceId: alpha.id, repoKey: 'acme-org/service-beta', enabled: true }, exec))
  assert.deepEqual(host.discovery.status().spaces, {})

  const configured = await tool('hive_configure_discovery').execute({ spaceId: alpha.id, repoKey: 'acme-org/service-alpha', enabled: true }, exec)
  assert.equal(configured.config.enabled, true)
  assert.equal(configured.config.repoKey, 'github.com/acme-org/service-alpha')
  const statusView = await tool('hive_discovery_status').execute({ spaceId: alpha.id }, exec)
  assert.equal(statusView.status.spaces[alpha.id].repos['github.com/acme-org/service-alpha'].enabled, true)
  // Cross-space caller cannot read alpha's discovery settings.
  await assert.rejects(() => tool('hive_discovery_status').execute({ spaceId: alpha.id }, { agent: { session: { id: 'session-main-beta' } } }))

  // Old issue baseline only, then external new issue arrives.
  const baseline = await host.discovery.tick()
  assert.equal(baseline.checked, 1)
  assert.equal(baseline.delivered, 0)
  assert.equal(injected.length, 0)
  const fresh = issue(3, new Date(Date.now() + 1000).toISOString(), '外部新单 C')
  fs.writeFileSync(scenario, JSON.stringify({ 'acme-org/service-alpha': [issue(1, new Date(t0 - 60_000).toISOString()), fresh], 'acme-org/service-beta': [issue(2, new Date(Date.now() + 1000).toISOString(), 'Beta 新单')] }))
  const agent = { session: { id: 'session-main-alpha' }, status: 'idle', inject(message) { injected.push({ sessionId: 'session-main-alpha', message }); sessions.set('session-main-alpha', [{ type: 'event', event: { type: 'agent/inbox/spliced', data: { inserted: [message] } } }]) } }
  agents.set('session-main-alpha', agent)
  const result = await host.discovery.tick()
  assert.equal(result.delivered, 1)
  assert.equal(injected.length, 1)
  assert.equal(injected[0].sessionId, 'session-main-alpha')
  assert.match(injected[0].message.content[0].text, /^\[HIVE-DISCOVERY\] /)
  const calls = fs.readFileSync(fake.log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.ok(calls.length >= 2)
  assert.ok(calls.every(args => args[0] === 'api' && args[1] === '--method' && args[2] === 'GET' && args.includes('--paginate') && args.includes('--slurp') && /^repos\/acme-org\/service-alpha\/issues\?/.test(args[args.length - 1])), 'only the enabled alpha source is polled via paged read-only GET; beta/unopened source never enters alpha')
  assert.equal(host.intakeStore.listTakeovers().length, 1, 'discovery never creates a takeover')

  // Repeated delivery is deduped and visible exactly once in the same inbox.
  await host.discovery.tick()
  assert.equal(injected.length, 1)
  const inbox = host.hiveRemote.inbox()
  const rows = inbox.events.filter(event => event.type === 'discovered-issue')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].spaceId, alpha.id)
  assert.equal(rows[0].title, '外部新单 C')
  assert.equal(rows[0].evidence.noticeId, 'discovery:' + alpha.id + ':github.com/acme-org/service-alpha#3')

  // Explicit disable stops polling for that repo.
  const callCount = fs.readFileSync(fake.log, 'utf8').trim().split('\n').length
  const off = await tool('hive_configure_discovery').execute({ spaceId: alpha.id, repoKey: 'acme-org/service-alpha', enabled: false }, { agent: { session: { ...exec.agent.session, readEvents: async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '关闭 Alpha 空间 的 acme-org/service-alpha 仅发现通知' }] } }] } } })
  assert.equal(off.config.enabled, false)
  const stopped = await host.discovery.tick()
  assert.equal(stopped.checked, 0)
  assert.equal(fs.readFileSync(fake.log, 'utf8').trim().split('\n').length, callCount)

  // The real plugin clear-data command clears discovery config/notices too.
  const clearCommand = capturedCommands.find(command => command.name === 'hive-clear-data')
  assert.ok(clearCommand)
  const cleared = await clearCommand.handler({ rawInput: '', agent: { id: 'agent-clear' }, signal: new AbortController().signal })
  assert.equal(cleared.kind, 'success')
  assert.deepEqual(host.discovery.status(), { version: 1, spaces: {}, notices: [] })
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, 'discovery.json'), 'utf8')), { version: 1, spaces: {}, notices: [] })
})
