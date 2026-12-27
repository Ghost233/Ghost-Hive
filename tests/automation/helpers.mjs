import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { REF } from '../work-record/helpers.mjs'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})
export const { apply } = await import('../../plugin/dsh-ghost-hive/index.js')
export { REF }

export const FAKE_GH = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs')",
  'const stateFile = process.env.HIVE_FAKE_GH_STATE',
  "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
  "const cliArgs = process.argv.slice(2)",
  "state.calls = (state.calls || []).concat([cliArgs])",
  "if (cliArgs[0] !== 'api') { state.nonApiCalls = (state.nonApiCalls || []).concat([cliArgs]); fs.writeFileSync(stateFile, JSON.stringify(state)) }",
  'const args = process.argv.slice(2)',
  "const out = value => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value))",
  "if (args[0] === 'api' && args.includes('user')) { out(state.viewer + '\\n'); process.exit(0) }",
  "if (args[0] === 'api') {",
  "  const endpoint = String(args.find(value => value.startsWith('repos/')) ?? '')",
  "  const parts = endpoint.slice(6).split('/')",
  "  const slug = parts.slice(0, 2).join('/')",
  "  const tail = parts.slice(2).join('/')",
  '  const repo = state.repos[slug]',
  '  if (!repo) process.exit(4)',
  "  if (tail === '') { out(repo); process.exit(0) }",
  '  const eventsMatch = /^issues\\/(\\d+)\\/events(?:\\?.*)?$/.exec(tail)',
  '  if (eventsMatch) { out([[]]); process.exit(0) }',
  "  const match = /^issues\\/(\\d+)(\\/comments)?(?:\\?.*)?$/.exec(tail)",
  '  if (!match) process.exit(2)',
  '  const number = Number(match[1])',
  "  const key = 'github.com/' + slug + '#' + number",
  '  const issue = state.issues[key]',
  '  if (!issue) process.exit(4)',
  '  if (match[2]) {',
    "const query = tail.includes('?') ? new URLSearchParams(tail.slice(tail.indexOf('?') + 1)) : new URLSearchParams()",
    '    const perPage = Number(query.get(\'per_page\') || 30)',
    '    const all = issue.comments.map(c => {',
      "      const id = Number(String(c.url).split('#issuecomment-')[1])",
      "      return { id, url: 'https://api.github.com/repos/' + slug + '/issues/comments/' + id, html_url: c.url, user: c.author ? { login: c.author } : null, body: c.body, created_at: c.createdAt, updated_at: c.createdAt }",
    '    })',
    '    const pages = []',
    '    for (let offset = 0; offset < all.length; offset += perPage) pages.push(all.slice(offset, offset + perPage))',
    '    if (pages.length === 0) pages.push([])',
    '    out(pages)',
    '    process.exit(0)',
  '  }',
  "  out({ number, url: 'https://api.github.com/repos/' + slug + '/issues/' + number, html_url: issue.url, state: issue.state === 'CLOSED' ? 'closed' : 'open', title: issue.title, locked: false, body: issue.body, comments: issue.comments.length })",
  '  process.exit(0)',
  '}',
  "if (args[0] === 'issue' && args[1] === 'view') {",
  '  const number = Number(args[2])',
  "  const slug = String(args[args.indexOf('--repo') + 1]).replace(/^github\\.com\\//, '')",
  "  const issue = state.issues['github.com/' + slug + '#' + number]",
  '  if (!issue) process.exit(4)',
  "  out({ number, title: issue.title, body: issue.body, state: issue.state === 'CLOSED' ? 'CLOSED' : 'OPEN', labels: [], url: issue.url, author: { login: issue.author || 'bob' }, updatedAt: issue.updatedAt || '2026-12-25T08:00:00Z', closedAt: issue.closedAt || null, subIssues: { nodes: [], totalCount: 0 }, parent: null, blockedBy: { nodes: [], totalCount: 0 } })",
  '  process.exit(0)',
  '}',
  'process.exit(2)',
].join('\n')

export function setupFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-automation-'))
  const stateDir = path.join(root, 'state')
  const wsDir = path.join(root, 'repo')
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(wsDir, { recursive: true })
  fs.mkdirSync(binDir, { recursive: true })
  const ghPath = path.join(binDir, 'gh')
  fs.writeFileSync(ghPath, FAKE_GH, { mode: 0o755 })
  const ghStatePath = path.join(root, 'gh-state.json')
  const issueUrl = 'https://github.com/acme/example/issues/1'
  const ghState = {
    viewer: 'alice', nextId: 2000,
    repos: { 'acme/example': { full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } } },
    issues: {
      [REF.key]: {
        number: 1, url: issueUrl, title: '补查目标工单', author: 'bob', state: 'OPEN', body: '原单正文。', updatedAt: '2026-12-25T08:00:00Z', closedAt: null,
        comments: [{ id: 100, author: 'bob', body: '历史评论：首次启用前已存在。', url: issueUrl + '#issuecomment-100', createdAt: '2026-12-25T08:00:00Z' }],
      },
    },
  }
  fs.writeFileSync(ghStatePath, JSON.stringify(ghState, null, 2))
  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hive.createSpace({ name: '补查空间' })
  hive.bindWorkspace({
    spaceId: created.id,
    workspace: { id: 'ws-1', title: 'example', path: wsDir },
    repoFacts: { gitRoot: wsDir, repoName: 'example', remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' }, devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' }, account: { status: 'verified', login: 'alice', host: 'github.com' } },
  })
  hive.setManagerSession({ spaceId: created.id, sessionId: 'main-1' })
  const space = hive.getSpace(created.id)
  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  intakes.takeOver({ space, ref: parseIssueReference('acme/example#1'), issue: { url: issueUrl, title: '补查目标工单', state: 'OPEN', labels: [], body: '原单正文。', bodyTruncated: false, updatedAt: '2026-12-25T08:00:00Z' }, sessionId: 'main-1', startRequested: true })
  const workspaceRegistry = { get(id) { return id === 'ws-1' ? { id: 'ws-1', title: 'example', path: wsDir, sessionIds: ['main-1'] } : undefined }, list() { return [{ id: 'ws-1', title: 'example', path: wsDir, sessionIds: ['main-1'] }] } }
  return {
    root, stateDir, wsDir, binDir, ghPath, ghStatePath, spaceId: space.id, issueKey: REF.key, workspaceRegistry,
    addComment(id, body, createdAt = '2026-12-26T03:20:00.000Z', author = 'bob') {
      const state = JSON.parse(fs.readFileSync(ghStatePath, 'utf8'))
      state.issues[REF.key].comments.push({ id, author, body, url: issueUrl + '#issuecomment-' + id, createdAt })
      fs.writeFileSync(ghStatePath, JSON.stringify(state, null, 2))
    },
    setSpaceState(state, spaceId = space.id, handle = null) {
      const target = handle ?? openHiveStore(path.join(stateDir, 'spaces.json'))
      target.setSpaceLifecycle({ spaceId, state })
    },
    readJson(relative) { return JSON.parse(fs.readFileSync(path.join(stateDir, relative), 'utf8')) },
    cleanup() { fs.rmSync(root, { recursive: true, force: true }) },
  }
}

export function applyFakeGhEnv(fx) {
  const saved = {
    PATH: process.env.PATH,
    HIVE_FAKE_GH_STATE: process.env.HIVE_FAKE_GH_STATE,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM,
  }
  process.env.PATH = fx.binDir + path.delimiter + saved.PATH
  process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

// Shared durable native session log across simulated restarts of the same host.
export function createNativeHost() {
  const host = {
    recordsBySession: {},
    injected: [],
    prompts: [],
    agentStatus: {},
    failEventsRead: false,
    throwAfterInject: null,
    agents: new Map(),
  }
  const getAgent = sessionId => {
    if (!host.agents.has(sessionId)) {
      host.agents.set(sessionId, {
        id: sessionId,
        get status() { return host.agentStatus[sessionId] ?? 'idle' },
        inject(message) {
          ;(host.recordsBySession[sessionId] ??= []).push({ type: 'event', event: { type: 'agent/inbox/spliced', data: { inserted: [message] } } })
          host.injected.push({ sessionId, message })
          if (host.throwAfterInject) throw new Error(host.throwAfterInject)
        },
        prompt(...args) { host.prompts.push({ sessionId, args }) },
      })
    }
    return host.agents.get(sessionId)
  }
  host.sessionController = {
    events: async ({ address }) => {
      if (host.failEventsRead) throw new Error('session event log temporarily unreadable')
      return { records: structuredClone(host.recordsBySession[address.sessionId] ?? []) }
    },
    resolveAgent: async sessionId => ({ agent: getAgent(sessionId) }),
    prompt: async (args) => { host.prompts.push(args); throw new Error('prompt must never be used by automation notices') },
  }
  host.agentsRegistry = { get: sessionId => getAgent(sessionId) }
  host.noticeTexts = sessionId => (host.recordsBySession[sessionId] ?? [])
    .map(record => record.event?.data?.inserted ?? [])
    .flat()
    .map(message => message.content?.map(block => block.text ?? '').join('') ?? '')
  return host
}

export function bootPlugin(stateDir, config = {}, overrides = {}, nativeHost = createNativeHost()) {
  const captured = []
  const capturedCommands = []
  const effects = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: overrides.workspaceRegistry ?? {},
    sessionController: overrides.sessionController ?? nativeHost.sessionController,
    agents: overrides.agents ?? nativeHost.agentsRegistry,
    sessions: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: def => capturedCommands.push(def) }, userQuestions: overrides.userQuestions ?? {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop,
    emit: noop,
    effect: (factory, label) => {
      if (typeof factory !== 'function') return
      const result = factory()
      if (typeof result === 'function') effects.push({ label: label ?? '', dispose: result })
    },
    reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const mergedConfig = {
    stateDir,
    pollIntervalMs: 1_500_000,
    pollStartupDelayMs: 1_500_000,
    automationIntervalMs: 1_500_000,
    automationStartupDelayMs: 1_500_000,
    ...config,
  }
  if (overrides.capacityExecutionStore) mergedConfig.capacityExecutionStore = overrides.capacityExecutionStore
  const app = apply(ctx, mergedConfig)
  return {
    app,
    nativeHost,
    tool: name => captured.find(item => item.name === name),
    command: name => capturedCommands.find(item => item.name === name),
    gracefulDispose() { for (const entry of [...effects].reverse()) entry.dispose() },
    crashDispose() {
      for (const entry of [...effects].reverse()) {
        if (entry.label === 'dsh-ghost-hive.lifecycle-window') continue
        entry.dispose()
      }
    },
  }
}

export async function waitFor(condition, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.fail('条件在超时内未满足')
}
