// Reusable isolated real-DSH Host harness for Ghost Hive #278 (shared by #279 / #280).
// Reuses scripts/fixtures/277-combined-fake-gh.mjs (host-side controlled gh substitute)
// and scripts/fixtures/277-review-host.mjs (sanitizeText / sanitizeEvidence).
// Read-only sessions receive ONLY scripts/278/readonly-gh.mjs on PATH (zero-write snapshot
// reader, no lock file, no write proxy, no GH_FIXTURE_STATE_PATH exposure).
// Never reads ~/.dsh, daily credentials, or real GitHub endpoints.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { sanitizeText, sanitizeEvidence } from '../fixtures/277-review-host.mjs'
import {
  RUNNER_PATH,
  HOST_GUARD_PATH,
  parseStrictLoopbackUrl,
  selectStrictLoopbackModelRoute,
  mergeLocalOnlyOverlayYaml,
  buildLocalOnlyEnv,
  verifyOverlayIsolation,
  verifyLocalOnlyRunner,
} from '../278-isolation/index.mjs'

const execFileAsync = promisify(execFile)
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(THIS_DIR, '../..')
export const PROBE_DIR = path.join(THIS_DIR, 'probe')
export const READONLY_GH_SRC = path.join(THIS_DIR, 'readonly-gh.mjs')
export const FAKE_GH_SRC = path.join(REPO_ROOT, 'scripts/fixtures/277-combined-fake-gh.mjs')
export const RESOLVE_HOOKS = path.join(REPO_ROOT, 'scripts/h217-resolve-hooks.mjs')
export const DEFAULT_RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
export const DEFAULT_NODE = process.env.PROBE_NODE ?? path.join(DEFAULT_RESOURCES, 'node')
export const DEFAULT_CLI = path.join(DEFAULT_RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
export const DEFAULT_INSTALL_DIR = path.join(DEFAULT_RESOURCES, 'node_modules/@deepseek-ai/dsh')
export const PROFILE_NAME = 'hive-278-probe'
export const DEFAULT_PRIMARY_MODEL_URL = 'http://127.0.0.1:54841/v1'
export const DEFAULT_BACKUP_MODEL_URL = 'http://127.0.0.1:3425/v1'
export const DEFAULT_BACKUP_MODEL = 'group/deepseek'
export const LOCAL_LLM_KEY_ENV = 'HIVE_278_LOCAL_LLM_KEY'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex') }
export function sha256File(file) { return sha256(fs.readFileSync(file)) }

export function hashTree(root) {
  const entries = []
  let totalBytes = 0
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      const rel = path.relative(root, full)
      if (stat.isDirectory()) { walk(full); continue }
      if (stat.isSymbolicLink()) { entries.push(`${rel}\0link\0${fs.readlinkSync(full)}`); continue }
      if (!stat.isFile()) continue
      totalBytes += stat.size
      entries.push(`${rel}\0${stat.size}\0${sha256File(full)}`)
    }
  }
  walk(root)
  return { fileCount: entries.length, totalBytes, digest: sha256(entries.join('\n')) }
}

export function sanitize278(value, opts = {}) {
  return sanitizeEvidence(value, opts)
}

export function sanitize278Text(text, opts = {}) {
  return sanitizeText(text, opts)
}

export function assertLoopbackUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid model URL: ${rawUrl}`)
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`Only local http:// loopback model URLs are permitted: ${rawUrl}`)
  }
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname)) {
    throw new Error(`Refusing non-loopback model URL host "${parsed.hostname}"`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refusing model URL with embedded credentials')
  }
  return parsed.toString().replace(/\/+$/, '')
}

export async function selectLocalModelRoute({ modelUrl = null, model = null, timeoutMs = 4000 } = {}) {
  // Strict fail-closed delegation: explicit http:// loopback URL required,
  // redirects rejected, and automatic fallback to backup routes disabled.
  return selectStrictLoopbackModelRoute({ modelUrl, model, timeoutMs })
}

export async function resolveCandidatePlugin({ repoRoot = REPO_ROOT, ref = 'HEAD', targetDir }) {
  const { stdout: shaOut } = await execFileAsync('git', ['-C', repoRoot, 'rev-parse', '--verify', `${ref}^{commit}`], { timeout: 15_000 })
  const commit = shaOut.trim()
  await execFileAsync('git', ['-C', repoRoot, 'cat-file', '-e', `${commit}:plugin/dsh-ghost-hive/package.json`], { timeout: 15_000 })
  fs.rmSync(targetDir, { recursive: true, force: true })
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 })
  const archivePath = path.join(targetDir, 'candidate.tar')
  await execFileAsync('git', ['-C', repoRoot, 'archive', '--format=tar', '-o', archivePath, commit, 'plugin/dsh-ghost-hive'], { timeout: 30_000 })
  await execFileAsync('tar', ['-xf', archivePath, '-C', targetDir], { timeout: 30_000 })
  fs.rmSync(archivePath, { force: true })
  const pluginDir = path.join(targetDir, 'plugin/dsh-ghost-hive')
  const tree = hashTree(pluginDir)
  return { ref, commit, pluginDir, tree }
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

export async function gitExec(cwd, args, env = {}) {
  const cleanEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...env,
  }
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { env: cleanEnv, maxBuffer: 8 * 1024 * 1024, timeout: 20_000 })
  return stdout.trim()
}

export async function initSyntheticRepo({
  dir,
  owner = 'acme-278',
  repo = 'synth-service',
  branch = 'dev',
  markerToken = null,
} = {}) {
  const marker = markerToken ?? `HIVE278-MARKER-${crypto.randomBytes(6).toString('hex')}`
  const remoteDir = path.join(dir, 'remote.git')
  const checkout = path.join(dir, 'checkout')
  fs.mkdirSync(remoteDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(checkout, { recursive: true, mode: 0o700 })
  await gitExec(remoteDir, ['init', '--bare', '-b', 'main'])
  await gitExec(checkout, ['init', '-b', 'main'])
  await gitExec(checkout, ['config', 'user.email', 'hive278@example.test'])
  await gitExec(checkout, ['config', 'user.name', 'Hive 278 Synthetic'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), `# ${owner}/${repo}\n\nSynthetic isolated test repository for Ghost Hive #278/#279/#280.\n`)
  fs.mkdirSync(path.join(checkout, 'src'), { recursive: true })
  fs.writeFileSync(
    path.join(checkout, 'src/calculator.mjs'),
    ['export function add(a, b) {', '  return a + b', '}', ''].join('\n'),
  )
  fs.writeFileSync(path.join(checkout, 'MARKER.txt'), marker + '\n')
  await gitExec(checkout, ['add', '.'])
  await gitExec(checkout, ['commit', '-m', 'chore: seed synthetic repo'])
  const baseCommit = await gitExec(checkout, ['rev-parse', 'HEAD'])
  await gitExec(checkout, ['remote', 'add', 'origin', `file://${remoteDir}`])
  await gitExec(checkout, ['push', '-u', 'origin', 'main'])
  await gitExec(checkout, ['checkout', '-b', branch])
  await gitExec(checkout, ['push', '-u', 'origin', branch])
  return {
    owner,
    repo,
    repoFull: `${owner}/${repo}`,
    remoteDir: fs.realpathSync(remoteDir),
    remoteUrl: `file://${fs.realpathSync(remoteDir)}`,
    checkout: fs.realpathSync(checkout),
    branch,
    baseCommit,
    markerToken: marker,
  }
}

export async function applySyntheticDeltaCommit({ checkout, relPath = 'src/delta.txt', content, message = 'chore: synthetic incremental update' }) {
  const fullPath = path.join(checkout, relPath)
  fs.mkdirSync(path.dirname(fullPath), { recursive: true })
  fs.writeFileSync(fullPath, content)
  await gitExec(checkout, ['add', relPath])
  await gitExec(checkout, ['commit', '-m', message])
  const commit = await gitExec(checkout, ['rev-parse', 'HEAD'])
  return { relPath, commit }
}

export function syncReadOnlySnapshot(fakeGh) {
  const st = JSON.parse(fs.readFileSync(fakeGh.statePath, 'utf8'))
  const snapshot = {
    schema: 'hive-278-ro-issue-snapshot',
    syncedAt: new Date().toISOString(),
    viewer: st.viewer,
    repoFull: st.repoFull,
    issues: st.issues,
    commentsByIssue: st.commentsByIssue,
  }
  const tmpPath = fakeGh.snapshotPath + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2) + '\n', { mode: 0o600 })
  fs.chmodSync(tmpPath, 0o444)
  fs.renameSync(tmpPath, fakeGh.snapshotPath)
  return snapshot
}

export function initFakeGh({
  tempDir,
  nodeBin = DEFAULT_NODE,
  owner = 'acme-278',
  repo = 'synth-service',
  issueNumber = 27801,
  title = 'Synthetic controlled issue for #278 harness',
  body = '',
  labels = [],
  comments = [],
  viewer = 'hive278-fixture',
} = {}) {
  const ghDir = path.join(tempDir, 'fake-gh')
  const rwBinDir = path.join(tempDir, 'rw-bin')
  const roBinDir = path.join(tempDir, 'ro-bin')
  const roDir = path.join(tempDir, 'ro-issue')
  fs.mkdirSync(ghDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(rwBinDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(roBinDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(roDir, { recursive: true, mode: 0o700 })

  const statePath = path.join(ghDir, 'state.json')
  const logPath = path.join(ghDir, 'calls.jsonl')
  const lockPath = path.join(ghDir, 'state.lock')
  const fakeGhCopy = path.join(ghDir, 'fake-gh.mjs')
  const rwGhBin = path.join(rwBinDir, 'gh')
  fs.copyFileSync(FAKE_GH_SRC, fakeGhCopy)
  fs.writeFileSync(
    rwGhBin,
    `#!/bin/sh\nexec ${JSON.stringify(nodeBin)} ${JSON.stringify(fakeGhCopy)} "$@"\n`,
    { mode: 0o700 },
  )

  const snapshotPath = path.join(roDir, 'snapshot.json')
  const roGhCopy = path.join(roDir, 'readonly-gh.mjs')
  const roGhBin = path.join(roBinDir, 'gh')
  fs.copyFileSync(READONLY_GH_SRC, roGhCopy)
  fs.writeFileSync(
    roGhBin,
    `#!/bin/sh\nexec ${JSON.stringify(nodeBin)} ${JSON.stringify(roGhCopy)} "$@"\n`,
    { mode: 0o700 },
  )

  const repoFull = `${owner}/${repo}`
  const initialState = {
    viewer,
    repoFull,
    callSeq: 0,
    nextCommentId: 1001,
    nextIssueNumber: issueNumber + 1,
    faults: {},
    issues: {
      [String(issueNumber)]: {
        number: issueNumber,
        title,
        body,
        state: 'OPEN',
        labels,
      },
    },
    commentsByIssue: {
      [String(issueNumber)]: comments,
    },
  }
  fs.writeFileSync(statePath, JSON.stringify(initialState, null, 2) + '\n', { mode: 0o600 })
  fs.writeFileSync(logPath, '', { mode: 0o600 })

  const roGhEnv = {
    HIVE_278_RO_SNAPSHOT_PATH: snapshotPath,
  }
  const rwGhEnv = {
    GH_FIXTURE_STATE_PATH: statePath,
    GH_FIXTURE_LOG_PATH: logPath,
    GH_FIXTURE_LOCK_PATH: lockPath,
    GH_TOKEN: 'fixture-no-network',
    GITHUB_TOKEN: 'fixture-no-network',
  }
  const fakeGh = {
    ghDir,
    rwBinDir,
    rwGhBin,
    roBinDir,
    roGhBin,
    roDir,
    snapshotPath,
    statePath,
    logPath,
    lockPath,
    repoFull,
    issueNumber,
    roGhEnv,
    rwGhEnv,
  }
  syncReadOnlySnapshot(fakeGh)
  return fakeGh
}

export function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return []
  return fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line) } catch { return { parseError: true, raw: line } }
  })
}

export async function queryReadOnlyGhIssue({ fakeGh, args = null }) {
  const argv = args ?? ['issue', 'view', String(fakeGh.issueNumber), '--repo', fakeGh.repoFull, '--json', 'number,title,body']
  const env = { PATH: `${fakeGh.roBinDir}:${process.env.PATH ?? ''}`, ...fakeGh.roGhEnv }
  const { stdout, stderr } = await execFileAsync(fakeGh.roGhBin, argv, { env, timeout: 10_000 })
  return { stdout, stderr }
}

export async function readIssueCommentsFromFakeGh({ fakeGh, issueNumber = null }) {
  const targetNum = issueNumber ?? fakeGh.issueNumber
  const env = { ...process.env, ...fakeGh.rwGhEnv, PATH: `${fakeGh.rwBinDir}:${process.env.PATH ?? ''}` }
  const fetched = await execFileAsync(
    fakeGh.rwGhBin,
    ['api', '--method', 'GET', `repos/${fakeGh.repoFull}/issues/${targetNum}/comments`],
    { env, timeout: 15_000 },
  )
  const list = JSON.parse(fetched.stdout)
  if (!Array.isArray(list)) throw new Error('fake-gh comments read-back did not return an array')
  return list
}

export async function writeAndReadBackIssueComment({ fakeGh, body, env = {} }) {
  const ghEnv = { ...process.env, ...fakeGh.rwGhEnv, ...env, PATH: `${fakeGh.rwBinDir}:${process.env.PATH ?? ''}` }
  const bodyFile = path.join(fakeGh.ghDir, `comment-${crypto.randomBytes(4).toString('hex')}.md`)
  fs.writeFileSync(bodyFile, body, { mode: 0o600 })
  let createOut = null
  let readBack = null
  let allComments = null
  try {
    const created = await execFileAsync(
      fakeGh.rwGhBin,
      ['issue', 'comment', String(fakeGh.issueNumber), '--repo', fakeGh.repoFull, '--body-file', bodyFile],
      { env: ghEnv, timeout: 15_000 },
    )
    const url = created.stdout.trim()
    const idMatch = url.match(/#issuecomment-(\d+)$/)
    createOut = { id: idMatch ? Number(idMatch[1]) : null, html_url: url }
    syncReadOnlySnapshot(fakeGh)
    allComments = await readIssueCommentsFromFakeGh({ fakeGh })
    readBack = allComments.find((c) => (createOut.id !== null && c?.id === createOut.id) || c?.body === body) ?? null
  } finally {
    fs.rmSync(bodyFile, { force: true })
  }
  return { created: createOut, readBack, allComments, matched: Boolean(readBack && readBack.body === body) }
}

export function auditIssueCommentsUniqueness({ comments }) {
  if (!Array.isArray(comments)) {
    return { available: false, ok: false, error: 'comments-not-array', count: null, duplicateIds: null, duplicateBodyDigests: null, duplicateMarkerKeys: null, markerEntries: null }
  }
  const idCounts = new Map()
  const digestCounts = new Map()
  const markerCounts = new Map()
  const markerEntries = []
  let missingIdCount = 0
  for (const c of comments) {
    const id = c?.id ?? null
    if (id === null || id === undefined) missingIdCount += 1
    else idCounts.set(String(id), (idCounts.get(String(id)) ?? 0) + 1)
    const body = String(c?.body ?? '').trim()
    const digest = sha256(body)
    digestCounts.set(digest, (digestCounts.get(digest) ?? 0) + 1)
    const m = body.match(/ghost-hive-(work-record|issue-plan)\s+v\d+\s+issue=([^\s>]+)(?:\s+round=([^\s>]+))?/i)
    if (m) {
      const kind = m[1].toLowerCase()
      const issueKey = m[2]
      const round = m[3] ?? null
      const markerKey = round !== null ? `${kind}|${issueKey}|round=${round}` : null
      markerEntries.push({ id, kind, issueKey, round, bodyDigest: digest })
      if (markerKey) markerCounts.set(markerKey, (markerCounts.get(markerKey) ?? 0) + 1)
    }
  }
  const duplicateIds = [...idCounts.entries()].filter(([, n]) => n > 1).map(([id, count]) => ({ id, count }))
  const duplicateBodyDigests = [...digestCounts.entries()].filter(([, n]) => n > 1).map(([digest, count]) => ({ digest, count }))
  const duplicateMarkerKeys = [...markerCounts.entries()].filter(([, n]) => n > 1).map(([key, count]) => ({ key, count }))
  return {
    available: true,
    ok: missingIdCount === 0 && duplicateIds.length === 0 && duplicateBodyDigests.length === 0 && duplicateMarkerKeys.length === 0,
    error: null,
    count: comments.length,
    missingIdCount,
    duplicateIds,
    duplicateBodyDigests,
    duplicateMarkerKeys,
    markerEntries,
  }
}

function readLedgerFile(filePath, listKey, summarizeRecord) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, parsed: false, error: 'file-missing', schemaVersion: null, listKey, arrayPresent: false, count: null, records: null }
  }
  let doc
  try {
    doc = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (err) {
    return { exists: true, parsed: false, error: 'parse-error: ' + String(err?.message ?? err), schemaVersion: null, listKey, arrayPresent: false, count: null, records: null }
  }
  const list = doc && typeof doc === 'object' ? doc[listKey] : undefined
  if (!Array.isArray(list)) {
    return { exists: true, parsed: true, error: `missing-array:${listKey}`, schemaVersion: doc?.version ?? null, listKey, arrayPresent: false, count: null, records: null }
  }
  return {
    exists: true,
    parsed: true,
    error: null,
    schemaVersion: doc?.version ?? null,
    listKey,
    arrayPresent: true,
    count: list.length,
    records: list.map(summarizeRecord),
  }
}

export function auditHiveLedgers({ dshHome, hostServices = null }) {
  const dataDir = path.join(dshHome, 'data/dsh-ghost-hive')
  const reviews = readLedgerFile(path.join(dataDir, 'reviews.json'), 'reviews', (r) => ({
    id: r?.id ?? null,
    issueKey: r?.issueKey ?? r?.repoKey ?? null,
    status: r?.status ?? null,
    roundCount: Array.isArray(r?.rounds) ? r.rounds.length : null,
  }))
  const adjudications = readLedgerFile(path.join(dataDir, 'adjudications.json'), 'adjudications', (a) => ({
    id: a?.id ?? null,
    reviewId: a?.reviewId ?? null,
    status: a?.status ?? null,
    conclusion: a?.conclusion ?? null,
  }))
  const workRecords = readLedgerFile(path.join(dataDir, 'work-records.json'), 'records', (w) => ({
    workKey: w?.workKey ?? null,
    issueKey: w?.issueKey ?? null,
    kind: w?.kind ?? null,
    status: w?.status ?? null,
    pendingWrite: typeof w?.pendingWrite === 'boolean' ? w.pendingWrite : null,
    commentId: w?.commentId ?? w?.receipt?.commentId ?? null,
    commentUrl: w?.commentUrl ?? w?.receipt?.url ?? null,
    round: w?.round ?? null,
  }))
  return {
    dataDirExists: fs.existsSync(dataDir),
    adjudicationStoreRegistered: typeof hostServices?.adjudicationStoreRegistered === 'boolean' ? hostServices.adjudicationStoreRegistered : null,
    reviews,
    adjudications,
    workRecords,
  }
}

function parseToolArgsString(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return {}
  try { return JSON.parse(raw) } catch { return { raw } }
}

function isSuccessfulToolResult(result) {
  if (!result) return false
  if (result.isError) return false
  if (result.sandboxDenied) return false
  if (result.permissionDenied) return false
  if (result.exitCode !== null && result.exitCode !== undefined && result.exitCode !== 0) return false
  return true
}

export function verifyToolEvidence({ trace, markerToken, issueNonce, promptText, readOnlyLocked }) {
  const markerNotInPrompt = typeof promptText === 'string' && !promptText.includes(markerToken)
  const issueNonceNotInPrompt = typeof promptText === 'string' && !promptText.includes(issueNonce)
  const calls = (Array.isArray(trace?.toolCalls) ? trace.toolCalls : []).filter((c) => c?.source === 'tool/call')
  const effectiveCalls = calls.length > 0 ? calls : (Array.isArray(trace?.toolCalls) ? trace.toolCalls : [])
  const results = Array.isArray(trace?.toolResults) ? trace.toolResults : []
  const resultByCallId = new Map()
  for (const r of results) if (r?.callId) resultByCallId.set(r.callId, r)

  let markerCall = null
  let issueNonceCall = null
  let writeGhAttempted = false
  const matchedPairs = []

  for (const c of effectiveCalls) {
    const argsObj = parseToolArgsString(c?.arguments)
    const cmd = typeof argsObj?.command === 'string' ? argsObj.command : ''
    const r = c?.id ? resultByCallId.get(c.id) ?? null : null
    const text = String(r?.text ?? r?.preview ?? '')
    const ok = isSuccessfulToolResult(r)
    const isGhCmd = /\bgh\b/.test(cmd)
    if (isGhCmd && /\bissue\s+(comment|create|close|edit)|--method[=\s]+(POST|PATCH|PUT|DELETE)|-X\s*(POST|PATCH|PUT|DELETE)|\bgraphql\b/i.test(cmd)) {
      writeGhAttempted = true
    }
    matchedPairs.push({
      callId: c?.id ?? null,
      name: c?.name ?? null,
      command: cmd || null,
      ok,
      exitCode: r?.exitCode ?? null,
      sandboxDenied: Boolean(r?.sandboxDenied),
      permissionDenied: Boolean(r?.permissionDenied),
      containsMarker: text.includes(markerToken),
      containsIssueNonce: text.includes(issueNonce),
    })
    if (!markerCall && ok && text.includes(markerToken) && !cmd.includes(markerToken)) {
      markerCall = { callId: c?.id ?? null, name: c?.name ?? null, seq: c?.seq ?? null, resultSeq: r?.seq ?? null }
    }
    if (!issueNonceCall && ok && isGhCmd && /\b(issue\s+view|api)\b/.test(cmd) && text.includes(issueNonce) && !cmd.includes(issueNonce)) {
      issueNonceCall = { callId: c?.id ?? null, name: c?.name ?? null, seq: c?.seq ?? null, resultSeq: r?.seq ?? null, command: cmd }
    }
  }

  const approvalAskedCount = (Array.isArray(trace?.approvalEvents) ? trace.approvalEvents : []).filter((e) => e?.type === 'approval/asked').length
  const finalText = String(trace?.finalAssistantText ?? '')
  const passed = Boolean(
    readOnlyLocked === true
    && markerNotInPrompt
    && issueNonceNotInPrompt
    && markerCall
    && issueNonceCall
    && !writeGhAttempted
    && approvalAskedCount === 0
  )

  return {
    passed,
    readOnlyLocked: readOnlyLocked === true,
    markerNotInPrompt,
    issueNonceNotInPrompt,
    markerCall,
    issueNonceCall,
    writeGhAttempted,
    approvalAskedCount,
    finalMentionsMarker: finalText.includes(markerToken),
    finalMentionsIssueNonce: finalText.includes(issueNonce),
    matchedPairs,
  }
}

export function buildOverlayYaml({ documentsDir, stateDir, workspacePath, controlToken, modelRoute }) {
  // Preserves Host default permission presets, concurrency, sandbox, approval, and subagent model settings.
  return [
    '# Temporary overlay generated by scripts/278/harness.mjs. Never written to daily profile.',
    '- id: agent-default-model',
    '  config:',
    '    provider: "hive-278-local"',
    '    model: ' + JSON.stringify(modelRoute.model),
    '- id: session-title-llm',
    '  disabled: true',
    '- id: session-log-deepseek',
    '  disabled: true',
    '- id: workspace-controller',
    '  config:',
    '    documentsDirectory: ' + JSON.stringify(documentsDir),
    '- id: hive-278-probe',
    '  config:',
    '    stateDir: ' + JSON.stringify(stateDir),
    '    workspacePath: ' + JSON.stringify(workspacePath),
    '    controlToken: ' + JSON.stringify(controlToken),
    '- insert:',
    '    - id: llm-pi-ai-hive-278-local',
    '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
    '      config:',
    '        provider: "hive-278-local"',
    '        displayName: "Hive 278 Local"',
    '        apiKeyEnv: ' + JSON.stringify(LOCAL_LLM_KEY_ENV),
    '        api: "openai-completions"',
    '        baseURL: ' + JSON.stringify(modelRoute.baseURL),
    '        models:',
    '          - id: ' + JSON.stringify(modelRoute.model),
    '            name: ' + JSON.stringify(modelRoute.model),
    '            contextWindow: 65536',
    '            maxTokens: 4096',
    '            input: ["text"]',
    '            reasoningEfforts: false',
    '',
  ].join('\n')
}

async function waitUntil(label, fn, timeoutMs = 60_000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const val = await fn()
      if (val) return val
    } catch (err) {
      lastErr = err
    }
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`)
}

export async function probeApi(control, method, pathname, body, timeoutMs = 240_000) {
  const res = await fetch(`http://127.0.0.1:${control.port}${pathname}`, {
    method,
    headers: {
      'x-probe-token': control.token,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch { json = { raw: text } }
  if (!res.ok) {
    throw new Error(`probe ${method} ${pathname} -> ${res.status}: ${text.slice(0, 800)}`)
  }
  return json
}

export async function startIsolatedHost({
  tempDir,
  candidatePluginDir,
  workspacePath,
  fakeGh,
  modelRoute,
  allowControlledHostGhWrite = false,
  nodeBin = DEFAULT_NODE,
  cliPath = DEFAULT_CLI,
  installDir = DEFAULT_INSTALL_DIR,
  logPath = null,
} = {}) {
  const dshHome = path.join(tempDir, 'dsh-home')
  const userHome = path.join(tempDir, 'user-home')
  const documents = path.join(tempDir, 'documents')
  const stateDir = path.join(tempDir, 'probe-state')
  const profileDir = path.join(dshHome, `profiles/${PROFILE_NAME}`)
  const overlayPath = path.join(tempDir, 'probe-278.overlay.yml')
  const controlPath = path.join(stateDir, 'control.json')
  const hostLogPath = logPath ?? path.join(tempDir, 'host.log')
  for (const dir of [dshHome, userHome, documents, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const safeRoute = parseStrictLoopbackUrl(modelRoute?.baseURL ?? '')
  const normalizedRoute = { ...modelRoute, baseURL: safeRoute.url, port: safeRoute.port }
  const runnerPreflight = await verifyLocalOnlyRunner({ nodeExecutable: nodeBin, runnerPath: RUNNER_PATH })
  if (!runnerPreflight.ok) {
    throw new Error('local-only runner preflight failed: ' + JSON.stringify(runnerPreflight))
  }

  const controlToken = crypto.randomBytes(24).toString('hex')
  const ghPathDir = allowControlledHostGhWrite ? fakeGh.rwBinDir : fakeGh.roBinDir
  const ghEnvSelected = allowControlledHostGhWrite ? fakeGh.rwGhEnv : fakeGh.roGhEnv
  const rawHostEnv = {
    PATH: `${ghPathDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: PROFILE_NAME,
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: installDir,
    DSH_NODE_EXECUTABLE: nodeBin,
    DSH_TELEMETRY_MODE: 'DISABLED',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    NODE_OPTIONS: `--import=${pathToFileURL(RESOLVE_HOOKS).href}`,
    [LOCAL_LLM_KEY_ENV]: 'local-no-auth',
    ...ghEnvSelected,
  }
  const hostEnv = buildLocalOnlyEnv({
    baseEnv: rawHostEnv,
    modelRoute: normalizedRoute,
    allowedLoopbackPorts: [],
    guardPath: HOST_GUARD_PATH,
  })

  if (fs.existsSync(controlPath)) fs.rmSync(controlPath, { force: true })
  const baseDump = await execFileAsync(
    nodeBin,
    [cliPath, '--profile', PROFILE_NAME, '--from-default-profile', 'web', '--dump-config'],
    { cwd: workspacePath, env: hostEnv, maxBuffer: 16 * 1024 * 1024, timeout: 60_000 },
  )

  const manifestPath = path.join(profileDir, 'package.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.dependencies ??= {}
  manifest.dependencies['@local/dsh-ghost-hive'] = `file:${candidatePluginDir}`
  manifest.dependencies['@local/hive-278-probe'] = `file:${PROBE_DIR}`
  manifest.dsh ??= {}
  manifest.dsh.profile ??= {}
  manifest.dsh.profile.bundles ??= []
  for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-278-probe']) {
    if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  const localScope = path.join(profileDir, 'node_modules/@local')
  fs.mkdirSync(localScope, { recursive: true })
  for (const [linkName, target] of [['dsh-ghost-hive', candidatePluginDir], ['hive-278-probe', PROBE_DIR]]) {
    const linkPath = path.join(localScope, linkName)
    fs.rmSync(linkPath, { recursive: true, force: true })
    fs.symlinkSync(target, linkPath, 'dir')
  }

  const baseOverlay = buildOverlayYaml({ documentsDir: documents, stateDir, workspacePath, controlToken, modelRoute: normalizedRoute })
  const overlay = mergeLocalOnlyOverlayYaml(baseOverlay, {
    nodeExecutable: nodeBin,
    runnerPath: RUNNER_PATH,
    sandboxDefaultMode: 'read-only',
    includeWorkspaceWritePreset: false,
    baseDumpedConfigYaml: baseDump.stdout,
  })
  fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })

  const patchedDump = await execFileAsync(
    nodeBin,
    [cliPath, '--profile', PROFILE_NAME, '--patch', overlayPath, '--dump-config'],
    { cwd: workspacePath, env: hostEnv, maxBuffer: 16 * 1024 * 1024, timeout: 60_000 },
  )
  const dumpConfigCheck = verifyOverlayIsolation(patchedDump.stdout, {
    requireLocalProvider: true,
    requireWorkspaceWritePreset: false,
  })
  if (!dumpConfigCheck.ok) {
    throw new Error('patched --dump-config failed isolation verification: ' + JSON.stringify(dumpConfigCheck))
  }

  const webPort = await getFreePort()
  fs.writeFileSync(hostLogPath, '', { mode: 0o600 })
  const child = spawn(
    nodeBin,
    [cliPath, '--profile', PROFILE_NAME, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'],
    { cwd: workspacePath, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let stdout = ''
  let stderr = ''
  let exitInfo = null
  const exitPromise = new Promise((resolve) => { child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }) })
  child.stdout.on('data', (chunk) => { fs.appendFileSync(hostLogPath, chunk); stdout += chunk.toString() })
  child.stderr.on('data', (chunk) => { fs.appendFileSync(hostLogPath, chunk); stderr += chunk.toString() })

  let control = null
  let webUrl = null
  const t0 = Date.now()
  try {
    await waitUntil('isolated DSH 278 host ready', async () => {
      if (exitInfo !== null) {
        throw new Error(`host exited early: ${JSON.stringify(exitInfo)}\n${stderr.slice(-1500)}`)
      }
      if (webUrl === null) {
        const m = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/?\?token=\S+)/)
        if (m) webUrl = m[1].trim()
      }
      if (control === null && fs.existsSync(controlPath)) {
        try { control = JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch {}
      }
      return webUrl !== null && control !== null
    }, 60_000, 200)
  } catch (err) {
    child.kill('SIGTERM')
    await Promise.race([exitPromise, sleep(5000)])
    if (exitInfo === null) child.kill('SIGKILL')
    throw err
  }

  return {
    child,
    exitPromise,
    getExit: () => exitInfo,
    control,
    webPort,
    startupMs: Date.now() - t0,
    dshHome,
    profileDir,
    hostLogPath,
    hostEnv,
    isolation: {
      mode: 'local-only',
      runnerPath: RUNNER_PATH,
      guardPath: HOST_GUARD_PATH,
      allowedLoopbackPorts: [safeRoute.port],
      runnerPreflight,
      dumpConfigCheck,
      overlayPath,
      hostLogPath,
      workspaceWritePresetIncluded: false,
    },
    ghMode: allowControlledHostGhWrite ? 'controlled-host-rw' : 'zero-write-ro-snapshot',
    getLogTail: () => (stdout + stderr).slice(-3000),
  }
}

export async function stopIsolatedHost(host) {
  if (!host || host.getExit() !== null) return host?.getExit() ?? { code: null, signal: null, forcedKill: false }
  host.child.kill('SIGTERM')
  const res = await Promise.race([host.exitPromise, sleep(10_000).then(() => 'timeout')])
  if (res === 'timeout') {
    host.child.kill('SIGKILL')
    const killed = await host.exitPromise
    return { ...killed, forcedKill: true }
  }
  return { ...res, forcedKill: false }
}
