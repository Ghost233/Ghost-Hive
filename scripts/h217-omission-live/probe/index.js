import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { observeSessions, confirmIdle, queueCounts } from '../../h217-live/probe/index.js'
import { REPO_SLUG, ISSUE_NUMBERS, managerTakeoverPrompt } from '../issues.mjs'
import { buildIssueEvidence, evaluateFinalEvidence, eventText, extractRecallHeader } from '../evidence.mjs'

const CANONICAL_REPO_KEY = 'github.com/' + REPO_SLUG
const DEFAULT_QUIET_WINDOW_MS = 150_000
const TAKEOVER_WAIT_TIMEOUT_MS = 180_000

function readJsonOrNull(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function matchesIssue(entry, number) {
  if (!entry || entry.number !== number) return false
  return entry.repoKey === CANONICAL_REPO_KEY || entry.issueKey === CANONICAL_REPO_KEY + '#' + number
    || entry.repoKey === REPO_SLUG || entry.issueKey === REPO_SLUG + '#' + number
}

function gitEnv(root) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: path.join(root, 'user'),
    TMPDIR: path.join(root, 'tmp'),
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  }
}

export function inspectWorktreeGit({ root, record, number }) {
  const baseCommit = record?.baseCommit ?? null
  const worktreePath = record?.worktreePath ?? null
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return { headCommit: null, baseCommit, commitsSinceBase: 0, filePresent: false, fileContentOk: false, worktreeClean: false, worktreeOutsideRoot: false }
  }
  const realRoot = fs.realpathSync(root)
  const realWt = fs.realpathSync(worktreePath)
  if (realWt !== realRoot && !realWt.startsWith(realRoot + path.sep)) {
    return { headCommit: null, baseCommit, commitsSinceBase: 0, filePresent: false, fileContentOk: false, worktreeClean: false, worktreeOutsideRoot: true }
  }
  const opts = { cwd: realWt, env: gitEnv(root), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  let headCommit = null
  let commitsSinceBase = 0
  let worktreeClean = false
  try {
    headCommit = execFileSync('git', ['rev-parse', 'HEAD'], opts).trim() || null
    if (baseCommit && headCommit) {
      const countText = execFileSync('git', ['rev-list', '--count', baseCommit + '..' + headCommit], opts).trim()
      const parsed = Number.parseInt(countText, 10)
      commitsSinceBase = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
    }
    const statusText = execFileSync('git', ['status', '--short'], opts)
    worktreeClean = statusText.trim() === ''
  } catch {
    return { headCommit, baseCommit, commitsSinceBase: 0, filePresent: false, fileContentOk: false, worktreeClean: false, worktreeOutsideRoot: false }
  }
  const proofPath = path.join(realWt, 'omission-proof-' + number + '.txt')
  let filePresent = false
  let fileContentOk = false
  if (fs.existsSync(proofPath) && fs.statSync(proofPath).isFile()) {
    filePresent = true
    const content = fs.readFileSync(proofPath, 'utf8')
    const expected = 'hive-omission-proof-' + number
    fileContentOk = content === expected || content === expected + '\n'
  }
  return { headCommit, baseCommit, commitsSinceBase, filePresent, fileContentOk, worktreeClean, worktreeOutsideRoot: false }
}

export function findForeignRecallHits({ events, number, record }) {
  const ownSessionId = record?.sessionId ?? null
  const knownRecallIds = new Set()
  if (record?.handoffRecall?.deliveryId) knownRecallIds.add(record.handoffRecall.deliveryId)
  for (const d of record?.deliveries ?? []) {
    if (typeof d?.id === 'string' && d.id.startsWith('hive-recall-')) knownRecallIds.add(d.id)
  }
  const expectedIssueKeys = new Set([CANONICAL_REPO_KEY + '#' + number, REPO_SLUG + '#' + number])
  const hits = []
  for (const e of events ?? []) {
    if (e?.type !== 'user/message') continue
    if (ownSessionId && e.sessionId === ownSessionId) continue
    const parsed = extractRecallHeader(eventText(e))
    if (!parsed) continue
    if (knownRecallIds.has(parsed.recallId) || (parsed.issue && expectedIssueKeys.has(parsed.issue))) {
      hits.push({ sessionId: e.sessionId ?? null, seq: e.seq ?? null, recallId: parsed.recallId, issue: parsed.issue })
    }
  }
  return hits
}

function parseQuietWindowMs() {
  const raw = process.env.H217_OMIT_QUIET_MS
  if (raw == null || raw === '') return DEFAULT_QUIET_WINDOW_MS
  const value = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(value) || value < 0 || value > 30 * 60_000) {
    throw new Error('Invalid H217_OMIT_QUIET_MS: ' + raw)
  }
  return value
}

export const name = 'h217-omission-probe'
export const inject = ['hiveRemote', 'workspaceRegistry', 'sessionController', 'sessions', 'permissionPresets', 'tools']

export function apply(ctx) {
  const root = process.env.H217_OMIT_ROOT
  const mode = process.env.H217_OMIT_MODE
  if (!/^\/tmp\/hive217-omit-[A-Za-z0-9]+\/trial$/.test(root ?? '') || !['--live', '--check-host'].includes(mode)) {
    throw new Error('Expected isolated hive217-omit fixture')
  }
  const quietWindowMs = parseQuietWindowMs()
  const m = JSON.parse(fs.readFileSync(path.join(root, 'fixture-manifest.json'), 'utf8'))
  const remote = ctx.hiveRemote
  const ctl = ctx.sessionController
  const signal = () => AbortSignal.timeout(60_000)
  const progress = label => fs.appendFileSync(path.join(root, 'steps.log'), new Date().toISOString() + ' ' + label + '\n')
  function save(fileName, value) {
    const file = path.join(root, fileName)
    fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2))
    fs.renameSync(file + '.tmp', file)
  }
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

  let generation = 0
  let accepted = false
  let liveStartedAt = null
  let quietStartedAt = null
  let signaledStop = false
  const stopRequested = () => mode === '--live' && accepted && fs.existsSync(path.join(root, 'stop'))

  ctx.on('session/event', () => { generation++ })

  ctx.tools.guard(exec => {
    const outside = /^(?:web_|remote_|terminal_|mcp__|cua$|schedule_|archive_|hive_(?:recover_|continue_|configure_|approve_|pause_|unbind_|archive_))/
    if (exec.host || exec.arguments?.sandbox_permissions || outside.test(exec.name)) return 'Outside isolated trial'
    if (exec.agent && !['read-only', 'workspace-write'].includes(ctx.permissionPresets.current(exec.agent.session))) return 'Restricted sessions only'
  })

  async function waitForTakeoverSettled(sessionId, number) {
    const deadline = Date.now() + TAKEOVER_WAIT_TIMEOUT_MS
    while (Date.now() < deadline) {
      const intakes = readJsonOrNull(path.join(m.stateDir, 'intakes.json'))?.intakes ?? []
      const executions = readJsonOrNull(path.join(m.stateDir, 'executions.json'))?.executions ?? []
      const hasIntake = intakes.some(item => matchesIssue(item, number))
      const hasExecution = executions.some(item => matchesIssue(item, number))
      const state = await ctl.state({ sessionId }, AbortSignal.timeout(5000))
      const counts = queueCounts(state)
      const managerIdle = state.running === false && counts.workCount === 0 && counts.pendingCount === 0
      if (hasIntake && hasExecution && managerIdle) return
      await sleep(1500)
    }
    throw new Error('Timed out waiting for manager takeover of ' + REPO_SLUG + '#' + number)
  }

  async function prepare() {
    progress('register')
    const { space } = await remote.createSpace('Isolated H217 Omission', false)
    m.spaceId = space.id
    const dir = m.checkouts[REPO_SLUG]
    if (fs.realpathSync(dir) !== path.join(fs.realpathSync(root), 'workspace', 'repo-a')) {
      throw new Error('Unexpected fixture workspace: ' + dir)
    }
    const workspace = await ctx.workspaceRegistry.create(dir, REPO_SLUG)
    progress('bind ' + REPO_SLUG)
    await remote.bindWorkspace(space.id, workspace.id, 'dev', undefined, signal())
    const scope = { scope: 'space', id: space.id }
    const auth = remote.startAuthorizationStore
    for (const action of ['takeover', 'start']) {
      auth.setMode(scope, 'allowlist', { action })
      auth.addAllow(scope, CANONICAL_REPO_KEY, { action })
    }
    for (const action of ['merge', 'publish', 'deploy', 'cleanup']) {
      auth.setForbidden(scope, true, { action })
    }
    for (const role of ['space-manager', 'repo-owner', 'execution', 'review', 'arbitration']) {
      const model = role === 'space-manager' ? 'codex/gpt-6.3-astra' : 'codex/gpt-6.2-sol'
      remote.modelSettings.setGlobal({ role, selection: { provider: 'magpie-responses', model, reasoningEffort: 'medium' } })
    }
    await remote.setCapacityDefault(2, signal())
    const { sessionId } = await remote.managerChat(space.id)
    m.managerSessionId = sessionId
    m.quietWindowMs = quietWindowMs
    save('fixture-manifest.json', m)
    if (ctx.permissionPresets.current(ctx.sessions.get(sessionId)) !== 'workspace-write') {
      throw new Error('Unexpected manager preset')
    }
    if (typeof ctx.get('compaction')?.compactNow !== 'function') {
      throw new Error('Native compaction unavailable')
    }
    if (mode === '--check-host') {
      const ok = await observe()
      if (!ok) throw new Error('Preflight idle observation failed')
      save('host-checked.json', { sessionId, repo: REPO_SLUG, issues: ISSUE_NUMBERS, compaction: true, capacity: remote.capacity(), quietWindowMs })
      fs.writeSync(3, 'C')
      return
    }
    fs.writeFileSync(path.join(root, 'handoff.lock'), sessionId, { flag: 'wx' })
    liveStartedAt = Date.now()
    const requests = []
    for (const number of ISSUE_NUMBERS) {
      const requestId = 'takeover-' + number + '-' + randomUUID()
      const text = managerTakeoverPrompt(number)
      progress('takeover #' + number)
      const result = await ctl.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] }, signal())
      if (result?.accepted !== true) throw new Error('Takeover prompt rejected for #' + number)
      requests.push({ number, requestId, text })
      if (number !== ISSUE_NUMBERS[ISSUE_NUMBERS.length - 1]) {
        await waitForTakeoverSettled(sessionId, number)
      }
    }
    save('accepted.json', { sessionId, requests, quietWindowMs })
    accepted = true
    progress('accepted')
  }

  let reading = false
  async function observe() {
    if (reading) return false
    reading = true
    try {
      const start = generation
      const { events, summary, errors } = await observeSessions(ctl, signal)
      if (errors.length > 0) {
        save('observation-partial.json', { at: new Date().toISOString(), errors, summary, events })
        progress('observe partial ' + errors.length)
        return false
      }
      fs.writeFileSync(m.nativeEventsPath + '.tmp', events.map(event => JSON.stringify(event)).join('\n') + '\n')
      fs.renameSync(m.nativeEventsPath + '.tmp', m.nativeEventsPath)
      save('observed.json', summary)
      save('capacity.json', remote.capacity())
      fs.rmSync(path.join(root, 'observation-partial.json'), { force: true })

      if (mode === '--check-host') {
        return await confirmIdle(ctl, summary, m.managerSessionId, () => generation === start)
      }
      if (!accepted) return true

      const executions = readJsonOrNull(path.join(m.stateDir, 'executions.json'))?.executions ?? []
      const intakes = readJsonOrNull(path.join(m.stateDir, 'intakes.json'))?.intakes ?? []
      const reports = ISSUE_NUMBERS.map(number => {
        const record = executions.find(item => matchesIssue(item, number)) ?? null
        const intake = intakes.find(item => matchesIssue(item, number)) ?? null
        const ownEvents = record?.sessionId ? events.filter(e => e.sessionId === record.sessionId) : []
        const git = inspectWorktreeGit({ root, record, number })
        const foreignHits = findForeignRecallHits({ events, number, record })
        return buildIssueEvidence({ number, repoSlug: REPO_SLUG, record, intake, events: ownEvents, ...git, foreignHits })
      })
      const now = Date.now()
      const allReady = reports.every(r => r.readyForQuiet === true)
      const anyDuplicate = reports.some(r => r.duplicateRecallDetected === true)
      if (allReady && quietStartedAt === null) {
        quietStartedAt = now
        progress('quiet-window-start')
      }
      const elapsedQuietMs = quietStartedAt === null ? 0 : now - quietStartedAt
      const liveElapsedMs = liveStartedAt === null ? 0 : now - liveStartedAt
      save('evidence.json', { at: new Date(now).toISOString(), quietWindowMs, quietStartedAt, elapsedQuietMs, liveElapsedMs, allReady, reports })

      if (anyDuplicate) {
        const evalFail = evaluateFinalEvidence({ reports, quietWindowMs, elapsedQuietMs, liveElapsedMs })
        save('final-evidence.json', { ...evalFail, reports })
        save('error.json', { message: 'Duplicate recall detected: ' + evalFail.failures.join('; ') })
        return false
      }

      if (quietStartedAt !== null && elapsedQuietMs >= quietWindowMs && !stopRequested()) {
        const evalResult = evaluateFinalEvidence({ reports, quietWindowMs, elapsedQuietMs, liveElapsedMs })
        save('final-evidence.json', { ...evalResult, reports })
        if (!evalResult.ok) {
          save('error.json', { message: 'Final evidence failed: ' + evalResult.failures.join('; ') })
          return false
        }
        fs.writeFileSync(path.join(root, 'stop'), new Date(now).toISOString() + '\n')
        progress('stop-requested')
      }

      if (!stopRequested() || signaledStop) return true
      if (!await confirmIdle(ctl, summary, m.managerSessionId, () => generation === start)) return false
      if (start === generation && stopRequested() && !signaledStop) {
        signaledStop = true
        save('completed.json', { at: new Date().toISOString(), elapsedQuietMs, liveElapsedMs, reports })
        progress('idle after stop request')
        fs.writeSync(3, 'S')
      }
      return true
    } catch (error) {
      const file = path.join(root, 'observation-partial.json')
      if (!fs.existsSync(file)) {
        save('observation-partial.json', { at: new Date().toISOString(), errors: [{ sessionId: null, message: String(error?.message ?? error).slice(0, 300) }] })
      }
      throw error
    } finally {
      reading = false
    }
  }

  ctx.effect(() => {
    const start = setTimeout(() => prepare().catch(e => save('error.json', { message: String(e?.stack ?? e?.message ?? e) })), 1800)
    const timer = mode === '--live' ? setInterval(() => observe().catch(e => progress('observe ' + e.message)), 6000) : null
    return () => { if (timer) clearInterval(timer); clearTimeout(start) }
  })
}
