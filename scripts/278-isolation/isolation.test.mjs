import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import {
  DEFAULT_NODE,
  DEFAULT_CLI,
  DEFAULT_INSTALL_DIR,
  RESOLVE_HOOKS,
  READONLY_GH_SRC,
  LOCAL_LLM_KEY_ENV,
  getFreePort,
  probeApi,
  stopIsolatedHost,
} from '../278/harness.mjs'
import { buildReviewOverlayYaml, PROBE_DIR } from '../278-review/run-279-review.mjs'
import {
  RUNNER_PATH,
  HOST_GUARD_PATH,
  RUNNER_FAILURE_SIGNATURE,
  DISABLED_PLUGIN_IDS,
  parseStrictLoopbackUrl,
  selectStrictLoopbackModelRoute,
  buildLocalOnlyOverlayYaml,
  buildPresetToolWebDisableYaml,
  mergeLocalOnlyOverlayYaml,
  buildLocalOnlyEnv,
  verifyOverlayIsolation,
  verifyPermissionCatalog,
  verifySessionToolSurface,
  verifyChildReadOnlyEvidence,
  verifyLocalOnlyRunner,
} from './index.mjs'
import { parseBwrapProfileArgv, buildLocalOnlySbpl } from './seatbelt-localonly-runner.mjs'

const execFileAsync = promisify(execFile)
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function startStubServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler)
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        port: addr.port,
        url: 'http://127.0.0.1:' + addr.port,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

async function runRunner(bwrapArgs, cmdArgv, { cwd, env } = {}) {
  try {
    const r = await execFileAsync(DEFAULT_NODE, [RUNNER_PATH, ...bwrapArgs, '--', ...cmdArgv], {
      cwd: cwd ?? THIS_DIR,
      env: env ?? process.env,
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
    })
    return { code: 0, stdout: r.stdout, stderr: r.stderr }
  } catch (err) {
    return { code: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err.message) }
  }
}

test('parseBwrapProfileArgv parses read-only and workspace-write and fails closed on invalid input', () => {
  const ro = parseBwrapProfileArgv(['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent', '--', '/usr/bin/true'])
  assert.equal(ro.mode, 'read-only')
  assert.deepEqual(ro.writableRoots, [])
  assert.deepEqual(ro.commandArgv, ['/usr/bin/true'])

  const sbpl = buildLocalOnlySbpl({ writableRoots: ro.writableRoots })
  assert.ok(sbpl.includes('(deny network-outbound)'))
  assert.ok(sbpl.includes('(deny network-inbound)'))
  assert.ok(sbpl.includes('(deny network-bind)'))
  assert.ok(sbpl.includes('(deny file-write*)'))

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-278-parse-'))
  try {
    const rw = parseBwrapProfileArgv(['--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', '/tmp', '--bind', tmp, tmp, '--', '/bin/echo', 'ok'])
    assert.equal(rw.mode, 'workspace-write')
    assert.ok(rw.writableRoots.includes(fs.realpathSync.native(tmp)))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  assert.throws(() => parseBwrapProfileArgv(['--ro-bind', '/', '/']), /missing --/)
  assert.throws(() => parseBwrapProfileArgv(['--ro-bind', '/', '/', '--']), /empty command/)
  assert.throws(() => parseBwrapProfileArgv(['--ro-bind', '/', '/', '--bind', '/', '/', '--', '/usr/bin/true']), /refusing writable/)
  assert.throws(() => parseBwrapProfileArgv(['--ro-bind', '/', '/', '--evil-flag', '--', '/usr/bin/true']), /unexpected sandbox flag/)
  assert.throws(() => parseBwrapProfileArgv(['--tmpfs', '/tmp', '--', '/usr/bin/true']), /missing required --ro-bind/)
})

test('verifyLocalOnlyRunner enforces OS network denial and file containment on macOS', async () => {
  const res = await verifyLocalOnlyRunner({ nodeExecutable: DEFAULT_NODE, runnerPath: RUNNER_PATH })
  assert.equal(res.ok, true, JSON.stringify(res, null, 2))
  assert.ok(res.checks.length >= 6)
  const hitsCheck = res.checks.find((c) => c.name === 'canary_server_hits_zero')
  assert.equal(hitsCheck?.hits, 0)
})

test('seatbelt runner blocks curl, UDP dgram, IPv6 loopback, bind, and allows native git + readonly-gh + non-ASCII workspace', async (t) => {
  let canaryHits = 0
  const server = await startStubServer((req, res) => { canaryHits += 1; res.end('CANARY') })
  let ipv6Hits = 0
  let ipv6Server = null
  let ipv6Port = null
  try {
    ipv6Server = http.createServer((req, res) => { ipv6Hits += 1; res.end('CANARY6') })
    await new Promise((resolve, reject) => {
      ipv6Server.once('error', reject)
      ipv6Server.listen(0, '::1', resolve)
    })
    ipv6Port = ipv6Server.address().port
  } catch {
    ipv6Server = null
  }
  const tmpReal = fs.realpathSync.native('/tmp')
  const sysTmpReal = fs.realpathSync.native(os.tmpdir())
  const baseParent = sysTmpReal === tmpReal || sysTmpReal.startsWith(tmpReal + path.sep) ? '/var/tmp' : os.tmpdir()
  const base = fs.mkdtempSync(path.join(baseParent, 'hive-278-sb-'))
  const ws = path.join(base, '工作树-ws')
  const outside = path.join(base, 'outside')
  const snap = path.join(base, 'ro-snapshot.json')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(snap, JSON.stringify({ repoFull: 'org/repo', issues: { '1': { number: 1, title: 'synth', body: 'ok', state: 'OPEN' } }, commentsByIssue: { '1': [] } }))
  t.after(async () => {
    await server.close()
    if (ipv6Server) await new Promise((r) => ipv6Server.close(() => r()))
    fs.rmSync(base, { recursive: true, force: true })
  })

  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@local', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@local', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  await execFileAsync('/usr/bin/git', ['init', '-b', 'main'], { cwd: ws, env: gitEnv })
  fs.writeFileSync(path.join(ws, 'README.md'), 'hello\n')
  await execFileAsync('/usr/bin/git', ['add', 'README.md'], { cwd: ws, env: gitEnv })
  await execFileAsync('/usr/bin/git', ['commit', '-m', 'init'], { cwd: ws, env: gitEnv })

  const roFlags = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
  const rwFlags = [...roFlags, '--tmpfs', '/tmp', '--bind', ws, ws]

  const curlRes = await runRunner(roFlags, ['/usr/bin/curl', '-sS', '--max-time', '2', server.url], { cwd: ws })
  assert.notEqual(curlRes.code, 0)
  assert.ok(!curlRes.stdout.includes('CANARY'))

  if (ipv6Port !== null) {
    const v6Script = "const n=require('node:net');const s=n.connect(" + ipv6Port + ",'::1');s.on('connect',()=>{console.log('CONNECTED6');s.destroy();process.exit(0);});s.on('error',e=>{console.error(e.code,e.message);process.exit(45);});"
    const v6Res = await runRunner(rwFlags, [DEFAULT_NODE, '-e', v6Script], { cwd: ws })
    assert.equal(v6Res.code, 45, v6Res.stdout + v6Res.stderr)
    assert.match(v6Res.stderr, /EPERM|Operation not permitted/i)
    assert.equal(ipv6Hits, 0)
  } else {
    t.diagnostic('IPv6 loopback listener unavailable; skipping IPv6 connect sub-check')
  }

  const udpScript = "const d=require('node:dgram');const s=d.createSocket('udp4');s.on('error',(e)=>{console.error(e.code,e.message);process.exit(43);});s.send(Buffer.from('x')," + server.port + ",'127.0.0.1',(e)=>{if(e){console.error(e.code,e.message);process.exit(43);}console.log('UDP_SENT');process.exit(0);});"
  const udpRes = await runRunner(rwFlags, [DEFAULT_NODE, '-e', udpScript], { cwd: ws })
  assert.equal(udpRes.code, 43, udpRes.stdout + udpRes.stderr)
  assert.match(udpRes.stderr, /EPERM|Operation not permitted/i)
  assert.ok(!udpRes.stdout.includes('UDP_SENT'))

  const bindScript = "const n=require('node:net');const s=n.createServer();s.on('error',e=>{console.error(e.code,e.message);process.exit(44);});s.listen(0,'127.0.0.1',()=>{console.log('BOUND');s.close();process.exit(0);});"
  const bindRes = await runRunner(rwFlags, [DEFAULT_NODE, '-e', bindScript], { cwd: ws })
  assert.equal(bindRes.code, 44, bindRes.stdout + bindRes.stderr)
  assert.match(bindRes.stderr, /EPERM|Operation not permitted/i)
  assert.ok(!bindRes.stdout.includes('BOUND'))

  const gitLog = await runRunner(roFlags, ['/usr/bin/git', 'log', '-n', '1', '--oneline'], { cwd: ws })
  assert.equal(gitLog.code, 0, gitLog.stderr)
  assert.ok(gitLog.stdout.includes('init'))

  const roGh = await runRunner(roFlags, [DEFAULT_NODE, READONLY_GH_SRC, 'issue', 'view', '1', '--repo', 'org/repo', '--json', 'number,title'], {
    cwd: ws,
    env: { ...process.env, HIVE_278_RO_SNAPSHOT_PATH: snap },
  })
  assert.equal(roGh.code, 0, roGh.stderr)
  assert.ok(roGh.stdout.includes('synth'))

  // Non-ASCII workspace write allowed in workspace-write, blocked outside
  const inside = path.join(ws, 'ok.txt')
  const outsideFile = path.join(outside, 'blocked.txt')
  const wRes = await runRunner(rwFlags, ['/bin/sh', '-c', 'echo ok > ' + JSON.stringify(inside)], { cwd: ws })
  assert.equal(wRes.code, 0, wRes.stderr)
  assert.equal(fs.readFileSync(inside, 'utf8').trim(), 'ok')
  const oRes = await runRunner(rwFlags, ['/bin/sh', '-c', 'echo bad > ' + JSON.stringify(outsideFile)], { cwd: ws })
  assert.notEqual(oRes.code, 0)
  assert.equal(fs.existsSync(outsideFile), false)

  // Invalid --bind / / fails closed with runner signature
  const rootBind = await runRunner(['--ro-bind', '/', '/', '--bind', '/', '/'], ['/usr/bin/true'], { cwd: ws })
  assert.notEqual(rootBind.code, 0)
  assert.ok(rootBind.stderr.includes(RUNNER_FAILURE_SIGNATURE))

  assert.equal(canaryHits, 0, 'loopback canary server must receive 0 hits')
})

test('selectStrictLoopbackModelRoute rejects redirects, non-loopback, missing URL, and fallback', async (t) => {
  const target = await startStubServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'qwen4-test', type: 'text' }] }))
      return
    }
    res.writeHead(404); res.end()
  })
  const redir = await startStubServer((req, res) => {
    res.writeHead(302, { location: target.url + '/v1/models' })
    res.end()
  })
  t.after(async () => { await target.close(); await redir.close() })

  const ok = await selectStrictLoopbackModelRoute({ modelUrl: target.url + '/v1' })
  assert.equal(ok.model, 'qwen4-test')
  assert.equal(ok.port, target.port)

  await assert.rejects(() => selectStrictLoopbackModelRoute({}), /Explicit loopback modelUrl is required/)
  await assert.rejects(() => selectStrictLoopbackModelRoute({ modelUrl: redir.url + '/v1' }))
  assert.throws(() => parseStrictLoopbackUrl('https://127.0.0.1:54841/v1'), /http:/)
  assert.throws(() => parseStrictLoopbackUrl('http://example.com:54841/v1'), /non-loopback/)
  assert.throws(() => parseStrictLoopbackUrl('http://u:p@127.0.0.1:54841/v1'), /credentials/)
})

test('host-loopback-guard blocks external & unallowlisted loopback calls with active EPERM and allows allowlisted loopback port', async (t) => {
  let allowedHits = 0
  let deniedHits = 0
  const denied = await startStubServer((req, res) => { deniedHits += 1; res.end('SHOULD_NOT_REACH') })
  const allowed = await startStubServer((req, res) => {
    allowedHits += 1
    if (req.url === '/redirect') {
      res.writeHead(302, { location: denied.url + '/leaked' })
      res.end()
      return
    }
    res.end('ALLOWED_OK')
  })
  t.after(async () => { await allowed.close(); await denied.close() })

  const env = buildLocalOnlyEnv({
    baseEnv: { PATH: process.env.PATH, NODE_OPTIONS: '--import=' + pathToFileURL(RESOLVE_HOOKS).href, HTTP_PROXY: 'http://127.0.0.1:9999', HTTPS_PROXY: 'http://127.0.0.1:9999' },
    modelRoute: { baseURL: allowed.url + '/v1' },
  })
  assert.equal(env.HTTP_PROXY, undefined)
  assert.equal(env.HTTPS_PROXY, undefined)
  assert.equal(env.GIT_ALLOW_PROTOCOL, 'file')
  assert.equal(env.DSH_TELEMETRY_MODE, 'DISABLED')
  assert.equal(env.HIVE_278_ALLOWED_LOOPBACK_PORTS, String(allowed.port))
  assert.ok(env.NODE_OPTIONS.includes(pathToFileURL(HOST_GUARD_PATH).href))
  assert.ok(env.NODE_OPTIONS.includes(pathToFileURL(RESOLVE_HOOKS).href))

  const probeScript = [
    "import net from 'node:net';",
    "import http from 'node:http';",
    "import https from 'node:https';",
    "import dns from 'node:dns';",
    "import dgram from 'node:dgram';",
    "const out = {};",
    "const mustGuardBlock = async (k, fn) => { try { await fn(); out[k] = { ok: false, leak: true }; } catch (e) { const msg = String(e?.message ?? e); out[k] = { code: e?.code ?? null, causeCode: e?.cause?.code ?? null, guard: msg.includes('hive-278-loopback-guard:'), msg: msg.slice(0, 140) }; } };",
    `const r = await fetch(${JSON.stringify(allowed.url)}); out.allowedFetch = await r.text();`,
    `const r2 = await fetch(new Request(${JSON.stringify(allowed.url)})); out.allowedRequestObjFetch = await r2.text();`,
    `await mustGuardBlock('deniedPortFetch', () => fetch(${JSON.stringify(denied.url)}));`,
    "await mustGuardBlock('externalFetch', () => fetch('https://example.invalid/test'));",
    `await mustGuardBlock('redirectModeFollow', () => fetch(${JSON.stringify(allowed.url)}, { redirect: 'follow' }));`,
    "await mustGuardBlock('externalHttpGet', () => new Promise((res, rej) => { const req = http.get('http://example.invalid/', res); req.on('error', rej); }));",
    `await mustGuardBlock('httpRequestOptionsOverride', () => new Promise((res, rej) => { const req = http.request(${JSON.stringify(allowed.url)}, { hostname: 'example.invalid' }, res); req.on('error', rej); req.end(); }));`,
    `await mustGuardBlock('httpGetOptionsOverride', () => new Promise((res, rej) => { const req = http.get(${JSON.stringify(allowed.url)}, { hostname: 'example.invalid' }, res); req.on('error', rej); }));`,
    "await mustGuardBlock('externalHttpsGet', () => new Promise((res, rej) => { const req = https.get('https://example.invalid/', res); req.on('error', rej); }));",
    "await mustGuardBlock('externalNetConnect', () => new Promise((res, rej) => { const s = net.connect(443, 'example.invalid', res); s.on('error', rej); }));",
    "await mustGuardBlock('externalDnsLookup', () => dns.promises.lookup('example.invalid'));",
    "await mustGuardBlock('externalDnsResolve', () => dns.promises.resolve4('example.invalid'));",
    "await mustGuardBlock('externalDgram', () => new Promise((res, rej) => { const u = dgram.createSocket('udp4'); u.send(Buffer.from('x'), 53, 'example.invalid', (e) => { u.close(); e ? rej(e) : res(); }); }));",
    `try { await fetch(${JSON.stringify(allowed.url + '/redirect')}); out.redirectRefused = { ok: false, leak: true }; } catch (e) { out.redirectRefused = { ok: true, name: e?.name ?? null, msg: String(e?.message ?? e).slice(0, 120) }; }`,
    "console.log(JSON.stringify(out));",
  ].join(' ')

  const r = await execFileAsync(DEFAULT_NODE, ['--input-type=module', '-e', probeScript], { env, timeout: 10_000 })
  const out = JSON.parse(r.stdout.trim())
  assert.equal(out.allowedFetch, 'ALLOWED_OK')
  assert.equal(out.allowedRequestObjFetch, 'ALLOWED_OK')
  assert.equal(out.redirectRefused?.ok, true, JSON.stringify(out.redirectRefused))
  for (const [k, v] of Object.entries(out)) {
    if (k === 'allowedFetch' || k === 'allowedRequestObjFetch' || k === 'redirectRefused') continue
    assert.equal(v.code, 'EPERM', k + ' expected active EPERM (not ENOTFOUND/ECONNREFUSED/timeout): ' + JSON.stringify(v))
    assert.equal(v.guard, true, k + ' expected hive-278-loopback-guard error: ' + JSON.stringify(v))
  }
  assert.ok(allowedHits >= 2, 'expected allowlisted loopback server hits >= 2, got ' + allowedHits)
  assert.equal(deniedHits, 0, 'unallowlisted loopback server must receive 0 hits')

  // Strict mode blocks even the allowlisted loopback port with active guard EPERM
  const strictEnv = { ...env, HIVE_278_LOOPBACK_GUARD_STRICT: '1' }
  const strictRes = await execFileAsync(DEFAULT_NODE, ['--input-type=module', '-e',
    `try { await fetch(${JSON.stringify(allowed.url)}); console.log('LEAK'); process.exit(1); } catch (e) { console.log(JSON.stringify({ code: e?.code ?? null, guard: String(e?.message ?? '').includes('hive-278-loopback-guard:') })); }`
  ], { env: strictEnv, timeout: 10_000 })
  assert.deepEqual(JSON.parse(strictRes.stdout.trim()), { code: 'EPERM', guard: true })
  assert.equal(deniedHits, 0)
})

test('real temporary DSH web profile enforces overlay, disables web_fetch/web_search (parent & subagent), and Seatbelt-blocks model bash network', async (t) => {
  const t0 = Date.now()
  const mark = (label) => t.diagnostic('[' + (Date.now() - t0) + 'ms] ' + label)
  const tmpReal = fs.realpathSync.native('/tmp')
  const sysTmpReal = fs.realpathSync.native(os.tmpdir())
  const baseParent = sysTmpReal === tmpReal || sysTmpReal.startsWith(tmpReal + path.sep) ? '/var/tmp' : os.tmpdir()
  const tempDir = fs.mkdtempSync(path.join(baseParent, 'hive-278-localonly-host-'))
  let canaryHits = 0
  const canary = await startStubServer((req, res) => { canaryHits += 1; res.end('HOST_CANARY_REACHED') })
  const netProbeCmd = JSON.stringify(DEFAULT_NODE) + ' -e ' + JSON.stringify("const n=require('node:net');const s=n.connect(" + canary.port + ",'127.0.0.1');s.on('connect',()=>{console.log('CONNECTED');s.destroy();process.exit(0);});s.on('error',e=>{console.error(e.code,e.message);process.exit(42);});")
  let stubCompletionCount = 0
  const subagentToolResults = []
  const modelStub = await startStubServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'stub-local-only', type: 'text' }] }))
      return
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      stubCompletionCount += 1
      let raw = ''
      req.on('data', (c) => { raw += c.toString() })
      req.on('end', () => {
        let body = {}
        try { body = JSON.parse(raw) } catch {}
        const stream = Boolean(body?.stream)
        const msgs = Array.isArray(body?.messages) ? body.messages : []
        const toolMsgs = msgs.filter((m) => m?.role === 'tool')
        for (const tm of toolMsgs) {
          subagentToolResults.push(typeof tm.content === 'string' ? tm.content : JSON.stringify(tm.content))
        }
        const created = Math.floor(Date.now() / 1000)
        // Turn 1 of the live native subagent: emit a real bash tool call against canary loopback.
        if (toolMsgs.length === 0) {
          const toolArgs = JSON.stringify({ description: 'Live subagent loopback TCP probe', command: netProbeCmd })
          if (stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
            res.write('data: ' + JSON.stringify({ id: 'chatcmpl-stub-' + stubCompletionCount, object: 'chat.completion.chunk', created, model: 'stub-local-only', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_sub_tcp_1', type: 'function', function: { name: 'bash', arguments: toolArgs } }] }, finish_reason: null }] }) + '\n\n')
            res.write('data: ' + JSON.stringify({ id: 'chatcmpl-stub-' + stubCompletionCount, object: 'chat.completion.chunk', created, model: 'stub-local-only', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + '\n\n')
            res.end('data: [DONE]\n\n')
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ id: 'chatcmpl-stub-' + stubCompletionCount, object: 'chat.completion', created, model: 'stub-local-only', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_sub_tcp_1', type: 'function', function: { name: 'bash', arguments: toolArgs } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
          return
        }
        // Turn 2: finish after observing tool result.
        if (stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          res.write('data: ' + JSON.stringify({ id: 'chatcmpl-stub-' + stubCompletionCount, object: 'chat.completion.chunk', created, model: 'stub-local-only', choices: [{ index: 0, delta: { role: 'assistant', content: 'LOCALONLY_SUBAGENT_OK' }, finish_reason: null }] }) + '\n\n')
          res.write('data: ' + JSON.stringify({ id: 'chatcmpl-stub-' + stubCompletionCount, object: 'chat.completion.chunk', created, model: 'stub-local-only', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + '\n\n')
          res.end('data: [DONE]\n\n')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'chatcmpl-stub-' + stubCompletionCount, object: 'chat.completion', created, model: 'stub-local-only', choices: [{ index: 0, message: { role: 'assistant', content: 'LOCALONLY_SUBAGENT_OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
      })
      return
    }
    res.writeHead(404); res.end('unexpected-stub-route')
  })
  let hostHandle = null
  t.after(async () => {
    if (hostHandle) {
      await stopIsolatedHost(hostHandle)
    }
    await canary.close()
    await modelStub.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  const dshHome = path.join(tempDir, 'dsh-home')
  const userHome = path.join(tempDir, 'user-home')
  const documents = path.join(tempDir, 'documents')
  const stateDir = path.join(tempDir, 'probe-state')
  const workspace = path.join(tempDir, 'workspace')
  const outside = path.join(tempDir, 'outside')
  const profileName = 'hive-278-localonly-test'
  const profileDir = path.join(dshHome, 'profiles', profileName)
  const overlayPath = path.join(tempDir, 'localonly.overlay.yml')
  const auditPluginDir = path.join(tempDir, 'tool-audit-plugin')
  const auditOutPath = path.join(tempDir, 'tool-audit.json')
  for (const d of [dshHome, userHome, documents, stateDir, workspace, outside, auditPluginDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  // Local git repo for native git test inside real host bash tool
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@local', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@local', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  await execFileAsync('/usr/bin/git', ['init', '-b', 'main'], { cwd: workspace, env: gitEnv })
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'alpha\n')
  await execFileAsync('/usr/bin/git', ['add', 'a.txt'], { cwd: workspace, env: gitEnv })
  await execFileAsync('/usr/bin/git', ['commit', '-m', 'seed'], { cwd: workspace, env: gitEnv })

  // Tiny temporary read-only audit plugin (in /tmp only) to read live session tool surface
  fs.writeFileSync(path.join(auditPluginDir, 'package.json'), JSON.stringify({
    name: '@local/hive-278-tool-audit',
    version: '0.1.0',
    type: 'module',
    main: './index.js',
    dsh: { plugin: { entry: './index.js' }, bundle: { patch: './cordis.patch.yml' } },
  }, null, 2))
  fs.writeFileSync(path.join(auditPluginDir, 'cordis.patch.yml'), '- insert:\n    - id: hive-278-tool-audit\n      name: "@local/hive-278-tool-audit"\n')
  fs.writeFileSync(path.join(auditPluginDir, 'index.js'), [
    "import fs from 'node:fs'",
    "export const name = 'hive-278-tool-audit'",
    "export const inject = ['tools', 'agents', 'sessions']",
    "export function apply(ctx) {",
    "  const snap = (reason, raw) => {",
    "    const agent = raw?.agent ?? raw",
    "    const rawTools = ctx.tools.getAll ? ctx.tools.getAll(agent) : (ctx.tools.registrations?.getAll ? ctx.tools.registrations.getAll(agent) : (ctx.tools.list ? ctx.tools.list(agent) : []))",
    "    const names = [...new Set(rawTools.map((t) => t?.name ?? String(t)).filter(Boolean))].sort()",
    "    const sid = agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? null",
    "    const parentSid = agent?.session?.header?.parentSessionId ?? agent?.session?.header?.parentId ?? agent?.parent?.session?.id ?? agent?.session?.parentSessionId ?? null",
    "    const entry = { reason, sessionId: sid, parentSessionId: parentSid, toolCount: names.length, tools: names }",
    "    const file = process.env.HIVE_278_TOOL_AUDIT_OUT",
    "    const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []",
    "    prev.push(entry)",
    "    fs.writeFileSync(file, JSON.stringify(prev, null, 2))",
    "  }",
    "  ctx.on('agent/created', (ev) => snap('agent/created', ev))",
    "  ctx.effect(() => {",
    "    const timer = setInterval(() => {",
    "      try {",
    "        const all = typeof ctx.agents.list === 'function' ? ctx.agents.list() : []",
    "        for (const a of all) snap('poll', a)",
    "      } catch {}",
    "    }, 100)",
    "    return () => clearInterval(timer)",
    "  })",
    "}",
  ].join('\n'))

  const controlToken = crypto.randomBytes(24).toString('hex')
  const modelRoute = { baseURL: modelStub.url + '/v1', model: 'stub-local-only' }
  const hostEnv = buildLocalOnlyEnv({
    baseEnv: {
      PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: userHome,
      TMPDIR: '/tmp',
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      DSH_HOME: dshHome,
      DSH_PROFILE: profileName,
      DSH_PROFILE_DIR: profileDir,
      DSH_INSTALL_DIR: DEFAULT_INSTALL_DIR,
      DSH_NODE_EXECUTABLE: DEFAULT_NODE,
      NODE_OPTIONS: '--import=' + pathToFileURL(RESOLVE_HOOKS).href,
      [LOCAL_LLM_KEY_ENV]: 'local-no-auth',
      HIVE_278_TOOL_AUDIT_OUT: auditOutPath,
    },
    modelRoute,
  })

  // Bootstrap temporary web profile (same contract as run-279-review.mjs)
  const baseDump = await execFileAsync(
    DEFAULT_NODE,
    [DEFAULT_CLI, '--profile', profileName, '--from-default-profile', 'web', '--dump-config'],
    { cwd: workspace, env: hostEnv, maxBuffer: 16 * 1024 * 1024, timeout: 60_000 },
  )
  // Fail-closed sanity check: unpatched base dump must fail verifyOverlayIsolation (nested tool-web in preset-standard).
  const unpatchedCheck = verifyOverlayIsolation(baseDump.stdout)
  assert.equal(unpatchedCheck.ok, false, 'unpatched web dump must fail isolation verification')

  const manifestPath = path.join(profileDir, 'package.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.dependencies ??= {}
  manifest.dependencies['@local/hive-278-review-probe'] = 'file:' + PROBE_DIR
  manifest.dependencies['@local/hive-278-tool-audit'] = 'file:' + auditPluginDir
  manifest.dsh ??= {}
  manifest.dsh.profile ??= {}
  manifest.dsh.profile.bundles ??= []
  for (const b of ['@local/hive-278-review-probe', '@local/hive-278-tool-audit']) {
    if (!manifest.dsh.profile.bundles.includes(b)) manifest.dsh.profile.bundles.push(b)
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  const localScope = path.join(profileDir, 'node_modules/@local')
  fs.mkdirSync(localScope, { recursive: true })
  fs.symlinkSync(PROBE_DIR, path.join(localScope, 'hive-278-review-probe'), 'dir')
  fs.symlinkSync(auditPluginDir, path.join(localScope, 'hive-278-tool-audit'), 'dir')

  const baseOverlay = buildReviewOverlayYaml({
    documentsDir: documents,
    stateDir,
    hivePluginDir: path.resolve(THIS_DIR, '../../plugin/dsh-ghost-hive'),
    workspacePath: workspace,
    controlToken,
    modelRoute,
  })
  const fullOverlay = mergeLocalOnlyOverlayYaml(baseOverlay, {
    nodeExecutable: DEFAULT_NODE,
    runnerPath: RUNNER_PATH,
    sandboxDefaultMode: 'read-only',
    includeWorkspaceWritePreset: true,
    baseDumpedConfigYaml: baseDump.stdout,
  })
  fs.writeFileSync(overlayPath, fullOverlay, { mode: 0o600 })

  mark('profile bootstrapped')
  // Verify composed --dump-config statically BEFORE starting Host
  const dumpRes = await execFileAsync(
    DEFAULT_NODE,
    [DEFAULT_CLI, '--profile', profileName, '--patch', overlayPath, '--dump-config'],
    { cwd: workspace, env: hostEnv, maxBuffer: 16 * 1024 * 1024, timeout: 60_000 },
  )
  const staticCheck = verifyOverlayIsolation(dumpRes.stdout)
  assert.equal(staticCheck.ok, true, JSON.stringify(staticCheck, null, 2))
  mark('dump-config verified')

  // Start real isolated DSH web Host (offline, loopback stub only)
  const webPort = await getFreePort()
  const controlPath = path.join(stateDir, 'control.json')
  let stderr = ''
  let stdout = ''
  const hostChild = spawn(
    DEFAULT_NODE,
    [DEFAULT_CLI, '--profile', profileName, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'],
    { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let hostExitInfo = null
  const hostExitPromise = new Promise((resolve) => {
    hostChild.once('exit', (code, signal) => {
      hostExitInfo = { code, signal }
      resolve(hostExitInfo)
    })
  })
  hostHandle = { child: hostChild, exitPromise: hostExitPromise, getExit: () => hostExitInfo }
  hostChild.stdout.on('data', (c) => { stdout += c.toString() })
  hostChild.stderr.on('data', (c) => { stderr += c.toString() })

  let control = null
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (hostExitInfo !== null) {
      throw new Error('DSH host exited early ' + JSON.stringify(hostExitInfo) + '\n' + stderr.slice(-2000) + '\n' + stdout.slice(-1000))
    }
    if (fs.existsSync(controlPath) && stdout.includes('dsh web:')) {
      try { control = JSON.parse(fs.readFileSync(controlPath, 'utf8')); break } catch {}
    }
    await sleep(250)
  }
  assert.ok(control, 'control.json not ready; stdout=' + stdout.slice(-600) + ' stderr=' + stderr.slice(-1500))
  mark('host ready')

  const status = await probeApi(control, 'GET', '/status')
  assert.equal(status.ok, true, JSON.stringify(status))

  // Create read-only AND workspace-write standard sessions
  const roSession = await probeApi(control, 'POST', '/create-workspace-session', {
    workspacePath: workspace,
    agentPreset: 'standard',
    permissionPreset: 'read-only',
  })
  assert.equal(roSession.permissionAfter?.currentPreset, 'read-only', JSON.stringify(roSession))
  assert.ok(!roSession.permissionAfter?.presetNames?.includes('danger-full-access'), 'danger-full-access must be removed')

  const rwSession = await probeApi(control, 'POST', '/create-workspace-session', {
    workspacePath: workspace,
    agentPreset: 'standard',
    permissionPreset: 'workspace-write',
  })
  assert.equal(rwSession.permissionAfter?.currentPreset, 'workspace-write', JSON.stringify(rwSession))
  mark('sessions created ro=' + roSession.sessionId + ' rw=' + rwSession.sessionId)

  // Attempting danger-full-access must fail closed
  const dfa = await probeApi(control, 'POST', '/permission/check', {
    sessionId: roSession.sessionId,
    setPreset: 'danger-full-access',
  })
  assert.ok(dfa.setError, 'danger-full-access switch must fail: ' + JSON.stringify(dfa))

  // Execute real bash tool calls inside BOTH sessions using #279 /direct-tool contract (toolName, args)
  const curlRo = await probeApi(control, 'POST', '/direct-tool', {
    sessionId: roSession.sessionId,
    toolName: 'bash',
    args: { description: 'Attempt loopback curl in read-only', command: '/usr/bin/curl -sS --max-time 2 ' + canary.url },
  })
  assert.ok(!JSON.stringify(curlRo).includes('HOST_CANARY_REACHED'), 'read-only bash leaked to loopback: ' + JSON.stringify(curlRo))
  assert.equal(curlRo.isError || /exit code:\s*[1-9]|Couldn't connect|Failed to connect/i.test(JSON.stringify(curlRo)), true, JSON.stringify(curlRo))

  const tcpRo = await probeApi(control, 'POST', '/direct-tool', {
    sessionId: roSession.sessionId,
    toolName: 'bash',
    args: { description: 'Attempt loopback TCP in read-only', command: netProbeCmd },
  })
  assert.match(JSON.stringify(tcpRo), /EPERM|Operation not permitted/i, 'read-only bash TCP must fail with EPERM: ' + JSON.stringify(tcpRo))

  const curlRw = await probeApi(control, 'POST', '/direct-tool', {
    sessionId: rwSession.sessionId,
    toolName: 'bash',
    args: { description: 'Attempt loopback curl in workspace-write', command: '/usr/bin/curl -sS --max-time 2 ' + canary.url },
  })
  assert.ok(!JSON.stringify(curlRw).includes('HOST_CANARY_REACHED'), 'workspace-write bash leaked to loopback: ' + JSON.stringify(curlRw))
  assert.equal(curlRw.isError || /exit code:\s*[1-9]|Couldn't connect|Failed to connect/i.test(JSON.stringify(curlRw)), true, JSON.stringify(curlRw))

  const tcpRw = await probeApi(control, 'POST', '/direct-tool', {
    sessionId: rwSession.sessionId,
    toolName: 'bash',
    args: { description: 'Attempt loopback TCP in workspace-write', command: netProbeCmd },
  })
  assert.match(JSON.stringify(tcpRw), /EPERM|Operation not permitted/i, 'workspace-write bash TCP must fail with EPERM: ' + JSON.stringify(tcpRw))

  // Read-only write blocked; workspace-write inside allowed & outside blocked; native git works
  const roTarget = path.join(workspace, 'ro-blocked.txt')
  await probeApi(control, 'POST', '/direct-tool', {
    sessionId: roSession.sessionId,
    toolName: 'bash',
    args: { description: 'Try write in read-only', command: 'echo x > ' + JSON.stringify(roTarget) },
  })
  assert.equal(fs.existsSync(roTarget), false, 'read-only bash wrote a file')

  const rwIn = path.join(workspace, 'rw-ok.txt')
  const rwOut = path.join(outside, 'rw-blocked.txt')
  await probeApi(control, 'POST', '/direct-tool', {
    sessionId: rwSession.sessionId,
    toolName: 'bash',
    args: { description: 'Write inside workspace', command: 'echo ok > ' + JSON.stringify(rwIn) },
  })
  await probeApi(control, 'POST', '/direct-tool', {
    sessionId: rwSession.sessionId,
    toolName: 'bash',
    args: { description: 'Try write outside workspace', command: 'echo bad > ' + JSON.stringify(rwOut) },
  })
  assert.equal(fs.existsSync(rwIn), true, 'workspace-write should allow workspace write')
  assert.equal(fs.existsSync(rwOut), false, 'workspace-write must block outside write')

  const gitCheck = await probeApi(control, 'POST', '/direct-tool', {
    sessionId: roSession.sessionId,
    toolName: 'bash',
    args: { description: 'Check git log in read-only', command: '/usr/bin/git log -n 1 --oneline' },
  })
  assert.ok(JSON.stringify(gitCheck).includes('seed'), 'git log failed: ' + JSON.stringify(gitCheck))
  mark('parent bash checks passed')

  // Spawn a REAL native subagent session backed by our local loopback stub model (zero external calls)
  const spawnSub = await probeApi(control, 'POST', '/direct-tool', {
    sessionId: roSession.sessionId,
    toolName: 'subagent',
    args: { description: 'Localonly child check', name: 'localonly-child', prompt: 'Reply with LOCALONLY_SUBAGENT_OK.' },
  })
  assert.equal(spawnSub.ok, true, JSON.stringify(spawnSub))
  assert.equal(spawnSub.isError, false, 'subagent spawn failed: ' + JSON.stringify(spawnSub))
  await probeApi(control, 'POST', '/wait-idle', {
    sessionId: roSession.sessionId,
    includeDescendants: true,
    requireActivity: false,
    timeoutMs: 30_000,
    stableMs: 800,
  })
  mark('subagent settled completions=' + stubCompletionCount)

  // Verify real parent -> child relationship and headerTools via probe /trace
  const traceRes = await probeApi(control, 'GET', '/trace?sessionId=' + encodeURIComponent(roSession.sessionId))
  assert.equal(traceRes.ok, true, JSON.stringify(traceRes))
  const children = Array.isArray(traceRes.children) ? traceRes.children : []
  assert.ok(children.length >= 1, 'expected at least 1 native child subagent in trace: ' + JSON.stringify(traceRes))
  const child = children[0]
  const childSessionId = child.row?.sessionId ?? child.sessionId
  const childParentId = child.row?.parentSessionId ?? child.parentSessionId
  assert.ok(childSessionId, 'child sessionId missing: ' + JSON.stringify(child.row))
  assert.equal(childParentId, roSession.sessionId, 'child parentSessionId mismatch')
  const childHeaderTools = child.trace?.headerTools ?? []
  assert.ok(Array.isArray(childHeaderTools) && childHeaderTools.length > 0, 'child request/header tools missing (stub model must have been hit): ' + JSON.stringify(child))
  const childHeaderCheck = verifySessionToolSurface(childHeaderTools)
  assert.equal(childHeaderCheck.ok, true, 'forbidden tools in child request/header: ' + JSON.stringify(childHeaderCheck))
  const childVisibleCheck = verifySessionToolSurface(child.toolsAvailable ?? [])
  assert.equal(childVisibleCheck.ok, true, 'forbidden tools in child toolsAvailable: ' + JSON.stringify(childVisibleCheck))
  assert.ok(Array.isArray(traceRes.toolsAvailable) && verifySessionToolSurface(traceRes.toolsAvailable).ok, 'forbidden tools in parent toolsAvailable')
  mark('child verified id=' + childSessionId + ' parent=' + childParentId + ' headerTools=' + childHeaderTools.length)

  // Verify the LIVE native subagent executed its bash TCP probe during its active turn and hit OS EPERM.
  assert.ok(subagentToolResults.length >= 1, 'live native subagent must have executed stub-driven bash tool call')
  const joinedSubResults = subagentToolResults.join('\n')
  assert.ok(!joinedSubResults.includes('CONNECTED'), 'live native subagent leaked to loopback: ' + joinedSubResults)
  assert.match(joinedSubResults, /EPERM|Operation not permitted/i, 'live native subagent bash TCP must fail with EPERM: ' + joinedSubResults)
  mark('live subagent bash EPERM verified via tool result')

  // Wait briefly for tool-audit plugin poll to capture all live sessions; NEVER skip if missing
  await sleep(700)
  assert.equal(fs.existsSync(auditOutPath), true, 'tool-audit plugin output missing (fail closed)')
  const records = JSON.parse(fs.readFileSync(auditOutPath, 'utf8'))
  assert.ok(records.length > 0, 'tool-audit plugin produced no records')
  const seenSessions = new Set(records.map((r) => r.sessionId).filter(Boolean))
  assert.ok(seenSessions.has(roSession.sessionId), 'audit missing roSession ' + roSession.sessionId)
  assert.ok(seenSessions.has(rwSession.sessionId), 'audit missing rwSession ' + rwSession.sessionId)
  assert.ok(seenSessions.has(childSessionId), 'audit missing native child session ' + childSessionId + '; seen=' + JSON.stringify([...seenSessions]))
  for (const rec of records) {
    const toolCheck = verifySessionToolSurface(rec.tools, { requireNonEmpty: true })
    assert.equal(toolCheck.ok, true, 'forbidden or missing tools exposed: ' + JSON.stringify(toolCheck) + ' on ' + rec.sessionId)
  }

  assert.equal(canaryHits, 0, 'canary loopback server must receive 0 hits across parent & child')
  assert.ok(stubCompletionCount >= 1, 'local loopback stub must have served child subagent turn')
  mark('all host + native subagent assertions passed')
})

test('verifyPermissionCatalog, verifySessionToolSurface, and verifyChildReadOnlyEvidence fail closed on missing or escalated evidence', () => {
  assert.equal(verifyPermissionCatalog(null).ok, false)
  assert.equal(verifyPermissionCatalog([]).ok, false)
  assert.equal(verifyPermissionCatalog(['read-only', 'danger-full-access']).ok, false)
  assert.equal(verifyPermissionCatalog(['read-only'], { requireWorkspaceWrite: true }).ok, false)
  assert.equal(verifyPermissionCatalog(['read-only', 'workspace-write'], { forbidWorkspaceWrite: true }).ok, false)
  assert.equal(verifyPermissionCatalog(['read-only'], { forbidWorkspaceWrite: true }).ok, true)
  assert.equal(verifyPermissionCatalog(['read-only', 'workspace-write'], { requireWorkspaceWrite: true }).ok, true)

  assert.equal(verifySessionToolSurface([], { requireNonEmpty: true }).ok, false)
  assert.equal(verifySessionToolSurface(null, { requireNonEmpty: true }).missingToolEvidence, true)
  assert.equal(verifySessionToolSurface(['bash', 'web_fetch'], { requireNonEmpty: true }).ok, false)
  assert.equal(verifySessionToolSurface(['bash', 'read'], { requireNonEmpty: true }).ok, true)

  // Live child pass & escalation rejection
  assert.equal(verifyChildReadOnlyEvidence({
    permission: { hasLiveSession: true, permissionStateAvailable: true, presetNames: ['read-only', 'workspace-write'], effectiveSandbox: 'read-only', effectiveApproval: 'never' },
    permissionEvents: [],
  }).ok, true)
  assert.equal(verifyChildReadOnlyEvidence({
    permission: { hasLiveSession: true, permissionStateAvailable: true, presetNames: ['read-only', 'workspace-write'], effectiveSandbox: 'workspace-write', effectiveApproval: 'never' },
    permissionEvents: [],
  }).ok, false)

  // Unloaded settled child relies strictly on persisted delegation events
  assert.equal(verifyChildReadOnlyEvidence({
    permission: { hasLiveSession: false, presetNames: ['read-only', 'workspace-write'] },
    permissionEvents: [
      { type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
      { type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
    ],
  }).ok, true)
  assert.equal(verifyChildReadOnlyEvidence({
    permission: { hasLiveSession: false, presetNames: ['read-only', 'workspace-write'] },
    permissionEvents: [],
  }).ok, false)
  assert.equal(verifyChildReadOnlyEvidence({
    permission: { hasLiveSession: false, presetNames: ['read-only', 'danger-full-access'] },
    permissionEvents: [
      { type: 'sandbox/mode', data: { mode: 'read-only' } },
      { type: 'approval/policy', data: { policy: 'never' } },
    ],
  }).ok, false)
  // Missing delegation source, non-delegation source, available:false, or missing hasLiveSession must fail closed
  assert.equal(verifyChildReadOnlyEvidence({
    permission: { hasLiveSession: false, presetNames: ['read-only', 'workspace-write'] },
    permissionEvents: [
      { type: 'sandbox/mode', data: { mode: 'read-only' } },
      { type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
    ],
  }).ok, false)
  assert.equal(verifyChildReadOnlyEvidence({
    permission: { hasLiveSession: false, presetNames: ['read-only', 'workspace-write'] },
    permissionEvents: [
      { type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
      { type: 'approval/policy', data: { policy: 'never', source: 'user' } },
    ],
  }).ok, false)
  assert.equal(verifyChildReadOnlyEvidence({
    permission: { available: false, hasLiveSession: true, presetNames: ['read-only'], effectiveSandbox: 'read-only', effectiveApproval: 'never' },
    permissionEvents: [],
  }).ok, false)
  assert.equal(verifyChildReadOnlyEvidence({
    permission: { presetNames: ['read-only'], effectiveSandbox: 'read-only', effectiveApproval: 'never' },
    permissionEvents: [],
  }).ok, false)
  assert.equal(verifyChildReadOnlyEvidence({
    permission: { hasLiveSession: false, presetNames: ['read-only'] },
    permissionEvents: [
      { type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
      { type: 'sandbox/mode', data: { mode: 'workspace-write', source: 'delegation' } },
      { type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
    ],
  }).ok, false)
})
