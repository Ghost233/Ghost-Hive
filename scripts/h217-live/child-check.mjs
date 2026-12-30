#!/usr/bin/env node
// Isolated real-DSH-Host verification for native parallel subagents,
// observeSessions durable parent addressing, multi-page history, busy idle-gating,
// and isolation from unrelated ordinary sessions.
// Loopback mock model only. Never touches the daily host, tokens, or network.
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '../..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_MOD_URL = pathToFileURL(path.join(HERE, 'probe/index.js')).href
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'h217-child83'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

async function waitUntil(label, fn, timeoutMs = 45_000, intervalMs = 150) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (last ? ': ' + last.message : ''))
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => (typeof part === 'string' ? part : part?.text ?? '')).join('')
}

function sendSse(res, model, { content, toolCalls }) {
  const created = Math.floor(Date.now() / 1000)
  const base = { id: 'chatcmpl-child83-' + created + '-' + crypto.randomBytes(2).toString('hex'), object: 'chat.completion.chunk', created, model: model ?? 'mock-child83' }
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const writeChunk = value => res.write('data: ' + JSON.stringify(value) + '\n\n')
  writeChunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })
  if (toolCalls && toolCalls.length > 0) {
    for (let i = 0; i < toolCalls.length; i += 1) {
      const call = toolCalls[i]
      writeChunk({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: call.id, type: 'function', function: { name: call.name, arguments: '' } }] }, finish_reason: null }] })
      writeChunk({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: JSON.stringify(call.arguments) } }] }, finish_reason: null }] })
    }
    writeChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
  } else {
    writeChunk({ ...base, choices: [{ index: 0, delta: { content: content ?? '' }, finish_reason: null }] })
    writeChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

function readToolParamName(tools, toolName, preferred) {
  const tool = (tools ?? []).find(t => t.function?.name === toolName)
  const props = tool?.function?.parameters?.properties ?? {}
  for (const candidate of preferred) {
    if (candidate in props) return candidate
  }
  return preferred[0]
}

function createProbePluginSource(bridgeToken, scenario) {
  const src = [
    'import { observeSessions, confirmIdle } from ' + JSON.stringify(PROBE_MOD_URL),
    "export const name = 'child83-probe'",
    "export const inject = ['sessionController', 'sessionPersistence', 'webServer']",
    ...(scenario ? ["inject.push('pluginManager')"] : []),
    'const TOKEN = ' + JSON.stringify(bridgeToken),
    'const deadline = ms => AbortSignal.timeout(ms)',
    "const json = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)) }",
    "const readBody = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); const text = Buffer.concat(chunks).toString('utf8'); return text.trim() ? JSON.parse(text) : {} }",
    'const errInfo = error => ({ ok: false, code: error?.code ?? null, message: String(error?.message ?? error) })',
    'function tracedController(ctl, maxMessagesCap) {',
    '  const calls = []',
    '  return {',
    '    calls,',
    '    list: (req, signal) => ctl.list(req, signal),',
    '    state: (req, signal) => ctl.state(req, signal),',
    '    events: async (req, signal) => {',
    '      const effective = maxMessagesCap ? { ...req, maxMessages: Math.min(req.maxMessages ?? maxMessagesCap, maxMessagesCap) } : req',
    '      const page = await ctl.events(effective, signal)',
    "      const seqs = (page?.records ?? []).map(r => (r?.type === 'event' ? r.event?.seq : r?.seq)).filter(Number.isSafeInteger)",
    '      calls.push({ address: effective.address, beforeSeq: effective.beforeSeq ?? null, maxMessages: effective.maxMessages, hasMore: Boolean(page?.hasMore), seqs })',
    '      return page',
    '    },',
    '  }',
    '}',
    'export function apply(ctx) {',
    '  const ctl = ctx.sessionController',
    '  const unregister = ctx.webServer.register({',
    "    kind: 'prefix',",
    "    path: '/child83',",
    '    handler: async (req, res) => {',
    "      if (req.headers['x-child83-token'] !== TOKEN) { json(res, 403, { error: 'forbidden' }); return }",
    '      try {',
    "        const url = new URL(req.url ?? '/', 'http://127.0.0.1')",
    "        const route = url.pathname.slice('/child83'.length)",
    ...(scenario ? [scenario.route] : []),
    "        if (route === '/create' && req.method === 'POST') {",
    '          const body = await readBody(req)',
    '          const value = await ctl.create({ cwd: body.cwd }, deadline(30_000))',
    '          json(res, 200, { sessionId: value.sessionId, value })',
    "        } else if (route === '/prompt' && req.method === 'POST') {",
    '          const body = await readBody(req)',
    "          const value = await ctl.prompt({ requestId: body.requestId, sessionId: body.sessionId, mode: 'queue', content: [{ type: 'text', text: body.text }] }, deadline(30_000))",
    '          await ctx.sessionPersistence.flush()',
    '          json(res, 200, { value })',
    "        } else if (route === '/list' && req.method === 'GET') {",
    '          const value = await ctl.list({}, deadline(15_000))',
    '          json(res, 200, value)',
    "        } else if (route === '/observe' && req.method === 'POST') {",
    '          const body = await readBody(req)',
    '          const traced = tracedController(ctl, body.maxMessagesCap)',
    '          const observed = await observeSessions(traced, () => deadline(20_000))',
    '          const idle = body.managerSessionId ? await confirmIdle(ctl, observed.summary, body.managerSessionId, () => true) : null',
    '          const rawStates = {}',
    '          for (const row of observed.summary) { const st = await ctl.state({ sessionId: row.sessionId }, deadline(10_000)); rawStates[row.sessionId] = { active: st.active, running: st.running, queue: st.queue, pendingInput: st.pendingInput, cursor: st.cursor } }',
    '          json(res, 200, { ...observed, confirmIdle: idle, rawStates, calls: traced.calls })',
    "        } else if (route === '/negative-addresses' && req.method === 'POST') {",
    '          const { parentSessionId, unrelatedSessionId, childAlphaId, childBetaId } = await readBody(req)',
    '          const tryEvents = async address => { try { await ctl.events({ address, maxMessages: 10 }, deadline(10_000)); return { ok: true, code: null, message: null } } catch (e) { return errInfo(e) } }',
    "          const directSession = await tryEvents({ kind: 'session', sessionId: childAlphaId })",
    "          const unrelatedParent = await tryEvents({ kind: 'subagent', parentSessionId: unrelatedSessionId, childSessionId: childAlphaId, mode: 'unknown' })",
    "          const siblingParent = await tryEvents({ kind: 'subagent', parentSessionId: childBetaId, childSessionId: childAlphaId, mode: 'unknown' })",
    "          const ordinaryAsSubagent = await tryEvents({ kind: 'subagent', parentSessionId, childSessionId: unrelatedSessionId, mode: 'unknown' })",
    '          let missingParentError = null',
    '          const stripped = {',
    '            list: async (_req, sig) => { const { items } = await ctl.list({}, sig); return { items: items.map(i => i.sessionId === childAlphaId ? { sessionId: i.sessionId, origin: i.origin } : i) } },',
    '            events: (r, sig) => ctl.events(r, sig),',
    '            state: (r, sig) => ctl.state(r, sig),',
    '          }',
    '          try { await observeSessions(stripped, () => deadline(10_000)) } catch (e) { missingParentError = String(e?.message ?? e) }',
    '          json(res, 200, { directSession, unrelatedParent, siblingParent, ordinaryAsSubagent, missingParentError })',
    '        } else {',
    "          json(res, 404, { error: 'not found' })",
    '        }',
    '      } catch (error) {',
    '        json(res, 500, { error: String(error?.stack ?? error) })',
    '      }',
    '    },',
    '  })',
    '  ctx.effect(() => () => { unregister?.() })',
    '}',
  ]
  return src.join('\n')
}

export async function startHost({ cwd, overlayPath, port, env, logPath, nodeBin = NODE, cliPath = CLI, readyTimeoutMs = 60_000 }) {
  const child = spawn(nodeBin, [cliPath, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const redact = text => String(text).replace(/token=[^&\s'"]+/gi, 'token=<redacted>')
  let out = '', exitInfo = null, spawnError = null, settled = false
  const exit = new Promise(resolve => {
    const finish = value => { if (!settled) { settled = true; resolve(value) } }
    child.once('exit', (code, signal) => { exitInfo = { code, signal }; finish(exitInfo) })
    child.once('error', error => { spawnError = error; finish(exitInfo ?? { code: null, signal: null, spawnError: error.code ?? 'spawn-error' }) })
  })
  const host = { child, exit, getExit: () => exitInfo }
  child.stdout?.on('data', chunk => { out += chunk.toString(); fs.appendFileSync(logPath, chunk) })
  child.stderr?.on('data', chunk => { fs.appendFileSync(logPath, chunk) })
  let url = null
  try {
    const end = Date.now() + readyTimeoutMs
    while (Date.now() < end && !url) {
      if (spawnError) throw Error('spawn failed: ' + (spawnError.code ?? 'error'))
      if (exitInfo) throw Error('host exited early')
      const match = out.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/?\?token=\S+)/)
      if (match) { url = match[1].trim(); break }
      await sleep(200)
    }
    if (!url) throw Error('timed out waiting for isolated host ready')
    host.url = url
    return host
  } catch (error) {
    const exited = await stopHost(host)
    const detail = spawnError ? (spawnError.code ?? spawnError.message) : exitInfo ? JSON.stringify(exitInfo) : error?.message
    const failure = new Error(redact('isolated host start failed: ' + detail))
    failure.childExit = exitInfo ?? exited
    throw failure
  }
}

export async function stopHost(host) {
  if (!host) return null
  let result = host.getExit()
  if (!result) {
    if (host.child.pid && host.child.exitCode === null) host.child.kill('SIGTERM')
    result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
    if (result === 'timeout') {
      if (host.child.pid && host.child.exitCode === null) host.child.kill('SIGKILL')
      result = await Promise.race([host.exit, sleep(5_000).then(() => ({ code: host.child.exitCode, signal: host.child.signalCode }))])
    }
  }
  return result
}

const eventTexts = events => events.map(e => JSON.stringify(e.data ?? '')).join('\n')

function durableParentOk(calls, parentSessionId, childIds) {
  const childSet = new Set(childIds)
  const childCalls = calls.filter(c => c.address?.kind === 'subagent' || childSet.has(c.address?.sessionId))
  return childIds.every(id => childCalls.some(c => c.address?.kind === 'subagent' && c.address?.childSessionId === id))
    && childCalls.every(c => c.address?.kind === 'subagent' && c.address?.parentSessionId === parentSessionId && c.address?.mode === 'unknown' && childSet.has(c.address?.childSessionId))
}

function ordinarySessionAddressedOk(calls, ordinaryIds) {
  return ordinaryIds.every(id => calls.some(c => c.address?.kind === 'session' && c.address?.sessionId === id))
    && calls.filter(c => c.address?.kind === 'subagent').every(c => !ordinaryIds.includes(c.address?.childSessionId))
}

export async function runChildHostCheck({ keepTemp = false, scenario } = {}) {
  fs.accessSync(NODE, fs.constants.X_OK)
  fs.accessSync(CLI, fs.constants.R_OK)
  const nonce = crypto.randomBytes(4).toString('hex').toUpperCase()
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive217-child83-'))
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const wsDir = path.join(temp, 'workspace')
  const stateDir = path.join(temp, 'hive-state')
  const probeDir = path.join(temp, 'child-probe')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  const overlayPath = path.join(temp, 'overlay.yml')
  const logPath = path.join(temp, 'host.log')
  const mockLogPath = path.join(temp, 'mock-requests.jsonl')
  for (const dir of [dshHome, userHome, documents, wsDir, stateDir, probeDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const tokens = {
    unrelated: 'UNRELATED_TOKEN_' + nonce,
    alphaFile: 'ALPHA_FILE_' + nonce,
    betaFile: 'BETA_FILE_' + nonce,
    alphaResult: 'ALPHA_RESULT_' + nonce,
    betaResult: 'BETA_RESULT_' + nonce,
    integrated: 'INTEGRATED_BOTH_' + nonce,
  }
  fs.writeFileSync(path.join(wsDir, 'README.md'), '# child83 fixture ' + nonce + '\n')
  fs.writeFileSync(path.join(wsDir, 'alpha.txt'), tokens.alphaFile + '\n')
  fs.writeFileSync(path.join(wsDir, 'beta.txt'), tokens.betaFile + '\n')

  const bridgeToken = crypto.randomBytes(16).toString('hex')
  const mockKey = crypto.randomBytes(16).toString('hex')
  const alphaStarted = deferred()
  const betaStarted = deferred()
  const alphaGate = deferred()
  const betaGate = deferred()
  const timing = { alphaStartedAt: null, betaStartedAt: null, releaseAt: null, mockErrors: [] }
  const seenTools = new Set()

  const mockServer = http.createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(404); res.end(); return }
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body)
        const messages = parsed.messages ?? []
        const tools = parsed.tools ?? []
        for (const t of tools) if (t.function?.name) seenTools.add(t.function.name)
        const toolMsgs = messages.filter(m => m.role === 'tool')
        const allUserTexts = messages.filter(m => m.role === 'user').map(m => textOf(m.content))
        const joinedAll = messages.map(m => textOf(m.content)).join('\n')
        const model = parsed.model ?? 'mock-child83'
        if (scenario) return sendSse(res, model, await scenario.reply({ allUserTexts, toolMsgs, textOf, wsDir, tokens }))
        let role = 'unknown'

        if (allUserTexts.some(t => t.includes('UNRELATED_TASK_' + nonce))) {
          role = 'unrelated'
          fs.appendFileSync(mockLogPath, JSON.stringify({ at: Date.now(), role, toolCount: toolMsgs.length }) + '\n')
          sendSse(res, model, { content: 'UNRELATED_REPLY: ' + tokens.unrelated })
          return
        }

        if (allUserTexts.some(t => t.includes('CHILD_ALPHA_TASK_' + nonce))) {
          role = 'child-alpha'
          fs.appendFileSync(mockLogPath, JSON.stringify({ at: Date.now(), role, toolCount: toolMsgs.length }) + '\n')
          if (toolMsgs.length === 0) {
            timing.alphaStartedAt = Date.now()
            alphaStarted.resolve()
            await alphaGate.promise
            const readParam = readToolParamName(tools, 'read', ['file_path', 'path'])
            sendSse(res, model, { toolCalls: [{ id: 'call_alpha_1_' + nonce, name: 'read', arguments: { [readParam]: path.join(wsDir, 'alpha.txt') } }] })
            return
          }
          if (toolMsgs.length === 1) {
            const readParam = readToolParamName(tools, 'read', ['file_path', 'path'])
            sendSse(res, model, { toolCalls: [{ id: 'call_alpha_2_' + nonce, name: 'read', arguments: { [readParam]: path.join(wsDir, 'README.md') } }] })
            return
          }
          const sawAlpha = toolMsgs.some(m => textOf(m.content).includes(tokens.alphaFile))
          sendSse(res, model, { content: tokens.alphaResult + ' sawAlpha=' + sawAlpha })
          return
        }

        if (allUserTexts.some(t => t.includes('CHILD_BETA_TASK_' + nonce))) {
          role = 'child-beta'
          fs.appendFileSync(mockLogPath, JSON.stringify({ at: Date.now(), role, toolCount: toolMsgs.length }) + '\n')
          if (toolMsgs.length === 0) {
            timing.betaStartedAt = Date.now()
            betaStarted.resolve()
            await betaGate.promise
            const readParam = readToolParamName(tools, 'read', ['file_path', 'path'])
            sendSse(res, model, { toolCalls: [{ id: 'call_beta_1_' + nonce, name: 'read', arguments: { [readParam]: path.join(wsDir, 'beta.txt') } }] })
            return
          }
          const sawBeta = toolMsgs.some(m => textOf(m.content).includes(tokens.betaFile))
          sendSse(res, model, { content: tokens.betaResult + ' sawBeta=' + sawBeta })
          return
        }

        if (allUserTexts.some(t => t.includes('PARENT_PARALLEL_TASK_' + nonce))) {
          role = 'parent'
          const hasAlpha = joinedAll.includes(tokens.alphaResult)
          const hasBeta = joinedAll.includes(tokens.betaResult)
          fs.appendFileSync(mockLogPath, JSON.stringify({ at: Date.now(), role, toolCount: toolMsgs.length, hasAlpha, hasBeta }) + '\n')
          if (toolMsgs.length === 0 && !hasAlpha && !hasBeta) {
            sendSse(res, model, {
              toolCalls: [
                { id: 'call_sub_alpha_' + nonce, name: 'subagent', arguments: { description: 'Read alpha fixture', name: 'child-alpha', prompt: 'CHILD_ALPHA_TASK_' + nonce } },
                { id: 'call_sub_beta_' + nonce, name: 'subagent', arguments: { description: 'Read beta fixture', name: 'child-beta', prompt: 'CHILD_BETA_TASK_' + nonce } },
              ],
            })
            return
          }
          if (hasAlpha && hasBeta) {
            sendSse(res, model, { content: tokens.integrated + ': ' + tokens.alphaResult + ' + ' + tokens.betaResult })
            return
          }
          sendSse(res, model, { content: 'WAITING_CHILDREN alpha=' + hasAlpha + ' beta=' + hasBeta })
          return
        }

        fs.appendFileSync(mockLogPath, JSON.stringify({ at: Date.now(), role, sample: allUserTexts.at(-1)?.slice(0, 120) }) + '\n')
        sendSse(res, model, { content: 'ACK' })
      } catch (error) {
        timing.mockErrors.push(String(error?.stack ?? error))
        if (!res.headersSent) { res.writeHead(500); res.end(String(error)) }
      }
    })
  })

  let host = null
  const checks = []
  const check = (id, pass, detail) => checks.push({ id, pass: Boolean(pass), detail })

  try {
    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve))
    const mockPort = mockServer.address().port

    const env = {
      PATH: path.dirname(NODE) + ':/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: userHome,
      TMPDIR: temp,
      LANG: 'en_US.UTF-8',
      DSH_HOME: dshHome,
      DSH_PROFILE: PROFILE,
      DSH_PROFILE_DIR: profileDir,
      DSH_INSTALL_DIR: INSTALL_DIR,
      DSH_NODE_EXECUTABLE: NODE,
      DSH_TELEMETRY_MODE: 'DISABLED',
      HIVE_CHILD83_KEY: mockKey,
      GIT_ALLOW_PROTOCOL: 'file',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    }

    execFileSync(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: wsDir, env, stdio: 'ignore' })
    fs.writeFileSync(path.join(probeDir, 'package.json'), JSON.stringify({
      name: '@local/child83-probe',
      type: 'module',
      version: '0.1.0',
      private: true,
      exports: { '.': './index.js', './package.json': './package.json' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      engines: { dsh: JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8')).engines.dsh },
    }, null, 2))
    fs.writeFileSync(path.join(probeDir, 'cordis.patch.yml'), '- insert:\n    - id: child83-probe\n      name: "@local/child83-probe"\n')
    fs.writeFileSync(path.join(probeDir, 'index.js'), createProbePluginSource(bridgeToken, scenario))

    const pkgPath = path.join(profileDir, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    pkg.dependencies ??= {}
    const bundles = { 'dsh-ghost-hive': PLUGIN_DIR, '@local/child83-probe': probeDir }
    for (const [name, target] of Object.entries(bundles)) {
      pkg.dependencies[name] = 'file:' + target
      pkg.dsh.profile.bundles.push(name)
      const link = path.join(profileDir, 'node_modules', name)
      fs.mkdirSync(path.dirname(link), { recursive: true })
      if (scenario) fs.cpSync(target, link, { recursive: true })
      else fs.symlinkSync(target, link, 'dir')
    }
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))

    scenario?.prepare({ env, temp, profileDir, pluginDir: PLUGIN_DIR, resources: RESOURCES })
    const q = JSON.stringify
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-child83-mock"',
      '    model: "mock-child83"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: permission',
      '  config:',
      '    presets:',
      '      read-only:',
      '        sandbox: read-only',
      '        approval: ask',
      '      workspace-write:',
      '        sandbox: workspace-write',
      '        approval: never',
      '    defaultPreset: workspace-write',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + q(documents),
      '- id: dsh-ghost-hive',
      '  config:',
      '    stateDir: ' + q(stateDir),
      '- insert:',
      '    - id: llm-pi-ai-child83-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-child83-mock"',
      '        displayName: "Child83 Mock"',
      '        apiKeyEnv: "HIVE_CHILD83_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + q('http://127.0.0.1:' + mockPort + '/v1'),
      '        models:',
      '          - id: "mock-child83"',
      '            name: "Mock Child83"',
      '            contextWindow: 200000',
      '            maxTokens: 2048',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n'), { mode: 0o600 })

    const hostPort = await getFreePort()
    host = await startHost({ cwd: wsDir, overlayPath, port: hostPort, env, logPath })
    const launchToken = new URL(host.url).searchParams.get('token')
    const authRes = await fetch('http://127.0.0.1:' + hostPort + '/?token=' + encodeURIComponent(launchToken), { redirect: 'manual' })
    const cookie = (authRes.headers.getSetCookie?.()[0] ?? authRes.headers.get('set-cookie') ?? '').split(';')[0]
    const bridge = async (route, method = 'POST', payload) => {
      const res = await fetch('http://127.0.0.1:' + hostPort + '/child83' + route, {
        method,
        headers: { cookie, 'content-type': 'application/json', 'x-child83-token': bridgeToken },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      })
      const text = await res.text()
      if (!res.ok) throw new Error('bridge ' + route + ' HTTP ' + res.status + ': ' + text)
      return JSON.parse(text)
    }

    if (scenario) return await scenario.run({ bridge, wsDir, waitUntil, temp, pid: host.child.pid, nonce, eventTexts })
    const parent = await bridge('/create', 'POST', { cwd: wsDir })
    const unrelated = await bridge('/create', 'POST', { cwd: wsDir })
    await bridge('/prompt', 'POST', { requestId: 'unrelated-' + nonce, sessionId: unrelated.sessionId, text: 'UNRELATED_TASK_' + nonce })
    await waitUntil('unrelated session reply', async () => {
      const obs = await bridge('/observe', 'POST', { managerSessionId: unrelated.sessionId })
      const row = obs.summary.find(s => s.sessionId === unrelated.sessionId)
      return row && !row.running && row.workCount === 0 && eventTexts(obs.events.filter(e => e.sessionId === unrelated.sessionId)).includes(tokens.unrelated)
    }, 30_000, 200)

    await bridge('/prompt', 'POST', { requestId: 'parent-' + nonce, sessionId: parent.sessionId, text: 'PARENT_PARALLEL_TASK_' + nonce })
    await Promise.race([
      Promise.all([alphaStarted.promise, betaStarted.promise]),
      sleep(45_000).then(() => { throw new Error('children did not both start in parallel (alpha=' + timing.alphaStartedAt + ', beta=' + timing.betaStartedAt + ', tools=' + [...seenTools].join(',') + ', mockErrors=' + timing.mockErrors.join(';') + ')') }),
    ])

    const busyList = await bridge('/list', 'GET')
    const busyChildren = (busyList.items ?? []).filter(i => i.origin === 'subagent' && i.parentSessionId === parent.sessionId)
    const busyObs = await bridge('/observe', 'POST', { managerSessionId: parent.sessionId })
    const busyChildIds = busyChildren.map(c => c.sessionId)
    const bothStartedBeforeRelease = timing.alphaStartedAt !== null && timing.betaStartedAt !== null && timing.releaseAt === null

    timing.releaseAt = Date.now()
    alphaGate.resolve()
    betaGate.resolve()

    const finalObs = await waitUntil('parent integration and settled summaries', async () => {
      const obs = await bridge('/observe', 'POST', { managerSessionId: parent.sessionId })
      const parentText = eventTexts(obs.events.filter(e => e.sessionId === parent.sessionId))
      if (obs.errors.length === 0 && parentText.includes(tokens.integrated) && obs.summary.every(s => !s.running && s.seq === s.cursor)) return obs
      return false
    }, 45_000, 250)

    const finalList = await bridge('/list', 'GET')
    const finalChildren = (finalList.items ?? []).filter(i => i.origin === 'subagent' && i.parentSessionId === parent.sessionId)
    const childIds = finalChildren.map(c => c.sessionId)
    const childAlpha = finalChildren.find(c => eventTexts(finalObs.events.filter(e => e.sessionId === c.sessionId)).includes(tokens.alphaResult))
    const childBeta = finalChildren.find(c => eventTexts(finalObs.events.filter(e => e.sessionId === c.sessionId)).includes(tokens.betaResult))
    const childAlphaId = childAlpha?.sessionId
    const childBetaId = childBeta?.sessionId

    const pagedObs = await bridge('/observe', 'POST', { managerSessionId: parent.sessionId, maxMessagesCap: 2 })
    const alphaPageCalls = pagedObs.calls.filter(c => c.address?.kind === 'subagent' && c.address?.childSessionId === childAlphaId)
    const alphaEventsUnpaged = finalObs.events.filter(e => e.sessionId === childAlphaId).map(e => e.seq)
    const alphaEventsPaged = pagedObs.events.filter(e => e.sessionId === childAlphaId).map(e => e.seq)
    const strictlyDecreasing = alphaPageCalls.slice(1).every((call, idx) => {
      const prev = alphaPageCalls[idx].beforeSeq
      return Number.isSafeInteger(call.beforeSeq) && (prev === null || call.beforeSeq < prev)
    })
    const alphaAllHasMoreThenFalse = alphaPageCalls.length >= 2
      && alphaPageCalls.slice(0, -1).every(c => c.hasMore === true)
      && alphaPageCalls.at(-1)?.hasMore === false
    const alphaSeqUniqueSorted = alphaEventsPaged.every((seq, idx) => idx === 0 || seq > alphaEventsPaged[idx - 1])

    const negative = await bridge('/negative-addresses', 'POST', {
      parentSessionId: parent.sessionId,
      unrelatedSessionId: unrelated.sessionId,
      childAlphaId,
      childBetaId,
    })

    const unrelatedText = eventTexts(finalObs.events.filter(e => e.sessionId === unrelated.sessionId))
    const parentText = eventTexts(finalObs.events.filter(e => e.sessionId === parent.sessionId))
    const alphaText = eventTexts(finalObs.events.filter(e => e.sessionId === childAlphaId))
    const betaText = eventTexts(finalObs.events.filter(e => e.sessionId === childBetaId))

    const parallel = {
      bothStartedBeforeRelease,
      childCount: finalChildren.length,
      distinctChildIds: new Set(childIds).size === 2 && !childIds.includes(parent.sessionId) && !childIds.includes(unrelated.sessionId),
      alphaStartedAt: timing.alphaStartedAt,
      betaStartedAt: timing.betaStartedAt,
      releaseAt: timing.releaseAt,
    }
    const busyObservation = {
      errors: busyObs.errors,
      confirmIdle: busyObs.confirmIdle,
      busyChildIds,
      runningChildren: busyObs.summary.filter(s => busyChildIds.includes(s.sessionId)).map(s => ({ sessionId: s.sessionId, running: s.running, workCount: s.workCount })),
      childAddressesAllDurableParent: durableParentOk(busyObs.calls, parent.sessionId, busyChildIds),
      parentAndUnrelatedUseSessionAddress: ordinarySessionAddressedOk(busyObs.calls, [parent.sessionId, unrelated.sessionId]),
    }
    const coldQueueNullSessions = finalObs.summary.filter(s => s.running === false && s.workCount === null).map(s => s.sessionId)
    const coldRawPreserved = coldQueueNullSessions.every(id => finalObs.rawStates[id]?.active === false && finalObs.rawStates[id]?.running === false && finalObs.rawStates[id]?.queue === null)
      && finalObs.summary.filter(s => coldQueueNullSessions.includes(s.sessionId)).every(s => s.workCount === null && s.turnCompleted === true)
    const idleObservation = {
      errors: finalObs.errors,
      confirmIdle: finalObs.confirmIdle,
      allSummaryNotRunningAndSynced: finalObs.summary.every(s => s.running === false && s.seq === s.cursor),
      coldQueueNullSessions,
      coldRawPreserved,
      summaryRows: finalObs.summary,
      rawStates: finalObs.rawStates,
      childAddressesAllDurableParent: durableParentOk(finalObs.calls, parent.sessionId, childIds),
      parentAndUnrelatedUseSessionAddress: ordinarySessionAddressedOk(finalObs.calls, [parent.sessionId, unrelated.sessionId]),
    }
    const pagination = {
      childAlphaPages: alphaPageCalls.length,
      beforeSeqs: alphaPageCalls.map(c => c.beforeSeq),
      hasMores: alphaPageCalls.map(c => c.hasMore),
      strictlyDecreasing,
      allHasMoreThenFalse: alphaAllHasMoreThenFalse,
      allPagesDurableParent: durableParentOk(pagedObs.calls, parent.sessionId, childIds),
      seqUniqueSorted: alphaSeqUniqueSorted,
      matchesUnpaged: JSON.stringify(alphaEventsPaged) === JSON.stringify(alphaEventsUnpaged),
      realMultiPage: alphaPageCalls.length >= 2 && strictlyDecreasing && alphaAllHasMoreThenFalse && alphaSeqUniqueSorted && durableParentOk(pagedObs.calls, parent.sessionId, childIds) && JSON.stringify(alphaEventsPaged) === JSON.stringify(alphaEventsUnpaged),
    }
    const integration = {
      parentSawAlpha: parentText.includes(tokens.alphaResult),
      parentSawBeta: parentText.includes(tokens.betaResult),
      parentSawIntegrated: parentText.includes(tokens.integrated),
      alphaSawFile: alphaText.includes(tokens.alphaFile),
      betaSawFile: betaText.includes(tokens.betaFile),
      parentReceivedBothResults: parentText.includes(tokens.alphaResult) && parentText.includes(tokens.betaResult) && parentText.includes(tokens.integrated) && alphaText.includes(tokens.alphaFile) && betaText.includes(tokens.betaFile),
    }
    const negativeAddressing = {
      directSessionRejected: !negative.directSession.ok && /durable parent address/i.test(negative.directSession.message ?? ''),
      unrelatedParentRejected: !negative.unrelatedParent.ok && /does not belong/i.test(negative.unrelatedParent.message ?? ''),
      siblingParentRejected: !negative.siblingParent.ok && /does not belong/i.test(negative.siblingParent.message ?? ''),
      ordinaryAsSubagentRejected: !negative.ordinaryAsSubagent.ok && /does not belong/i.test(negative.ordinaryAsSubagent.message ?? ''),
      missingParentThrows: /Missing subagent parent address/.test(negative.missingParentError ?? ''),
      raw: negative,
    }
    const unrelatedItem = (finalList.items ?? []).find(i => i.sessionId === unrelated.sessionId)
    const isolation = {
      unrelatedOriginNotSubagent: unrelatedItem?.origin !== 'subagent' && unrelatedItem?.parentSessionId === undefined,
      unrelatedHasOwnToken: unrelatedText.includes(tokens.unrelated),
      unrelatedHasNoChildTokens: !unrelatedText.includes(tokens.alphaResult) && !unrelatedText.includes(tokens.betaResult) && !unrelatedText.includes(tokens.integrated),
      childrenHaveNoUnrelatedToken: !alphaText.includes(tokens.unrelated) && !betaText.includes(tokens.unrelated),
      unrelatedUnmixed: unrelatedItem?.origin !== 'subagent' && unrelatedItem?.parentSessionId === undefined && unrelatedText.includes(tokens.unrelated) && !unrelatedText.includes(tokens.alphaResult) && !unrelatedText.includes(tokens.betaResult) && !unrelatedText.includes(tokens.integrated) && !alphaText.includes(tokens.unrelated) && !betaText.includes(tokens.unrelated),
    }

    check('parallel', parallel.bothStartedBeforeRelease && parallel.childCount === 2 && parallel.distinctChildIds, parallel)
    check('busy-blocks-idle', busyObservation.errors.length === 0 && busyObservation.confirmIdle === false && busyObservation.childAddressesAllDurableParent && busyObservation.parentAndUnrelatedUseSessionAddress, busyObservation)
    check('idle-after-complete', idleObservation.errors.length === 0 && idleObservation.confirmIdle === true && idleObservation.allSummaryNotRunningAndSynced && idleObservation.coldQueueNullSessions.length === 2 && coldRawPreserved && idleObservation.childAddressesAllDurableParent && idleObservation.parentAndUnrelatedUseSessionAddress, idleObservation)
    check('pagination', pagination.realMultiPage, pagination)
    check('integration', integration.parentReceivedBothResults, integration)
    check('negative-addressing', Object.entries(negativeAddressing).filter(([k]) => k !== 'raw').every(([, v]) => v === true), negativeAddressing)
    check('isolation', isolation.unrelatedUnmixed, isolation)
    check('no-mock-errors', timing.mockErrors.length === 0, timing.mockErrors)

    return {
      ok: checks.every(c => c.pass),
      tempDir: keepTemp ? temp : null,
      host: { isolated: true, profile: PROFILE, loopbackMockPort: mockPort, hostPort },
      sessions: { parentSessionId: parent.sessionId, unrelatedSessionId: unrelated.sessionId, childAlphaId, childBetaId },
      parallel,
      busyObservation,
      idleObservation,
      pagination,
      integration,
      negativeAddressing,
      isolation,
      checks,
    }
  } finally {
    scenario?.release()
    alphaGate.resolve()
    betaGate.resolve()
    await stopHost(host)
    await new Promise(resolve => mockServer.close(() => resolve()))
    if (!keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const keepTemp = process.argv.includes('--keep-temp')
  const report = await runChildHostCheck({ keepTemp })
  console.log(JSON.stringify(report, null, 2))
  process.exitCode = report.ok ? 0 : 1
}
