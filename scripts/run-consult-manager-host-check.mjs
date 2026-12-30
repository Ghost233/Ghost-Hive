#!/usr/bin/env node
// Isolated real-DSH-Host probe for Ghost-Hive #167. Starts the real Web Host with
// an isolated profile, registers the plugin through the Host's plugin entry, opens
// the manager through the production Remote facade, and drives mock ticket prompts
// against a loopback OpenAI-compatible stub. No GUI/browser, user profile, external
// network or remote writes; temporary data stays under os.tmpdir().
import { checkHandoff, handoffModel } from './fixtures/owner-async-host.mjs'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const HOST_REGISTRY_URL = pathToFileURL(path.join(PLUGIN_DIR, 'lib/host-registry.js')).href
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-consult-manager'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function parseArgs(argv) {
  const out = { keepTemp: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--keep-temp') out.keepTemp = true
    else if (argv[i] === '--async-owner') out.handoff = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  return out
}
async function run(file, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 180_000, ...options })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}
async function waitUntil(label, fn, timeoutMs = 60_000, intervalMs = 250) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value } catch (error) { last = error }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (last ? ': ' + last.message : ''))
}
function hashTree(root) {
  const entries = []
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      if (stat.isDirectory()) walk(full)
      else if (stat.isFile()) entries.push(path.relative(root, full) + '\0' + sha256File(full))
    }
  }
  walk(root)
  return sha256(entries.join('\n'))
}
function fingerprintHost() {
  const desktop = path.join(os.homedir(), '.dsh/profiles/desktop')
  return {
    dshPackage: hashTree(INSTALL_DIR),
    resourcesManifest: sha256File(path.join(RESOURCES, 'package.json')),
    desktopProfile: ['package.json', 'cordis.patch.yml', 'cordis.yml'].filter(file => fs.existsSync(path.join(desktop, file))).map(file => sha256File(path.join(desktop, file))),
  }
}
async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)) })
  })
}
async function startHost({ cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, 'host.log')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = '', exitInfo = null
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
  child.stdout.on('data', chunk => { out += chunk.toString(); fs.appendFileSync(logPath, chunk) })
  child.stderr.on('data', chunk => { err += chunk.toString(); fs.appendFileSync(logPath, chunk) })
  let url = null
  await waitUntil('host ready', async () => {
    if (exitInfo) throw new Error('host exited: ' + JSON.stringify(exitInfo) + '\n' + out + '\n' + err)
    const match = out.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (match) { url = match[1].trim(); return true }
    return false
  }, 60_000, 250)
  return { child, exit, getExit: () => exitInfo, url }
}
async function stopHost(host) {
  let result = host.getExit()
  if (!result) {
    host.child.kill('SIGTERM')
    result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
    if (result === 'timeout') { host.child.kill('SIGKILL'); result = await host.exit }
  }
  return result
}
const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => typeof part === 'string' ? part : part?.type === 'text' ? part.text ?? '' : '').join('') : ''
function parseEnvelope(text, marker) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.startsWith(marker + ' ')) continue
    try { const value = JSON.parse(line.slice(marker.length).trim()); if (value && typeof value === 'object' && !Array.isArray(value)) return value } catch { /* ignore */ }
  }
  return null
}
function collectText(value) {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(collectText)
  if (value && typeof value === 'object') return Object.entries(value).filter(([key]) => !['id', 'sessionId', 'workspaceId', 'requestId'].includes(key)).flatMap(([, inner]) => collectText(inner))
  return []
}
function startMock() {
  const state = { requests: 0, toolCalls: [], toolResults: [], acks: [], ownerReplies: [], sawGuidance: false }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) { res.writeHead(404).end('{}'); return }
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { res.writeHead(400).end('{}'); return }
      if (!Array.isArray(body.tools)) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'fixture-vlm', object: 'chat.completion', created: 1, model: 'mock', choices: [{ index: 0, message: { role: 'assistant', content: '{}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
        return
      }
      const messages = body.messages ?? []
      const users = messages.filter(m => m?.role === 'user').map(m => textOf(m.content))
      const combinedUsers = users.join('\n')
      if (combinedUsers.includes('默认先咨询负责人，也可只读核实源码') && combinedUsers.includes('简单非业务代码工作')) state.sawGuidance = true
      const latestUser = users.findLast(text => !text.includes('<system-reminder>')) ?? ''
      const justExecutedTool = messages.at(-1)?.role === 'tool'
      const lastToolText = justExecutedTool ? textOf(messages.at(-1)?.content) : ''
      state.requests += 1
      let response = null
      const tools = body.tools.map(t => t.function?.name)
      const handoff = handoffModel({ state, latestUser, messages, justExecutedTool, tools })
      if (handoff) response = handoff
      else if (justExecutedTool) {
        state.toolResults.push(lastToolText.slice(0, 1200))
        response = { text: 'HIVE-MGR-RESULT ' + (lastToolText.includes('TARGET_COORDINATION_REPOSITORY') || lastToolText.includes('协调仓') ? 'coordination-target-refused' : 'tool-completed') }
      } else {
        const reply = parseEnvelope(latestUser, '[HIVE-CONSULT-REPLY]')
        const request = users.map(text => parseEnvelope(text, '[HIVE-CONSULT-REQUEST]')).findLast(Boolean)
        if (latestUser.startsWith('[HIVE-CONSULT-REPLY]') || reply) {
          state.acks.push(reply)
          response = { text: 'HIVE-MGR-ACK ' + JSON.stringify({ consultId: reply?.consultId, replyId: reply?.replyId, question: reply?.question, answer: reply?.answer, toSessionId: reply?.toSessionId }) }
        } else if (/HIVE-MGR-(API|PROTO|COORD)/.test(latestUser)) {
          const marker = latestUser.match(/HIVE-MGR-(API|PROTO|COORD)/)[1]
          const spaceId = latestUser.match(/space=(space-[0-9a-f-]+)/)?.[1]
          const repository = latestUser.match(/repo=([^\s]+)/)?.[1]
          const ids = { API: 'manager-api-issue-167', PROTO: 'manager-proto-issue-167', COORD: 'manager-coord-issue-167' }
          const args = { spaceId, repository, consultId: ids[marker], question: marker === 'API' ? 'API 契约的兼容边界是什么？' : marker === 'PROTO' ? 'Proto 何时必须升级版本？' : '协调仓有可咨询负责人吗？', requesterLabel: '项目主管' }
          if (marker !== 'COORD') args.ticket = 'acme-org/' + (marker === 'API' ? 'API-Doc' : 'Proto') + '#167'
          state.toolCalls.push({ name: 'hive_consult_owner', args })
          response = { tool: { name: 'hive_consult_owner', arguments: args } }
        } else if (request) {
          const answer = request.repoName + ' 负责人答复[' + request.consultId + ']：已核对 ' + request.question
          state.ownerReplies.push({ consultId: request.consultId, repoName: request.repoName, fromSessionId: request.fromSessionId, ticket: request.ticket })
          response = { text: 'HIVE-REPLY ' + JSON.stringify({ consultId: request.consultId, answer }) }
        } else {
          response = { text: 'HIVE-MGR-IDLE no marker' }
        }
      }
      const base = { id: 'chatcmpl-hive-manager-' + state.requests, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model ?? 'mock-consult' }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const send = value => res.write('data: ' + JSON.stringify(value) + '\n\n')
      if (response.tool) {
        send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-' + crypto.randomUUID(), type: 'function', function: { name: response.tool.name, arguments: JSON.stringify(response.tool.arguments) } }] }, finish_reason: null }] })
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
      } else {
        send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: response.text }, finish_reason: null }] })
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }))
  })
}

function bridgeSource() {
  return [
    "import fs from 'node:fs'",
    "import crypto from 'node:crypto'",
    "export const name = 'hive-consult-manager-bridge'",
    "export const inject = ['sessionController', 'sessionPersistence', 'webServer', 'workspaceController', 'workspaceRegistry']",
    "const deadline = ms => AbortSignal.timeout(ms)",
    "const json = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)) }",
    "const readBody = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); const text = Buffer.concat(chunks).toString('utf8'); return text.trim() ? JSON.parse(text) : {} }",
    "async function entry() { const mod = await import(" + JSON.stringify(HOST_REGISTRY_URL) + "); const value = mod.getHostEntry('dsh-ghost-hive'); if (!value) throw new Error('production dsh-ghost-hive host entry unavailable'); return value }",
    "const directoryOf = (ctx, workspace) => workspace.defaultEnvironmentId === undefined ? workspace.path : ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)",
    "const findWorkspace = (ctx, id) => ctx.workspaceRegistry.list().find(item => item.id === id)",
    "const plain = (ctx, workspace) => ({ id: workspace.id, title: workspace.title, path: directoryOf(ctx, workspace) })",
    "const facts = (ctx, repoName, workspace) => ({ gitRoot: fs.realpathSync(directoryOf(ctx, workspace)), repoName, remote: { name: 'origin', url: 'https://github.com/acme-org/' + repoName + '.git', host: 'github.com', owner: 'acme-org', repo: repoName }, devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' }, account: { status: 'verified', login: 'fixture', host: 'github.com' } })",
    "export function apply(ctx) {",
    "  const unregister = ctx.webServer.register({",
    "    kind: 'prefix', path: '/hive-consult-check', handler: async (req, res) => {",
    "      try {",
    "        const url = new URL(req.url ?? '/', 'http://localhost')",
    "        const route = url.pathname.slice('/hive-consult-check'.length)",
    "        if (route === '/workspace' && req.method === 'POST') {",
    "          const body = await readBody(req); const value = await ctx.workspaceController.create({ path: body.path }); json(res, 200, { workspaceId: value.workspace?.workspaceId ?? value.workspaceId, value })",
    "        } else if (route === '/seed' && req.method === 'POST') {",
    "          const body = await readBody(req); const e = await entry(); const coord = findWorkspace(ctx, body.coordWsId); const api = findWorkspace(ctx, body.apiWsId); const proto = findWorkspace(ctx, body.protoWsId); if (!coord || !api || !proto) throw new Error('workspace registry missing seeded workspace');",
    "          const created = e.store.createSpace({ name: body.spaceName, multiRepoMode: true }); e.store.enableMultiRepo({ spaceId: created.id, workspace: plain(ctx, coord), repoFacts: facts(ctx, 'coord', coord) }); e.store.bindWorkspace({ spaceId: created.id, workspace: plain(ctx, api), repoFacts: facts(ctx, 'API-Doc', api) }); e.store.bindWorkspace({ spaceId: created.id, workspace: plain(ctx, proto), repoFacts: facts(ctx, 'Proto', proto) }); json(res, 200, { spaceId: created.id })",
    "        } else if (route === '/resume' && req.method === 'POST') {",
    "          const { hiveRemote } = await entry(); const s = await hiveRemote.schedulingStatus(); const result = s.phase === 'awaiting-manual-resume' ? await hiveRemote.changeScheduling('resume', s, true) : s; json(res, 200, { phase: result.phase })",
    "        } else if (route === '/manager' && req.method === 'POST') {",
    "          const body = await readBody(req); const e = await entry(); const value = await e.hiveRemote.managerChat(body.spaceId); json(res, 200, value)",
    "        } else if (route === '/create' && req.method === 'POST') {",
    "          const body = await readBody(req); const value = await ctx.sessionController.create({ workspaceId: body.workspaceId }, deadline(30000)); json(res, 200, { sessionId: value.sessionId ?? value.session?.id, value })",
    "        } else if (route === '/prompt' && req.method === 'POST') {",
    "          const body = await readBody(req); const value = await ctx.sessionController.prompt({ requestId: crypto.randomUUID(), sessionId: body.sessionId, mode: 'queue', content: [{ type: 'text', text: body.text }] }, deadline(30000)); await ctx.sessionPersistence.flush(); json(res, 200, { value })",
    "        } else if (route === '/wait' && req.method === 'POST') {",
    "          const body = await readBody(req); const timeoutMs = body.timeoutMs ?? 60000; const value = await ctx.sessionController.wait({ sessionId: body.sessionId, timeoutMs }, deadline(timeoutMs + 10000)); json(res, 200, { value })",
    "        } else if (route === '/page' && req.method === 'GET') {",
    "          const id = url.searchParams.get('sessionId'); const live = ctx.get('sessions')?.get(id) ?? ctx.sessions?.get(id); json(res, 200, { value: { events: live?.snapshotEvents?.() ?? [] } })",
    "        } else if (route === '/inspect' && req.method === 'POST') {",
    "          const body = await readBody(req); const e = await entry(); const space = e.store.getSpace(body.spaceId); const workspace = ctx.workspaceRegistry.get(space?.coordinationRepo?.workspaceId); const businessMembers = Object.fromEntries((space?.businessRepos ?? []).map(repo => [repo.workspaceId, ctx.workspaceRegistry.get(repo.workspaceId)?.sessionIds ?? []])); json(res, 200, { status: e.consult.getStatus(body.spaceId), space, coordMembers: workspace?.sessionIds ?? [], businessMembers, executions: e.executionStore.list(), worktrees: e.worktreeStore.list(), intakes: e.intakeStore.listTakeovers() })",
    "        } else { res.writeHead(404); res.end() }",
    "      } catch (error) { json(res, 500, { error: String(error?.stack ?? error) }) }",
    "    },",
    "  })",
    "  ctx.effect(() => () => { unregister?.() })",
    "}",
    ""
  ].join('\n')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join(os.tmpdir(), 'ghost-hive-consult-manager-host-' + runId)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const dirs = { coord: path.join(documents, 'coord'), api: path.join(documents, 'API-Doc'), proto: path.join(documents, 'Proto') }
  const binDir = path.join(temp, 'bin'), rawDir = path.join(temp, 'raw'), stateDir = path.join(temp, 'hive-state')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  for (const dir of [dshHome, userHome, documents, ...Object.values(dirs), binDir, rawDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  const env = { PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'), HOME: userHome, TMPDIR: '/tmp', LANG: 'en_US.UTF-8', DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir, DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE, DSH_TELEMETRY_MODE: 'DISABLED' }
  const checks = [], failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail: detail ?? null }); if (!pass) failures.push(id) }
  let host = null, mock = null, exitCode = 1, evidence
  try {
    const before = fingerprintHost()
    for (const dir of Object.values(dirs)) {
      await run('git', ['-C', dir, 'init', '-b', 'dev'], { env })
      fs.writeFileSync(path.join(dir, 'README.md'), '# isolated fixture\n')
      await run('git', ['-C', dir, 'config', 'user.name', 'Fixture'], { env })
      await run('git', ['-C', dir, 'config', 'user.email', 'fixture@example.invalid'], { env })
      await run('git', ['-C', dir, 'add', 'README.md'], { env })
      await run('git', ['-C', dir, 'commit', '-m', 'fixture'], { env })
    }
    fs.writeFileSync(path.join(binDir, 'gh'), ['#!/bin/sh', 'echo "$@" >> ' + JSON.stringify(ghLog), 'echo "unexpected gh call" >&2', 'exit 1', ''].join('\n'), { mode: 0o755 })
    const init = await run(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const bridgeDir = path.join(temp, 'hive-consult-manager-bridge')
    fs.mkdirSync(bridgeDir, { recursive: true })
    fs.writeFileSync(path.join(bridgeDir, 'package.json'), JSON.stringify({ name: 'hive-consult-manager-bridge', version: '1.0.0', type: 'module', main: 'index.js' }, null, 2) + '\n')
    fs.writeFileSync(path.join(bridgeDir, 'index.js'), bridgeSource())
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['hive-consult-manager-bridge'] = 'file:' + bridgeDir
    manifest.dsh.profile.bundles.push('@local/dsh-ghost-hive')
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(bridgeDir, path.join(profileDir, 'node_modules/hive-consult-manager-bridge'), 'dir')
    mock = await startMock()
    const quote = value => JSON.stringify(value)
    const overlayPath = path.join(temp, 'manager.overlay.yml')
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model', '  config:', '    provider: "hive-consult-manager-mock"', '    model: "mock-consult"',
      '- id: session-title-llm', '  disabled: true', '- id: session-log-deepseek', '  disabled: true',
      '- id: dsh-ghost-hive', '  config:', '    stateDir: ' + quote(stateDir),
      '- insert:',
      '    - id: hive-consult-manager-bridge', '      name: "hive-consult-manager-bridge"',
      '    - id: llm-pi-ai-hive-consult-manager-mock', '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"', '      config:',
      '        provider: "hive-consult-manager-mock"', '        displayName: "Hive Manager Consult Mock"', '        apiKeyEnv: "HIVE_MOCK_KEY"',
      '        api: "openai-completions"', '        baseURL: ' + quote('http://127.0.0.1:' + mock.port + '/v1'), '        models:',
      '          - id: "mock-consult"', '            name: "Mock Consult"', '            contextWindow: 200000', '            maxTokens: 2048', '            input: ["text"]', '            reasoningEfforts: false', ''
    ].join('\n'), { mode: 0o600 })
    const hostEnv = { ...env, HIVE_MOCK_KEY: 'isolated-fixture-key' }
    const port = await getFreePort()
    host = await startHost({ cwd: dirs.coord, overlayPath, port, hostEnv, rawDir })
    const hostToken = new URL(host.url).searchParams.get('token')
    const launch = await fetch('http://127.0.0.1:' + port + '/?token=' + encodeURIComponent(hostToken), { redirect: 'manual' })
    const cookie = (launch.headers.getSetCookie?.()[0] ?? launch.headers.get('set-cookie') ?? '').split(';')[0]
    const bridge = async (route, options = {}) => {
      const response = await fetch('http://127.0.0.1:' + port + '/hive-consult-check' + route, { method: options.method ?? 'GET', headers: { cookie, ...(options.body ? { 'content-type': 'application/json' } : {}) }, body: options.body ? JSON.stringify(options.body) : undefined })
      const text = await response.text()
      if (!response.ok) throw new Error('bridge ' + route + ' failed: ' + text)
      return JSON.parse(text)
    }
    const coordWsId = (await bridge('/workspace', { method: 'POST', body: { path: dirs.coord } })).workspaceId
    const apiWsId = (await bridge('/workspace', { method: 'POST', body: { path: dirs.api } })).workspaceId
    const protoWsId = (await bridge('/workspace', { method: 'POST', body: { path: dirs.proto } })).workspaceId
    const seeded = await bridge('/seed', { method: 'POST', body: { spaceName: '隔离咨询空间', coordWsId, apiWsId, protoWsId } })
    const spaceId = seeded.spaceId
    await waitUntil('resume isolated manager', async () => (await bridge('/resume', { method: 'POST' })).phase === 'active', 12000)
    const opened = await bridge('/manager', { method: 'POST', body: { spaceId } })
    const managerId = opened.sessionId
    check('H01', '隔离 DSH Web Host 以真实插件与 Remote 注册入口启动主管会话', Boolean(host.url) && Boolean(spaceId) && Boolean(managerId), { port, spaceId, managerId })
    const pageText = async sessionId => collectText((await bridge('/page?sessionId=' + encodeURIComponent(sessionId))).value).join('\n')
    const inspect = () => bridge('/inspect', { method: 'POST', body: { spaceId } })
    const prompt = text => bridge('/prompt', { method: 'POST', body: { sessionId: managerId, text } })
    const apiPrompt = 'HIVE-MGR-API space=' + spaceId + ' repo=acme-org/API-Doc'
    await prompt(apiPrompt)
    await waitUntil('manager api ack', () => mock.state.acks.some(ack => ack?.consultId === 'manager-api-issue-167'), 60_000, 250)
    await waitUntil('manager api page', async () => (await pageText(managerId)).includes('manager-api-issue-167'), 30_000, 250)
    const afterApi = await inspect()
    const apiConsult = afterApi.status.consults.find(item => item.consultId === 'manager-api-issue-167')
    const apiReply = afterApi.status.replies.find(item => item.consultId === 'manager-api-issue-167')
    const apiAck = mock.state.acks.find(ack => ack?.consultId === 'manager-api-issue-167')
    check('H02', '主管会话由生产 managerChat 创建并登记到该空间', afterApi.space.managerSessionId === managerId && afterApi.coordMembers.includes(managerId), { managerId })
    check('H03', '真实主管职责注入包含默认先咨询、只读核实源码、简单非业务直接处理与正式开发边界', mock.state.sawGuidance === true && afterApi.coordMembers.includes(managerId), { requests: mock.state.requests })
    check('H04', '明确选择 API-Doc 只创建该业务仓的负责人，协调仓与未选 Proto 均未被创建', apiConsult?.repositoryWorkspaceId === apiWsId && afterApi.space.coordinationRepo.owner.sessionId === null && afterApi.space.businessRepos[0].owner.sessionId === apiConsult?.ownerSessionId && afterApi.space.businessRepos[1].owner.sessionId === null && mock.state.ownerReplies.length === 1 && mock.state.ownerReplies[0].repoName === 'API-Doc', { ownerSessionId: apiConsult?.ownerSessionId })
    check('H05', '咨询请求带原问题与模拟工单到达所选负责人，原请求答复回到主管并绑定同一 consultId', apiConsult?.ticket === 'acme-org/API-Doc#167' && apiConsult?.fromSessionId === managerId && apiReply?.toSessionId === managerId && apiReply?.routed === true && apiAck?.question === 'API 契约的兼容边界是什么？' && apiAck?.answer === 'API-Doc 负责人答复[manager-api-issue-167]：已核对 API 契约的兼容边界是什么？' && (await pageText(managerId)).includes('HIVE-MGR-ACK'), { replyId: apiReply?.replyId })
    check('H06', '普通咨询不占正式名额、不创建执行或工作树或接管记录', apiConsult?.targetWorkspaceId === coordWsId && afterApi.status.formalSlotUsed === false && afterApi.executions.length === 0 && afterApi.worktrees.length === 0 && afterApi.intakes.length === 0, { executions: afterApi.executions.length, worktrees: afterApi.worktrees.length, intakes: afterApi.intakes.length })
    await prompt('HIVE-MGR-PROTO space=' + spaceId + ' repo=acme-org/Proto')
    await waitUntil('manager proto ack', () => mock.state.acks.some(ack => ack?.consultId === 'manager-proto-issue-167'), 60_000, 250)
    await waitUntil('manager proto page', async () => (await pageText(managerId)).includes('manager-proto-issue-167'), 30_000, 250)
    const afterProto = await inspect()
    const protoConsult = afterProto.status.consults.find(item => item.consultId === 'manager-proto-issue-167')
    const protoReply = afterProto.status.replies.find(item => item.consultId === 'manager-proto-issue-167')
    const protoAck = mock.state.acks.find(ack => ack?.consultId === 'manager-proto-issue-167')
    check('H07', '同一主管第二次显式选择另一业务仓命中其独立负责人，原请求答复仍回主管', protoConsult?.repositoryWorkspaceId === protoWsId && protoConsult?.ownerSessionId !== apiConsult?.ownerSessionId && protoReply?.toSessionId === managerId && protoReply?.routed === true && protoAck?.answer.includes('Proto 负责人答复[manager-proto-issue-167]') && afterProto.status.consults.length === 2 && afterProto.executions.length === 0 && afterProto.worktrees.length === 0, { protoOwnerSessionId: protoConsult?.ownerSessionId })
    await prompt('HIVE-MGR-COORD space=' + spaceId + ' repo=' + coordWsId)
    await waitUntil('coord refusal result', () => mock.state.toolResults.some(text => text.includes('TARGET_COORDINATION_REPOSITORY') || text.includes('协调仓')), 60_000, 250)
    await waitUntil('coord page result', async () => (await pageText(managerId)).includes('coordination-target-refused'), 30_000, 250)
    const afterCoord = await inspect()
    check('H08', '协调仓无负责人且即使由主管选择也明确拒绝，不创建会话、不写咨询台账或工作记录', mock.state.toolCalls.filter(call => call.name === 'hive_consult_owner').length === 3 && mock.state.toolResults.some(text => text.includes('TARGET_COORDINATION_REPOSITORY') || text.includes('协调仓')) && afterCoord.status.consults.length === 2 && afterCoord.status.replies.length === 2 && afterCoord.space.coordinationRepo.owner.sessionId === null && afterCoord.executions.length === 0 && afterCoord.worktrees.length === 0 && afterCoord.intakes.length === 0, { toolCalls: mock.state.toolCalls.map(call => call.args.consultId), lastResult: mock.state.toolResults.at(-1)?.slice(0, 260) })
    if (args.handoff) await checkHandoff({ bridge, mock, spaceId, managerId, ownerId: apiConsult.ownerSessionId, apiWsId, stateDir, dirs, env, waitUntil, check })
    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean) : []
    check('H09', '没有调用真实 gh 或写外部仓库；仅隔离临时目录与本机回环模型', ghCalls.length === 0, { ghCalls })
    check('H10', '已安装 Host 与用户桌面 profile 指纹逐字节不变', JSON.stringify(before) === JSON.stringify(fingerprintHost()), {})
    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.consult-manager-host-evidence.v1', task: 'Ghost-Hive#167', runId, profile: PROFILE, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, summary: { spaceId, managerId, coordWsId, apiWsId, protoWsId, consults: afterCoord.status.consults.map(item => ({ consultId: item.consultId, status: item.status, targetWorkspaceId: item.targetWorkspaceId, repositoryWorkspaceId: item.repositoryWorkspaceId, ownerSessionId: item.ownerSessionId, ticket: item.ticket })), replies: afterCoord.status.replies.map(item => ({ consultId: item.consultId, toSessionId: item.toSessionId, routed: item.routed, status: item.status, question: item.question, answer: item.answer })), managerAcks: mock.state.acks, sawGuidance: mock.state.sawGuidance, toolCalls: mock.state.toolCalls.map(call => call.args), toolResultTail: mock.state.toolResults.at(-1)?.slice(0, 600) } }
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.consult-manager-host-evidence.v1', task: 'Ghost-Hive#167', runId, profile: PROFILE, result: 'error', error: String(error?.stack ?? error), checks, failures, temp }
  } finally {
    if (host) await stopHost(host)
    if (mock?.server) await new Promise(resolve => mock.server.close(resolve))
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  const evidencePath = path.join(os.tmpdir(), 'ghost-hive-consult-manager-host-' + runId + '.json')
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 })
  for (const item of evidence.checks) process.stdout.write((item.pass ? 'PASS ' : 'FAIL ') + item.id + ' ' + item.description + '\n')
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write('RESULT ' + evidence.result + ' (' + evidence.checks.filter(item => item.pass).length + '/' + evidence.checks.length + ' checks)\n')
  process.stdout.write('evidence: ' + evidencePath + '\n')
  return exitCode
}

const exitCode = await main()
process.exit(exitCode)
