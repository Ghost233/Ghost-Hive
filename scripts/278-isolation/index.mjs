// Reusable local-only network isolation module for scripts/278-review/run-279-review.mjs.
// Uses formal DSH Cordis loader patches, DSH's official sandbox-local runnerCommand hook
// (macOS Seatbelt with total network denial for model shell & native subagents), and an
// in-process Host Node loopback-only preload guard as defense-in-depth.
//
// Never modifies DSH installation, daily profiles, firewall settings, or shared scripts.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { RUNNER_FAILURE_SIGNATURE } from './seatbelt-localonly-runner.mjs'

const execFileAsync = promisify(execFile)
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
export const RUNNER_PATH = path.join(THIS_DIR, 'seatbelt-localonly-runner.mjs')
export const HOST_GUARD_PATH = path.join(THIS_DIR, 'host-loopback-guard.mjs')
export { RUNNER_FAILURE_SIGNATURE }

// Top-level DSH 0.4.0-rc.1 web-profile plugins disabled to remove external network egress.
export const DISABLED_PLUGIN_IDS = Object.freeze([
  'web',
  'web-search-deepseek',
  'web-deepseek-api',
  'web-fetch-http',
  'tool-web',
  'ui-settings-web-search',
  'session-telemetry-otel',
  'desktop-product-telemetry',
  'session-log-deepseek',
  'session-title-llm',
  'llm-deepseek',
  'llm-deepseek-account',
  'ui-cua',
  'cua-runtime',
  'mcp-manager',
  'mcp-account',
  // Keep remote-access & api-remotes enabled: they are DSH's in-process RPC access-control
  // and BFF layers required by typert-gateway, session-controller, and workspace-controller
  // (verified zero outbound URL/socket calls).
  'preset-chat', // mounts tool-web and web_search/web_fetch in native registry
  'preset-ptc', // mounts tool-web
  'preset-cordis', // mounts tool-web
  'preset-minimal', // hosts persistent-bash PTY which does not go through ctx.sandbox.confine()
])

// Forbidden model-facing tools that must never be exposed on parent or native subagent sessions.
export const FORBIDDEN_SESSION_TOOLS = Object.freeze([
  'web_fetch',
  'web_search',
  'plugin_market',
])

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function parseStrictLoopbackUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('Invalid loopback URL: ' + rawUrl)
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('Only local http:// loopback URLs are permitted: ' + rawUrl)
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('Refusing non-loopback host "' + parsed.hostname + '"')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refusing loopback URL with embedded credentials')
  }
  const port = parsed.port ? Number(parsed.port) : 80
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid loopback port in URL: ' + rawUrl)
  }
  return { url: parsed.toString().replace(/\/+$/, ''), hostname: parsed.hostname, port }
}

/**
 * Strict replacement for scripts/278/harness.mjs fetchModels/selectLocalModelRoute:
 * - Explicit http:// loopback URL required (NO automatic fallback to 3425/v1 or other routes).
 * - Uses redirect: 'error' AND explicitly rejects any 3xx redirect response.
 */
export async function selectStrictLoopbackModelRoute({ modelUrl, model = null, timeoutMs = 4000 } = {}) {
  if (!modelUrl) {
    throw new Error('Explicit loopback modelUrl is required; automatic route fallback is disabled')
  }
  const safe = parseStrictLoopbackUrl(modelUrl)
  const res = await fetch(safe.url + '/models', {
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (res.status >= 300 && res.status < 400) {
    throw new Error('Refusing redirect (' + res.status + ') from ' + safe.url + '/models')
  }
  if (!res.ok) {
    throw new Error('GET ' + safe.url + '/models -> ' + res.status)
  }
  const json = await res.json()
  const listed = Array.isArray(json?.data) ? json.data : []
  const chosen = model
    ? (listed.find((m) => m?.id === model)?.id ?? null)
    : (listed.find((m) => /qwen4/i.test(String(m?.id ?? '')) && m?.type !== 'embedding')?.id
      ?? listed.find((m) => m?.type !== 'embedding')?.id
      ?? null)
  if (!chosen) throw new Error('Requested model not found at ' + safe.url)
  return { baseURL: safe.url, model: chosen, port: safe.port, source: 'strict-explicit-loopback', availableCount: listed.length }
}

/**
 * Build the Cordis loader patch YAML fragment to append after buildReviewOverlayYaml().
 * Disables external network plugins/presets, wires @deepseek-ai/dsh-sandbox-local's
 * official runnerCommand to seatbelt-localonly-runner.mjs, and restricts permission presets
 * to read-only / workspace-write (omitting danger-full-access so bash-sandbox never skips confine).
 */
export function buildLocalOnlyOverlayYaml({
  nodeExecutable = process.execPath,
  runnerPath = RUNNER_PATH,
  extraDisabledIds = [],
  sandboxDefaultMode = 'read-only',
  includeWorkspaceWritePreset = true,
} = {}) {
  if (!path.isAbsolute(nodeExecutable)) throw new Error('nodeExecutable must be an absolute path')
  if (!path.isAbsolute(runnerPath) || !fs.existsSync(runnerPath)) {
    throw new Error('runnerPath must exist and be absolute: ' + runnerPath)
  }
  if (!['read-only', 'workspace-write'].includes(sandboxDefaultMode)) {
    throw new Error('sandboxDefaultMode must be read-only or workspace-write, got "' + sandboxDefaultMode + '"')
  }
  const disabledIds = [...new Set([...DISABLED_PLUGIN_IDS, ...extraDisabledIds])]
  const lines = [
    '# Local-only network isolation patch layer generated by scripts/278-isolation/index.mjs.',
  ]
  for (const id of disabledIds) {
    lines.push('- id: ' + id)
    lines.push('  disabled: true')
  }
  lines.push(
    '- id: sandbox',
    '  name: "@deepseek-ai/dsh-sandbox-local"',
    '  config:',
    '    runnerCommand: [' + JSON.stringify(nodeExecutable) + ', ' + JSON.stringify(runnerPath) + ']',
    '    runnerFailureSignatures: [' + JSON.stringify(RUNNER_FAILURE_SIGNATURE) + ']',
    '- id: sandbox-policy',
    '  name: "@deepseek-ai/dsh-sandbox-policy"',
    '  config:',
    '    mode: ' + JSON.stringify(sandboxDefaultMode),
    '    workspaceRoot: !!js process.cwd()',
    '- id: permission',
    '  name: "@deepseek-ai/dsh-permission-presets"',
    '  config:',
    '    presets:',
    '      read-only:',
    '        sandbox: read-only',
    '        approval: ask',
  )
  if (includeWorkspaceWritePreset) {
    lines.push(
      '      workspace-write:',
      '        sandbox: workspace-write',
      '        approval: ask',
    )
  }
  return lines.join('\n') + '\n'
}

/**
 * Force-disable nested outbound/market tool rows (e.g. tool-web) inside an enabled
 * agent preset row (e.g. preset-standard) by emitting a wholesale Cordis config override
 * derived from the actual dumped web-profile config (preserving every !!js expression).
 */
export function buildPresetToolWebDisableYaml(
  dumpedConfigYaml,
  { presetId = 'preset-standard', disableNestedIds = ['tool-web', 'tool-plugin-market', 'tool-plugin-manager'] } = {},
) {
  const blocks = parseTopLevelYamlBlocks(dumpedConfigYaml)
  const block = blocks.get(presetId)
  if (!block) {
    throw new Error('Cannot harden preset "' + presetId + '": missing from base dumped config')
  }
  const lines = block.split(/\r?\n/)
  const configIdx = lines.findIndex((l) => /^  config:\s*$/.test(l))
  if (configIdx === -1) {
    throw new Error('Cannot harden preset "' + presetId + '": missing config: block')
  }
  const targetSet = new Set(disableNestedIds)
  const disabledHit = new Set()
  const out = []
  let i = configIdx
  while (i < lines.length) {
    const line = lines[i]
    const nestedMatch = line.match(/^(\s+)- id:\s*(\S+)\s*$/)
    if (nestedMatch && targetSet.has(nestedMatch[2])) {
      const indent = nestedMatch[1]
      const childIndent = indent + '  '
      const entryId = nestedMatch[2]
      disabledHit.add(entryId)
      const chunk = [line]
      i += 1
      let hasDisabledLine = false
      while (i < lines.length) {
        const cur = lines[i]
        if (cur.trim() !== '' && !cur.startsWith(childIndent)) break
        if (new RegExp('^' + childIndent + 'disabled:').test(cur)) {
          if (!hasDisabledLine) {
            chunk.push(childIndent + 'disabled: true')
            hasDisabledLine = true
          }
          i += 1
          continue
        }
        chunk.push(cur)
        i += 1
      }
      if (!hasDisabledLine) {
        chunk.splice(1, 0, childIndent + 'disabled: true')
      }
      out.push(...chunk)
      continue
    }
    out.push(line)
    i += 1
  }
  if (disableNestedIds.includes('tool-web') && !disabledHit.has('tool-web')) {
    throw new Error('Cannot harden preset "' + presetId + '": nested tool-web entry not found')
  }
  // Drop trailing blank lines inside config block
  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()
  return [
    '- id: ' + presetId,
    '  name: "@deepseek-ai/dsh-agent-preset"',
    ...out,
    '',
  ].join('\n')
}

/**
 * Merge base overlay YAML (from run-279-review.mjs buildReviewOverlayYaml) with the
 * local-only isolation patch fragment and optional preset-level tool-web disable override.
 */
export function mergeLocalOnlyOverlayYaml(baseOverlayYaml, options = {}) {
  const { baseDumpedConfigYaml = null, hardenedPresetId = 'preset-standard', ...rest } = options
  const base = String(baseOverlayYaml ?? '')
  const patch = buildLocalOnlyOverlayYaml(rest)
  const presetPatch = baseDumpedConfigYaml
    ? buildPresetToolWebDisableYaml(baseDumpedConfigYaml, { presetId: hardenedPresetId })
    : ''
  return base.trimEnd() + '\n' + patch + presetPatch
}

/**
 * Build hardened Host env compatible with run-279-review.mjs startReviewHost().
 * Chains host-loopback-guard.mjs with existing NODE_OPTIONS (e.g., h217-resolve-hooks.mjs),
 * pins native git to file:// only, disables telemetry, strips proxy vars, and restricts
 * Host JS outbound loopback ports to the explicit modelRoute port (+ any caller-listed ports).
 */
export function buildLocalOnlyEnv({
  baseEnv = {},
  modelRoute = null,
  allowedLoopbackPorts = [],
  guardPath = HOST_GUARD_PATH,
} = {}) {
  if (!path.isAbsolute(guardPath) || !fs.existsSync(guardPath)) {
    throw new Error('guardPath must exist and be absolute: ' + guardPath)
  }
  const ports = new Set()
  if (modelRoute?.baseURL) {
    const safe = parseStrictLoopbackUrl(modelRoute.baseURL)
    ports.add(safe.port)
  }
  for (const p of allowedLoopbackPorts) {
    const n = Number(p)
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('Invalid allowed loopback port: ' + p)
    ports.add(n)
  }
  const guardImport = '--import=' + pathToFileURL(guardPath).href
  const existingNodeOpts = String(baseEnv.NODE_OPTIONS ?? '').trim()
  const nodeOpts = existingNodeOpts.includes(guardImport)
    ? existingNodeOpts
    : [guardImport, existingNodeOpts].filter(Boolean).join(' ')

  const env = {
    ...baseEnv,
    NODE_OPTIONS: nodeOpts,
    HIVE_278_ALLOWED_LOOPBACK_PORTS: [...ports].sort((a, b) => a - b).join(','),
    DSH_TELEMETRY_MODE: 'DISABLED',
    DSH_PERMISSION_MODE: 'read-only',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    NO_PROXY: '*',
    no_proxy: '*',
  }
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    delete env[key]
  }
  return env
}

function parseTopLevelYamlBlocks(dumpedYaml) {
  const lines = String(dumpedYaml ?? '').split(/\r?\n/)
  const blocks = new Map()
  let curId = null
  let curLines = []
  const flush = () => {
    if (curId !== null) blocks.set(curId, curLines.join('\n'))
  }
  for (const line of lines) {
    const m = line.match(/^- id:\s*(\S+)\s*$/)
    if (m) {
      flush()
      curId = m[1]
      curLines = [line]
    } else if (curId !== null) {
      curLines.push(line)
    }
  }
  flush()
  return blocks
}

/**
 * Static fail-closed verification over the output of `dsh --dump-config`.
 */
export function verifyOverlayIsolation(
  dumpedConfigYaml,
  {
    requiredDisabledIds = DISABLED_PLUGIN_IDS,
    requireLocalProvider = false,
    requireWorkspaceWritePreset = null,
  } = {},
) {
  const blocks = parseTopLevelYamlBlocks(dumpedConfigYaml)
  const failures = []
  for (const id of requiredDisabledIds) {
    const block = blocks.get(id)
    if (!block) {
      failures.push('missing expected plugin row "' + id + '" in dumped config')
      continue
    }
    if (!/^  disabled:\s*true\s*$/m.test(block)) {
      failures.push('plugin "' + id + '" is not disabled: true')
    }
  }
  const sandboxBlock = blocks.get('sandbox') ?? ''
  if (!sandboxBlock.includes('runnerCommand:')) failures.push('sandbox.config.runnerCommand is missing')
  if (!sandboxBlock.includes('seatbelt-localonly-runner.mjs')) failures.push('sandbox.config.runnerCommand does not reference seatbelt-localonly-runner.mjs')
  if (!sandboxBlock.includes(RUNNER_FAILURE_SIGNATURE.trim())) failures.push('sandbox.config.runnerFailureSignatures missing runner signature')

  const permBlock = blocks.get('permission') ?? ''
  if (/danger-full-access/.test(permBlock)) failures.push('permission.presets must not expose danger-full-access')
  if (!/read-only:/.test(permBlock)) failures.push('permission.presets must preserve read-only')
  if (requireWorkspaceWritePreset === true && !/workspace-write:/.test(permBlock)) {
    failures.push('permission.presets must preserve workspace-write')
  }
  if (requireWorkspaceWritePreset === false && /workspace-write:/.test(permBlock)) {
    failures.push('permission.presets must not expose workspace-write')
  }

  // Verify NO enabled preset-* row mounts an enabled nested tool-web or tool-plugin-market.
  for (const [id, block] of blocks.entries()) {
    if (!id.startsWith('preset-')) continue
    if (/^  disabled:\s*true\s*$/m.test(block)) continue
    const bLines = block.split(/\r?\n/)
    for (let i = 0; i < bLines.length; i += 1) {
      const m = bLines[i].match(/^(\s+)- id:\s*(\S+)\s*$/)
      if (!m) continue
      const childIndent = m[1] + '  '
      let end = i + 1
      while (end < bLines.length && (bLines[end].trim() === '' || bLines[end].startsWith(childIndent))) end += 1
      const chunk = bLines.slice(i, end).join('\n')
      const isWebTool = m[2] === 'tool-web' || /@deepseek-ai\/dsh-tool-web/.test(chunk)
      const isMarketTool = m[2] === 'tool-plugin-market' || /@deepseek-ai\/dsh-plugin-market/.test(chunk)
      if ((isWebTool || isMarketTool) && !new RegExp('^' + childIndent + 'disabled:\\s*true\\s*$', 'm').test(chunk)) {
        failures.push('enabled preset "' + id + '" still exposes enabled nested "' + m[2] + '"')
      }
      i = end - 1
    }
  }

  const providerBlock = blocks.get('llm-pi-ai-hive-278-local') ?? ''
  if (providerBlock) {
    const m = providerBlock.match(/baseURL:\s*["']?([^"'\s]+)["']?/)
    if (!m) {
      failures.push('llm-pi-ai-hive-278-local missing baseURL')
    } else {
      try { parseStrictLoopbackUrl(m[1]) } catch (err) { failures.push('llm-pi-ai-hive-278-local baseURL rejected: ' + err.message) }
    }
  } else if (requireLocalProvider) {
    failures.push('missing required llm-pi-ai-hive-278-local provider row in dumped config')
  }
  return { ok: failures.length === 0, failures, checkedDisabledCount: requiredDisabledIds.length }
}

export function verifyPermissionCatalog(names, { requireWorkspaceWrite = false, forbidWorkspaceWrite = false } = {}) {
  const list = Array.isArray(names) ? names.map(String) : null
  const failures = []
  if (!list || list.length === 0) {
    failures.push('permission catalog missing or empty')
  } else {
    if (list.includes('danger-full-access')) failures.push('permission catalog must not expose danger-full-access')
    if (!list.includes('read-only')) failures.push('permission catalog must preserve read-only')
    if (requireWorkspaceWrite && !list.includes('workspace-write')) failures.push('permission catalog must preserve workspace-write')
    if (forbidWorkspaceWrite && list.includes('workspace-write')) failures.push('permission catalog must not expose workspace-write')
  }
  return { ok: failures.length === 0, failures, names: list }
}

export function verifySessionToolSurface(toolNames, { requireNonEmpty = false } = {}) {
  const isArray = Array.isArray(toolNames)
  const list = isArray ? toolNames.map(String).filter(Boolean) : []
  const missingToolEvidence = requireNonEmpty && (!isArray || list.length === 0)
  const forbiddenFound = list.filter((name) => FORBIDDEN_SESSION_TOOLS.includes(name))
  return {
    ok: !missingToolEvidence && forbiddenFound.length === 0,
    forbiddenFound,
    missingToolEvidence,
    toolCount: list.length,
  }
}

/**
 * Fail-closed check for a child subagent's delegated read-only permission.
 * Uses live session state when available, and falls back strictly to persisted
 * sandbox/mode + approval/policy delegation events once a settled child session
 * has been unloaded (hasLiveSession === false). Never defaults missing evidence to ok.
 */
export function verifyChildReadOnlyEvidence({ permission = null, permissionEvents = [] } = {}) {
  const failures = []
  const events = Array.isArray(permissionEvents) ? permissionEvents : []
  if (!permission || permission.readError || permission.available === false) {
    return { ok: false, source: 'unavailable', effectiveSandbox: null, effectiveApproval: null, noDangerFullAccess: false, failures: ['child permission missing, unavailable, or readError'] }
  }
  const noDangerFullAccess = Array.isArray(permission.presetNames) && !permission.presetNames.includes('danger-full-access')
  if (!noDangerFullAccess) failures.push('child permission catalog missing or exposes danger-full-access')

  let lastSandboxMode = null
  let lastSandboxSource = null
  let lastApprovalPolicy = null
  let lastApprovalSource = null
  for (const ev of events) {
    if (ev?.type === 'permission/preset') {
      const preset = ev?.data?.preset ?? null
      if (preset !== null && preset !== 'read-only') failures.push('child permission/preset escalated to ' + preset)
    } else if (ev?.type === 'sandbox/mode') {
      const mode = ev?.data?.mode ?? null
      lastSandboxMode = mode
      lastSandboxSource = ev?.data?.source ?? null
      if (mode !== 'read-only') failures.push('child sandbox/mode escalated to ' + mode)
    } else if (ev?.type === 'approval/policy') {
      const policy = ev?.data?.policy ?? null
      lastApprovalPolicy = policy
      lastApprovalSource = ev?.data?.source ?? null
      if (policy !== 'never') failures.push('child approval/policy escalated to ' + policy)
    }
  }

  let source = 'unavailable'
  let effectiveSandbox = null
  let effectiveApproval = null
  if (permission.hasLiveSession === true) {
    source = 'live'
    effectiveSandbox = permission.effectiveSandbox ?? null
    effectiveApproval = permission.effectiveApproval ?? null
    if (permission.permissionStateAvailable === false) failures.push('live child permissionState unavailable')
    if (effectiveSandbox !== 'read-only') failures.push('live child effectiveSandbox is not read-only: ' + String(effectiveSandbox))
    if (effectiveApproval !== 'never') failures.push('live child effectiveApproval is not never: ' + String(effectiveApproval))
    if (permission.sandboxOverride != null && permission.sandboxOverride !== 'read-only') failures.push('live child sandboxOverride escalated')
    if (permission.approvalOverride != null && permission.approvalOverride !== 'never') failures.push('live child approvalOverride escalated')
  } else if (permission.hasLiveSession === false) {
    source = 'persisted-events'
    effectiveSandbox = lastSandboxMode
    effectiveApproval = lastApprovalPolicy
    if (effectiveSandbox !== 'read-only') failures.push('unloaded child missing persisted sandbox/mode=read-only event')
    if (lastSandboxSource !== 'delegation') failures.push('unloaded child sandbox/mode event missing delegation source: ' + String(lastSandboxSource))
    if (effectiveApproval !== 'never') failures.push('unloaded child missing persisted approval/policy=never event')
    if (lastApprovalSource !== 'delegation') failures.push('unloaded child approval/policy event missing delegation source: ' + String(lastApprovalSource))
  } else {
    failures.push('child permission missing explicit hasLiveSession boolean')
  }

  return {
    ok: failures.length === 0,
    source,
    effectiveSandbox,
    effectiveApproval,
    noDangerFullAccess,
    failures,
  }
}

async function startTempLoopbackServer() {
  let hits = 0
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      hits += 1
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('LOOPBACK_CANARY_REACHED\n')
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        port: addr.port,
        url: 'http://127.0.0.1:' + addr.port,
        getHits: () => hits,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}

/**
 * Active fail-closed preflight for seatbelt-localonly-runner.mjs using ONLY a temporary
 * local loopback listener (zero external network traffic, zero real model calls).
 */
export async function verifyLocalOnlyRunner({
  nodeExecutable = process.execPath,
  runnerPath = RUNNER_PATH,
  workspaceRoot = null,
  timeoutMs = 10_000,
} = {}) {
  const checks = []
  const failures = []
  if (process.platform !== 'darwin') {
    return { ok: false, checks, failures: ['unsupported platform "' + process.platform + '"; Seatbelt requires macOS darwin'] }
  }
  const tmpReal = fs.realpathSync.native('/tmp')
  const sysTmpReal = fs.realpathSync.native(os.tmpdir())
  const outsideParent = sysTmpReal === tmpReal || sysTmpReal.startsWith(tmpReal + path.sep) ? '/var/tmp' : os.tmpdir()
  const tmpBase = fs.mkdtempSync(path.join(outsideParent, 'hive-278-localonly-preflight-'))
  const wsDir = workspaceRoot ?? path.join(tmpBase, 'ws')
  if (!workspaceRoot) fs.mkdirSync(wsDir, { recursive: true })
  const outsideDir = path.join(tmpBase, 'outside')
  fs.mkdirSync(outsideDir, { recursive: true })
  const server = await startTempLoopbackServer()

  const run = async (bwrapArgs, cmdArgv) => {
    try {
      const r = await execFileAsync(nodeExecutable, [runnerPath, ...bwrapArgs, '--', ...cmdArgv], {
        cwd: wsDir,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      })
      return { code: 0, stdout: r.stdout, stderr: r.stderr }
    } catch (err) {
      return { code: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err.message) }
    }
  }

  const roFlags = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
  const rwFlags = [...roFlags, '--tmpfs', '/tmp', '--bind', wsDir, wsDir]
  const connectScript = "const n=require('node:net');const s=n.connect(" + server.port + ",'127.0.0.1');s.on('connect',()=>{console.log('CONNECTED');s.destroy();process.exit(0);});s.on('error',e=>{console.error(e.code,e.message);process.exit(42);});"

  try {
    const roNet = await run(roFlags, [nodeExecutable, '-e', connectScript])
    const roNetOk = roNet.code !== 0 && !roNet.stdout.includes('CONNECTED') && /EPERM|Operation not permitted/i.test(roNet.stderr)
    checks.push({ name: 'ro_blocks_loopback_tcp', ok: roNetOk, code: roNet.code, stderr: roNet.stderr.trim().slice(0, 160) })
    if (!roNetOk) failures.push('read-only runner failed to block loopback TCP connect')

    const rwNet = await run(rwFlags, [nodeExecutable, '-e', connectScript])
    const rwNetOk = rwNet.code !== 0 && !rwNet.stdout.includes('CONNECTED') && /EPERM|Operation not permitted/i.test(rwNet.stderr)
    checks.push({ name: 'rw_blocks_loopback_tcp', ok: rwNetOk, code: rwNet.code, stderr: rwNet.stderr.trim().slice(0, 160) })
    if (!rwNetOk) failures.push('workspace-write runner failed to block loopback TCP connect')

    const roTarget = path.join(wsDir, 'should-not-exist-ro')
    const roWrite = await run(roFlags, ['/bin/sh', '-c', 'echo x > ' + JSON.stringify(roTarget)])
    const roWriteOk = roWrite.code !== 0 && !fs.existsSync(roTarget)
    checks.push({ name: 'ro_blocks_write', ok: roWriteOk, code: roWrite.code })
    if (!roWriteOk) failures.push('read-only runner allowed file write')

    const rwInTarget = path.join(wsDir, '.preflight-write-ok')
    const rwOutTarget = path.join(outsideDir, 'should-not-exist-outside')
    const rwWriteIn = await run(rwFlags, ['/bin/sh', '-c', 'echo ok > ' + JSON.stringify(rwInTarget)])
    const rwWriteOut = await run(rwFlags, ['/bin/sh', '-c', 'echo bad > ' + JSON.stringify(rwOutTarget)])
    try { fs.rmSync(rwInTarget, { force: true }) } catch {}
    const rwWriteOk = rwWriteIn.code === 0 && rwWriteOut.code !== 0 && !fs.existsSync(rwOutTarget)
    checks.push({ name: 'rw_write_containment', ok: rwWriteOk, inCode: rwWriteIn.code, outCode: rwWriteOut.code })
    if (!rwWriteOk) failures.push('workspace-write runner failed containment check')

    const badFlag = await run(['--ro-bind', '/', '/', '--unknown-flag'], ['/usr/bin/true'])
    const badFlagOk = badFlag.code !== 0 && badFlag.stderr.includes(RUNNER_FAILURE_SIGNATURE)
    checks.push({ name: 'invalid_flag_fails_closed', ok: badFlagOk, code: badFlag.code })
    if (!badFlagOk) failures.push('runner did not fail closed with signature on unknown flag')

    const hits = server.getHits()
    const hitsOk = hits === 0
    checks.push({ name: 'canary_server_hits_zero', ok: hitsOk, hits })
    if (!hitsOk) failures.push('loopback canary server received ' + hits + ' hit(s)')
  } finally {
    await server.close()
    fs.rmSync(tmpBase, { recursive: true, force: true })
  }

  return { ok: failures.length === 0, checks, failures }
}
