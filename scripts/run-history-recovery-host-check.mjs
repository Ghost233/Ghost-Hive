#!/usr/bin/env node
// Isolated real-DSH-Host probe for M0-03: after the workspace directory is removed,
// a restart must still expose the original session history, the same session must be
// continuable with its earlier context, and the directory must be restored.
// The mock model runs in-process. No GUI interaction, no remote writes, no Hive business data.
import net from 'node:net'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-history-recovery'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function parseArgs(argv) {
  const out = { keepTemp: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--keep-temp') out.keepTemp = true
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

async function waitUntil(label, fn, timeoutMs = 30_000, intervalMs = 250) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value } catch (error) { last = error }
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}${last ? ': ' + last.message : ''}`)
}

function hashTree(root) {
  const entries = []
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      if (stat.isDirectory()) walk(full)
      else if (stat.isFile()) entries.push(`${path.relative(root, full)}\0${sha256File(full)}`)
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

async function startHost({ cwd, overlayPath, port, hostEnv, rawDir, label }) {
  const logPath = path.join(rawDir, label + '.log')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = '', exitInfo = null
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
  child.stdout.on('data', chunk => { out += chunk.toString(); fs.appendFileSync(logPath, chunk) })
  child.stderr.on('data', chunk => { err += chunk.toString(); fs.appendFileSync(logPath, chunk) })
  let url = null
  await waitUntil('host ready', async () => {
    if (exitInfo) throw new Error(`host exited: ${JSON.stringify(exitInfo)}\n${out}\n${err}`)
    const match = out.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/?\?token=\S+)/)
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

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = path.join(os.tmpdir(), `ghost-hive-history-recovery-${runId}`)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const wsDir = path.join(documents, 'deepseek-harness', 'history-checkout')
  const rawDir = path.join(temp, 'raw')
  const profileDir = path.join(dshHome, 'profiles', PROFILE)
  const overlayPath = path.join(temp, 'history.overlay.yml')
  const stateDir = path.join(temp, 'hive-state')
  for (const dir of [dshHome, userHome, documents, wsDir, rawDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(wsDir, 'README.md'), '# history fixture\n')

  const env = {
    PATH: `${path.join(temp, 'bin')}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: PROFILE,
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
  }

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  let host = null
  let mockServer = null
  let exitCode = 1
  let evidence
  const marker = 'RAVEN-' + crypto.randomBytes(3).toString('hex').toUpperCase()

  try {
    const before = fingerprintHost()
    const init = await run(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', PLUGIN_DIR], { cwd: temp, env })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), install.stdout + install.stderr, { mode: 0o600 })

    const bridgeDir = path.join(temp, 'hive-test-bridge')
    fs.mkdirSync(bridgeDir, { recursive: true })
    fs.writeFileSync(path.join(bridgeDir, 'package.json'), JSON.stringify({ name: 'hive-test-bridge', version: '1.0.0', type: 'module', main: 'index.js' }, null, 2) + '\n')
    // Bridge source copied from the ready-queue host probe (same contract, proven quoting).
    const bridgeSource = [
      "export const name = 'hive-test-bridge'",
      "export const inject = ['sessionController', 'sessionPersistence', 'webServer', 'workspaceController', 'workspaceRegistry']",
      "const deadline = ms => AbortSignal.timeout(ms)",
      "const json = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)) }",
      "const readBody = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); const text = Buffer.concat(chunks).toString('utf8'); return text.trim() ? JSON.parse(text) : {} }",
      "export function apply(ctx) {",
      "  const unregister = ctx.webServer.register({",
      "    kind: 'prefix',",
      "    path: '/hive-test',",
      "    handler: async (req, res) => {",
      "      try {",
      "        const url = new URL(req.url ?? '/', 'http://localhost')",
      "        const route = url.pathname.slice('/hive-test'.length)",
      "        if (route === '/create' && req.method === 'POST') {",
      "          const body = await readBody(req)",
      "          const value = await ctx.sessionController.create({ workspaceId: body.workspaceId }, deadline(30000))",
      "          json(res, 200, { sessionId: value.sessionId ?? value.session?.id, value })",
      "        } else if (route === '/prompt' && req.method === 'POST') {",
      "          const body = await readBody(req)",
      "          const value = await ctx.sessionController.prompt({ requestId: crypto.randomUUID(), sessionId: body.sessionId, mode: 'queue', content: [{ type: 'text', text: body.text }] }, deadline(30000))",
      "          await ctx.sessionPersistence.flush()",
      "          json(res, 200, { value })",
      "        } else if (route === '/wait' && req.method === 'POST') {",
      "          const body = await readBody(req)",
      "          const timeoutMs = body.timeoutMs ?? 60000",
      "          const value = await ctx.sessionController.wait({ sessionId: body.sessionId, timeoutMs }, deadline(timeoutMs + 10000))",
      "          json(res, 200, { value })",
      "        } else if (route === '/page' && req.method === 'GET') {",
      "          const sessionId = url.searchParams.get('sessionId')",
      "          const value = await ctx.sessionController.page({ address: { kind: 'session', sessionId }, maxMessages: 200 }, deadline(30000))",
      "          json(res, 200, { value })",
      "        } else if (route === '/workspace' && req.method === 'POST') {",
      "          const body = await readBody(req)",
      "          const value = await ctx.workspaceController.create({ path: body.path })",
      "          json(res, 200, { workspaceId: value.workspace?.workspaceId ?? value.workspaceId, value })",
      "        } else {",
      "          res.writeHead(404)",
      "          res.end()",
      "        }",
      "      } catch (error) {",
      "        json(res, 500, { error: String(error?.stack ?? error) })",
      "      }",
      "    },",
      "  })",
      "  ctx.effect(() => () => { unregister?.() })",
      "}",
    ].join('\n') + '\n'
    fs.writeFileSync(path.join(bridgeDir, 'index.js'), bridgeSource)
    const bridgeInstall = await run(NODE, [CLI, 'plugin', '--profile', PROFILE, 'add', bridgeDir], { cwd: temp, env })
    if (bridgeInstall.code !== 0) throw new Error('bridge plugin add failed: ' + bridgeInstall.stdout + bridgeInstall.stderr)

    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mockServer = http.createServer((req, res) => {
      if (req.method !== 'POST') { res.writeHead(404); res.end(); return }
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        let parsed = {}
        try { parsed = JSON.parse(body) } catch {}
        const messages = (parsed.messages ?? []).map(m => ({ role: m.role, content: m.content }))
        const toolNames = (parsed.tools ?? []).map(tool => tool.function?.name).filter(Boolean)
        const textOf = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text ?? '').join('') : ''
        // 真正的用户文本可能被额外的 system-reminder 消息包在后面，取最后一条非提醒的用户文本。
        const lastReal = [...messages.filter(m => m.role === 'user').map(m => textOf(m.content))].reverse().find(text => text.trim() !== '' && !text.trim().startsWith('<system-reminder>'))
        const wantsWrite = (lastReal ?? '').includes('PROBE-WRITE') && toolNames.includes('write')
        fs.appendFileSync(mockLog, JSON.stringify({ time: Date.now(), messages, toolNames, planned: wantsWrite ? 'write' : null }) + '\n')
        const created = Math.floor(Date.now() / 1000)
        const base = { id: 'chatcmpl-hist-' + created, object: 'chat.completion.chunk', created, model: parsed.model ?? 'mock-echo' }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
        const send = value => res.write('data: ' + JSON.stringify(value) + '\n\n')
        send({ ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })
        if (wantsWrite) {
          send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_probe_write', type: 'function', function: { name: 'write', arguments: '' } }] }, finish_reason: null }] })
          send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ file_path: 'hist-probe.txt', content: 'probe' }) } }] }, finish_reason: null }] })
          send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
        } else {
          send({ ...base, choices: [{ index: 0, delta: { content: '\u6536\u5230\uff0c\u5df2\u8bb0\u5f55\u3002' }, finish_reason: null }] })
          send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
        }
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve))
    const mockPort = mockServer.address().port
    const mockKey = crypto.randomBytes(16).toString('hex')

    const quote = value => JSON.stringify(value)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-history-mock"',
      '    model: "mock-echo"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: dsh-ghost-hive',
      '  config:',
      `    stateDir: ${quote(stateDir)}`,
      '- id: permission',
      '  config:',
      '    presets:',
      '      read-only:',
      '        sandbox: read-only',
      '        approval: ask',
      '      workspace-write:',
      '        sandbox: workspace-write',
      '        approval: never',
      '      danger-full-access:',
      '        sandbox: danger-full-access',
      '        approval: never',
      '    defaultPreset: workspace-write',
      '- insert:',
      '    - id: workspace-registry',
      '      name: "@deepseek-ai/dsh-workspace"',
      '    - id: hive-test-bridge',
      '      name: "hive-test-bridge"',
      '    - id: llm-pi-ai-hive-history-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-history-mock"',
      '        displayName: "Hive History Mock"',
      '        apiKeyEnv: "HIVE_MOCK_KEY"',
      '        api: "openai-completions"',
      `        baseURL: ${quote(`http://127.0.0.1:${mockPort}/v1`)}`,
      '        models:',
      '          - id: "mock-echo"',
      '            name: "Mock Echo"',
      '            contextWindow: 200000',
      '            maxTokens: 2048',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n'), { mode: 0o600 })

    const hostEnv = { ...env, HIVE_MOCK_KEY: mockKey }
    const port1 = await getFreePort()
    host = await startHost({ cwd: wsDir, overlayPath, port: port1, hostEnv, rawDir, label: 'host-1' })
    check('H01', '隔离 DSH Web Host 以生产插件启动', Boolean(host.url), { port: port1 })

    const launch = async port => {
      const token = new URL(host.url).searchParams.get('token')
      const response = await fetch('http://127.0.0.1:' + port + '/?token=' + encodeURIComponent(token), { redirect: 'manual' })
      return (response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie') ?? '').split(';')[0]
    }
    const bridgeAt = (port, cookie) => async (route, options = {}) => {
      const response = await fetch('http://127.0.0.1:' + port + '/hive-test' + route, {
        method: options.method ?? 'GET',
        headers: { cookie, ...(options.body ? { 'content-type': 'application/json' } : {}) },
        body: options.body ? JSON.stringify(options.body) : undefined,
      })
      const bodyText = await response.text()
      if (!response.ok) throw new Error('bridge ' + route + ' failed: ' + bodyText)
      return JSON.parse(bodyText)
    }
    const cookie1 = await launch(port1)
    const bridge1 = bridgeAt(port1, cookie1)
    const workspaceId = (await bridge1('/workspace', { method: 'POST', body: { path: wsDir } })).workspaceId
    const sessionId = (await bridge1('/create', { method: 'POST', body: { workspaceId } })).sessionId
    check('H02', '工作区已登记且原生会话创建成功', Boolean(workspaceId) && Boolean(sessionId), { workspaceId, sessionId })

    const markerText = `请记住代号 ${marker}，稍后我会再问。`
    await bridge1('/prompt', { method: 'POST', body: { sessionId, text: markerText } })
    await bridge1('/wait', { method: 'POST', body: { sessionId, timeoutMs: 120000 } })
    const page1 = JSON.stringify((await bridge1('/page?sessionId=' + encodeURIComponent(sessionId))).value)
    check('H03', '第一轮消息已持久化到原生会话历史', page1.includes(marker), { sessionId })

    const stop1 = await stopHost(host)
    host = null
    check('H04', '第一个宿主干净退出', Boolean(stop1) && stop1.code === 0, stop1)

    fs.rmSync(wsDir, { recursive: true, force: true })
    check('H05', '测试目录已真实移除', !fs.existsSync(wsDir), { path: wsDir })

    await sleep(500)
    const port2 = await getFreePort()
    host = await startHost({ cwd: temp, overlayPath, port: port2, hostEnv, rawDir, label: 'host-2' })
    const cookie2 = await launch(port2)
    const bridge2 = bridgeAt(port2, cookie2)
    const page2 = JSON.stringify((await bridge2('/page?sessionId=' + encodeURIComponent(sessionId))).value)
    check('H06', '重启后原会话历史仍可读，代号仍在', page2.includes(marker), { sessionId })

    // M0-03 的原始场景是「从原生列表打开会话」：重启后先重新打开原工作区，再续用会话。
    const existsBeforeReopen = fs.existsSync(wsDir)
    const reopen = await bridge2('/workspace', { method: 'POST', body: { path: wsDir } }).catch(error => ({ error: String(error?.message ?? error) }))
    check('H09a', '目录缺失时从列表重开被拒绝（宿主要求路径已存在）', !reopen?.workspaceId && !fs.existsSync(wsDir), { reopen, existsBeforeReopen, existsAfterReopen: fs.existsSync(wsDir) })
    check('H09', '续用与列表重开都不会自动重建已删除的工作目录', !fs.existsSync(wsDir), { path: wsDir })

    // 外部重建目录后再从列表打开，并用真实工具写入验证目录落点。
    fs.mkdirSync(wsDir, { recursive: true })
    const reopen2 = await bridge2('/workspace', { method: 'POST', body: { path: wsDir } }).catch(error => ({ error: String(error?.message ?? error) }))
    check('H09b', '外部重建目录后可从列表重新打开原工作区', Boolean(reopen2?.workspaceId), { reopen2 })
    await bridge2('/prompt', { method: 'POST', body: { sessionId, text: 'PROBE-WRITE 请在当前目录写一个文件。' } })
    await bridge2('/wait', { method: 'POST', body: { sessionId, timeoutMs: 120000 } })
    const probePath = path.join(wsDir, 'hist-probe.txt')
    check('H11', '续用回合的 write 工具调用真实落在原工作目录', fs.existsSync(probePath) && fs.readFileSync(probePath, 'utf8') === 'probe', { path: probePath })
    const elsewhere = [path.join(userHome, 'hist-probe.txt'), path.join(temp, 'hist-probe.txt')].filter(p => fs.existsSync(p))
    check('H12', '写入没有落到其它目录', elsewhere.length === 0, { elsewhere })

    await bridge2('/prompt', { method: 'POST', body: { sessionId, text: '代号是什么？' } })
    await bridge2('/wait', { method: 'POST', body: { sessionId, timeoutMs: 120000 } })
    const page3 = JSON.stringify((await bridge2('/page?sessionId=' + encodeURIComponent(sessionId))).value)
    check('H07', '新回合追加到同一会话（不是新会话）', page3.includes('代号是什么') && page3.includes(marker), {})
    const mockLines = fs.readFileSync(mockLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const second = mockLines.at(-1)
    check('H08', '第二次模型请求携带重启前的上下文', JSON.stringify(second?.messages ?? []).includes(marker), { requests: mockLines.length })
    check('H10', '已安装 Host 与日用 profile 逐字节不变', JSON.stringify(before) === JSON.stringify(fingerprintHost()), {})

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.history-recovery-host-evidence.v1', task: 'M0-03 · session history after directory removal', runId, profile: PROFILE, marker, sessionId, result: exitCode === 0 ? 'pass' : 'fail', checks, failures }
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.history-recovery-host-evidence.v1', task: 'M0-03 · session history after directory removal', runId, marker, result: 'error', error: String(error?.stack ?? error), checks, failures }
  } finally {
    if (host) await stopHost(host)
    if (mockServer) await new Promise(resolve => mockServer.close(resolve))
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  const evidencePath = path.join(REPO, 'docs/evidence-history-recovery', 'evidence.json')
  fs.mkdirSync(path.dirname(evidencePath), { recursive: true })
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n')
  for (const item of evidence.checks) process.stdout.write(`${item.pass ? 'PASS' : 'FAIL'} ${item.id} ${item.description}\n`)
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write(`RESULT ${evidence.result} (${evidence.checks.filter(item => item.pass).length}/${evidence.checks.length} checks)\n` + `evidence: ${evidencePath}\n`)
  return exitCode
}

const exitCode = await main()
process.exit(exitCode)
