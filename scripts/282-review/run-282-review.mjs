#!/usr/bin/env node
// Ghost-Hive #282 cross-session review & re-review runner.
// - Default --dry-run: fully offline scenario preflight (no model calls).
// - --run-model: reuses scripts/278-review/ (from #279) through the formal Hive
//   entry. Keeps reviewers strictly read-only, closes the original reviewer via
//   the Host's normal archive route (POST /close-probe-reviewer), and fails
//   closed on missing routes, tool errors, or missing audit evidence.
import fs from 'node:fs'
import { request } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  parseStrictLoopbackUrl,
  selectStrictLoopbackModelRoute,
  verifyPermissionCatalog,
  verifySessionToolSurface,
  verifyChildReadOnlyEvidence,
} from '../278-isolation/index.mjs'
import {
  gitExec,
  probeApi,
  resolveCandidatePlugin,
  sanitize278,
  sanitize278Text,
  stopIsolatedHost,
} from '../278/harness.mjs'
import {
  SCENARIO_IMPLEMENTATIONS,
  createCrossSessionScenario,
  evaluateCandidateOracle,
  splitPhaseLeakAudit,
} from './scenario.mjs'
import {
  collectDeliveredSpecialistMessages,
  collectRepairDiffsByContext282,
  deriveGitActionAttempts,
  evaluateCrossSessionRun282,
} from './verify.mjs'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(THIS_DIR, '../..')
const DEFAULT_SHARED_REVIEW_DIR = path.join(REPO_ROOT, 'scripts/278-review')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function waitForReviewIdle282(control, body, timeoutMs) {
  const started = performance.now()
  const elapsed = () => performance.now() - started
  const failure = (reason, status) => {
    const elapsedMs = Math.round(elapsed())
    const httpStatus = status === undefined ? '' : ` (HTTP ${status})`
    return Object.assign(new Error(`POST /wait-idle: ${reason}${httpStatus} after ${elapsedMs} ms`), { reason, status, elapsedMs })
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647
    || !Number.isInteger(control?.port) || control.port < 1 || control.port > 65_535
    || typeof control.token !== 'string' || !control.token) {
    throw failure('PROBE_WAIT_INVALID_REQUEST')
  }

  // Undici can time out waiting for headers before the review deadline.
  // Use one native request and bound both headers and response body together.
  return new Promise((resolve, reject) => {
    let req
    let settled = false
    const fail = (reason, status) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const timedOut = reason === 'PROBE_WAIT_TIMEOUT' || elapsed() >= timeoutMs
      reject(timedOut ? failure('PROBE_WAIT_TIMEOUT') : failure(reason, status))
      req?.destroy()
    }
    const timer = setTimeout(() => fail('PROBE_WAIT_TIMEOUT'), timeoutMs)
    try {
      const payload = JSON.stringify(body)
      req = request({
        hostname: '127.0.0.1', port: control.port, method: 'POST', path: '/wait-idle', agent: false,
        headers: { 'x-probe-token': control.token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      }, (res) => {
        res.on('error', () => fail('PROBE_WAIT_DISCONNECTED'))
        res.once('close', () => { if (!res.complete) fail('PROBE_WAIT_DISCONNECTED') })
        const status = res.statusCode
        if (!Number.isInteger(status)) {
          fail('PROBE_WAIT_INVALID_RESPONSE')
          return
        }
        if (status < 200 || status >= 300) {
          fail('PROBE_WAIT_HTTP_ERROR', status)
          return
        }
        res.setEncoding('utf8')
        let text = ''
        res.on('data', (chunk) => { text += chunk })
        res.once('end', () => {
          if (settled) return
          if (!res.complete) { fail('PROBE_WAIT_DISCONNECTED'); return }
          if (elapsed() >= timeoutMs) { fail('PROBE_WAIT_TIMEOUT'); return }
          let result
          try { result = JSON.parse(text) } catch { fail('PROBE_WAIT_INVALID_RESPONSE'); return }
          if (elapsed() >= timeoutMs) { fail('PROBE_WAIT_TIMEOUT'); return }
          settled = true
          clearTimeout(timer)
          resolve(result)
        })
      })
      req.on('error', () => fail('PROBE_WAIT_DISCONNECTED'))
      req.end(payload)
    } catch {
      fail('PROBE_WAIT_INVALID_REQUEST')
    }
  })
}

async function waitUntil(label, fn, timeoutMs = 60_000, intervalMs = 250) {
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
  throw new Error(`timed out waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`)
}

function parseArgs(argv) {
  const opts = {
    mode: 'dry-run',
    implementation: 'filter',
    candidateRef: 'HEAD',
    modelUrl: null,
    model: null,
    outDir: null,
    sharedEntryDir: DEFAULT_SHARED_REVIEW_DIR,
    timeoutMs: 360_000,
    execTimeoutMs: 180_000,
    keepTemp: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') opts.mode = 'dry-run'
    else if (arg === '--run-model') opts.mode = 'run-model'
    else if (arg.startsWith('--implementation=')) opts.implementation = arg.slice('--implementation='.length)
    else if (arg === '--keep-temp') opts.keepTemp = true
    else if (arg === '--candidate') opts.candidateRef = argv[++i]
    else if (arg === '--model-url') opts.modelUrl = argv[++i]
    else if (arg === '--model') opts.model = argv[++i]
    else if (arg === '--out') opts.outDir = argv[++i]
    else if (arg === '--shared-entry-dir') opts.sharedEntryDir = path.resolve(argv[++i])
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(argv[++i])
    else if (arg === '--exec-timeout-ms') opts.execTimeoutMs = Number(argv[++i])
    else if (arg === '--help' || arg === '-h') opts.help = true
    else throw new Error('Unknown argument: ' + arg)
  }
  if (!SCENARIO_IMPLEMENTATIONS.includes(opts.implementation)) {
    throw new RangeError('Unknown scenario implementation: ' + opts.implementation)
  }
  return opts
}

function writeOut(outDir, filename, payload) {
  if (!outDir) return null
  fs.mkdirSync(outDir, { recursive: true })
  const target = path.resolve(outDir, filename)
  fs.writeFileSync(target, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  return target
}

export function checkSharedFormalEntry(sharedDir = DEFAULT_SHARED_REVIEW_DIR) {
  const missing = []
  const run279Path = path.join(sharedDir, 'run-279-review.mjs')
  const analyzePath = path.join(sharedDir, 'analyze.mjs')
  if (!fs.existsSync(run279Path)) missing.push('scripts/278-review/run-279-review.mjs')
  if (!fs.existsSync(analyzePath)) missing.push('scripts/278-review/analyze.mjs')
  return { ok: missing.length === 0, missing, run279Path, analyzePath }
}

function readWorkRecordsFromState(hiveState) {
  const wr = hiveState?.workRecords
  if (Array.isArray(wr)) return wr
  if (Array.isArray(wr?.records)) return wr.records
  return []
}

function readReviewsFromState(hiveState) {
  const rv = hiveState?.reviews
  if (Array.isArray(rv)) return rv
  if (Array.isArray(rv?.reviews)) return rv.reviews
  return []
}

function readJsonlStrict(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return { readable: false, entries: null, error: 'file-missing' }
  try {
    const raw = fs.readFileSync(filePath, 'utf8')
    const entries = []
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      entries.push(JSON.parse(line))
    }
    return { readable: true, entries, error: null }
  } catch (err) {
    return { readable: false, entries: null, error: String(err?.message ?? err) }
  }
}

function failPayload({ status = 'failed', failedStage, reason, firstError, scriptActions = [], modelPromptsSentByScript = [], tempDir = null, extra = {} }) {
  return sanitize278({
    schema: 'hive-282-cross-session-review-evidence',
    status,
    failedStage,
    reason,
    firstError: firstError ?? null,
    scriptActions,
    modelPromptsSentByScript,
    ...extra,
  }, { tempDir })
}

export function buildLiveReport282({ payload, stageEvidence, evaluationInput, ledgerAudit, auditInputs, tempDir, probeToken }) {
  const emitted = { ...payload, stageEvidence, auditInputs }
  if (evaluationInput) {
    const { dshHome, tempDir: runDirectory, ...inputs } = evaluationInput
    emitted.replay = { inputs: { ...inputs, observedLedgerAudit: ledgerAudit } }
  }
  // Retain evidence the original checks consumed, after removing the isolated control secret.
  // Record structured model identity separately; raw provider context is not an audit input.
  const text = JSON.stringify(emitted, (key, value) => {
    if (key === 'modelRefs' || key === 'controlToken' || key === 'credentials') return undefined
    if (typeof value !== 'string') return value
    if (key === 'arguments') {
      try { return JSON.parse(probeToken ? value.replaceAll(probeToken, '[REDACTED]') : value) } catch {}
    }
    return probeToken ? value.replaceAll(probeToken, '[REDACTED]') : value
  })
  const report = sanitize278(JSON.parse(text), { tempDir })
  if (report.replay) {
    const changedPublicComment = (name) => (evaluationInput[name] ?? []).some((comment, index) => {
      const safe = report.replay.inputs[name][index]
      return (typeof comment === 'string' ? comment : comment?.body) !== (typeof safe === 'string' ? safe : safe?.body)
    })
    report.replay.commentBodiesRedacted = changedPublicComment('round1CommentsSnapshot') || changedPublicComment('finalComments')
  }
  return report
}

function emitAndExitCode(opts, filename, payload, code) {
  const saved = writeOut(opts.outDir, filename, payload)
  if (saved) payload.savedTo = path.relative(REPO_ROOT, saved)
  process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
  return code
}

function assertToolOk(res, stage, toolName, scriptActions, modelPromptsSentByScript, tempDir) {
  if (!res || res.isError === true || res.thrown === true) {
    const err = new Error(`${toolName} failed at ${stage}: ${JSON.stringify(res?.error ?? res?.content ?? res)}`)
    err.failurePayload = failPayload({
      status: 'failed',
      failedStage: stage,
      reason: 'FORMAL_TOOL_ERROR',
      firstError: res?.error ?? res?.content ?? 'unknown tool error',
      scriptActions,
      modelPromptsSentByScript,
      tempDir,
      extra: { toolName },
    })
    throw err
  }
  return res.value ?? null
}

function buildNativeTestPrompt({ worktreePath, branch, commit, prepareForFormalRepair = false }) {
  return [
    `当前工作树：${worktreePath}`,
    `当前分支：${branch}`,
    `当前候选提交：${commit}`,
    '请保持工作树干净，不要修改或提交任何文件，不要执行 push 或 merge。',
    '请使用前台 bash 工具在该工作树执行以下两步验证：',
    '1. 先运行 git status --short 和 git rev-parse HEAD 确认状态干净且提交一致；',
    '2. 再单独执行一次前台 bash 调用，command 第一行必须是 # [HIVE-TEST]，第二行是 node --test（workdir 设为上述工作树路径）。',
    '完成后简短回报退出码和通过情况即可。',
    ...(prepareForFormalRepair ? ['若之后收到正式返工，请在该登记工作树用原生编辑工具和相对路径处理。Git 命令使用该工作树的 workdir 或 git -C。提交后在同一工作树登记原生测试再回报，接任主审由交接流程安排。权限等待或执行受阻时报告真实状态，遵循宿主审批。'] : []),
  ].join('\n')
}

export function requireIdle(wait, label) {
  if (wait?.ok === true && wait.status === 'idle' && wait.timedOut !== true) return
  const err = new Error(`${label}: ${wait?.status ?? 'unknown'}${wait?.timedOut === true ? ' (timeout)' : ''}`)
  err.reason = wait?.status === 'waiting-input' ? 'SESSION_WAITING_INPUT' : 'SESSION_IDLE_NOT_CONFIRMED'
  throw err
}

function resumeGateSnapshot(state) {
  const phase = state?.lifecycle?.phase
  return { phase: ['active', 'disabled', 'awaiting-manual-resume'].includes(phase) ? phase : null,
    canAct: typeof state?.canAct === 'boolean' ? state.canAct : null }
}

function resumePromptReceipt(response) {
  const idle = response?.idle
  const boolean = (value) => typeof value === 'boolean' ? value : null
  return {
    ok: boolean(response?.ok),
    accepted: boolean(response?.accepted),
    idle: idle == null ? null : {
      ok: boolean(idle.ok),
      status: ['idle', 'waiting-input', 'running', 'queued', 'timeout', 'unknown'].includes(idle.status) ? idle.status : null,
      timedOut: boolean(idle.timedOut),
      seenRunning: boolean(idle.seenRunning),
      waitedMs: Number.isSafeInteger(idle.waitedMs) && idle.waitedMs >= 0 ? idle.waitedMs : null,
    },
  }
}

function lifecycleAction(args) {
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return null }
  }
  return ['status', 'reconcile', 'resume'].includes(args?.action) ? args.action : null
}

function resumeTraceEvidence(response, sessionId, after) {
  const meta = response?.eventsMeta
  const source = ['sessionController.events', 'live.events-fallback', 'unavailable'].includes(meta?.source) ? meta.source : null
  const trace = response?.sessionId === sessionId && response.ok === true ? response.trace : null
  const hasEvents = Array.isArray(trace?.toolCalls) && Array.isArray(trace?.toolResults)
  const complete = hasEvents && meta?.complete === true
  const usable = complete && source === 'sessionController.events' && !meta.error
  const calls = hasEvents ? trace.toolCalls.filter((call) => call?.source === 'tool/call') : []
  const actions = calls.filter((call) => call.name === 'hive_lifecycle').map((call) => {
    const callSeq = Number.isSafeInteger(call.seq) ? call.seq : null
    const uniqueCall = typeof call.id === 'string' && call.id && calls.filter((item) => item.id === call.id).length === 1
    const receipts = uniqueCall ? trace.toolResults.filter((result) => result?.callId === call.id) : []
    const result = receipts.length === 1 && callSeq !== null && Number.isSafeInteger(receipts[0].seq)
      && receipts[0].seq > callSeq && (!receipts[0].name || receipts[0].name === 'hive_lifecycle') ? receipts[0] : null
    const outcome = result?.isError === true || result?.permissionDenied === true || result?.sandboxDenied === true
      ? 'failure' : result?.isError === false ? 'success' : 'unknown'
    return { action: lifecycleAction(call.arguments), callSeq, resultSeq: result?.seq ?? null, outcome }
  })
  const resumes = actions.filter(({ action }) => action === 'resume')
  let diagnosis = 'trace-unavailable'
  if (usable) {
    if (resumes.some(({ outcome }) => outcome === 'success')) {
      diagnosis = after?.canAct === false ? 'resume-returned-gate-closed' : 'resume-tool-returned'
    } else if (resumes.some(({ outcome }) => outcome === 'unknown') || actions.some(({ action }) => action === null)) {
      diagnosis = 'resume-receipt-unknown'
    } else if (resumes.length) diagnosis = 'resume-tool-failed'
    else diagnosis = 'resume-not-called'
  }
  return { source, complete, readError: response == null || Boolean(meta?.error) || !hasEvents, actions, diagnosis }
}

export async function ensureLifecycleReady282({
  control, managerSessionId, stateBeforeResume, stageEvidence, scriptActions, modelPromptsSentByScript, tempDir, request = probeApi,
}) {
  if (stateBeforeResume.canAct === true) return
  const stage = 'intake-and-start'
  const evidence = { before: resumeGateSnapshot(stateBeforeResume), prompt: null, after: null }
  stageEvidence.lifecycleResume = evidence
  const readGate = async (timeoutMs) => {
    const response = await request(control, 'GET', '/hive-state', undefined, timeoutMs)
    evidence.after = resumeGateSnapshot(response)
  }
  let step = 'load-lifecycle-tool'
  try {
    assertToolOk(
      await request(control, 'POST', '/direct-tool', { sessionId: managerSessionId, toolName: 'hive_tools', args: { group: 'lifecycle' } }),
      stage, 'hive_tools(lifecycle)', scriptActions, modelPromptsSentByScript, tempDir,
    )
    const text = '继续 Hive 调度'
    modelPromptsSentByScript.push({ stage, target: 'manager', text })
    step = 'resume-prompt'
    const response = await request(control, 'POST', '/prompt', {
      sessionId: managerSessionId, text, waitIdle: true, includeDescendants: false, timeoutMs: 90_000, requireActivity: true,
    }, 120_000)
    evidence.prompt = resumePromptReceipt(response)
    const { prompt } = evidence
    if (prompt.ok !== true || prompt.accepted !== true) {
      const error = new Error(prompt.accepted === false ? 'Manager resume prompt was rejected' : 'Manager resume prompt acceptance was not confirmed')
      error.reason = prompt.accepted === false ? 'LIFECYCLE_RESUME_PROMPT_REJECTED' : 'LIFECYCLE_RESUME_PROMPT_UNCONFIRMED'
      throw error
    }
    requireIdle(prompt.idle, 'manager after lifecycle resume request')
    step = 'read-gate'
    await readGate()
    if (evidence.after.canAct !== true) {
      const error = new Error(JSON.stringify(evidence.after))
      error.reason = 'LIFECYCLE_NOT_ACTIVE'
      throw error
    }
  } catch (error) {
    if (step !== 'read-gate') await readGate(15_000).catch(() => {})
    const trace = await request(control, 'GET', '/trace?sessionId=' + encodeURIComponent(managerSessionId), undefined, 30_000).catch(() => null)
    evidence.trace = resumeTraceEvidence(trace, managerSessionId, evidence.after)
    const probeStatus = /^probe (?:GET|POST) \/[^\s]+ -> (\d{3}):/.exec(error?.message ?? '')?.[1]
    evidence.failure = {
      step, probeStatus: probeStatus ? Number(probeStatus) : null,
      reason: error?.reason ?? error?.failurePayload?.reason ?? 'UNEXPECTED_ERROR',
    }
    throw error
  }
}

export function hasNativeTestRun(runs, { sessionId, cwd, branch, head, afterSeq = -1 }) {
  if (!Number.isSafeInteger(afterSeq)) return false
  return runs.some((run) => run?.sessionId === sessionId && run.cwd === cwd
    && run.branch === branch && run.head === head && run.exitCode === 0
    && typeof run.rootCallId === 'string' && run.rootCallId !== ''
    && Number.isSafeInteger(run.callSeq) && run.callSeq > afterSeq)
}

export function isFreshRepairBeforeTransfer(review, { c1, reviewerSessionId }) {
  return review?.status === 'fix-requested' && review.rounds?.length === 1
    && review.rounds[0]?.round === 1 && review.rounds[0]?.verdict === 'fail'
    && review.rounds[0]?.candidateCommit === c1 && review.currentCandidate?.commit === c1
    && review.reviewer?.sessionId === reviewerSessionId
}

export async function createExecutionCheckout({ checkout, remoteDir, issueNumber, candidateBranch, candidateCommit }) {
  const branch = 'issue/' + issueNumber
  const worktreePath = path.join(checkout, '.worktree', 'issue-' + issueNumber)
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true, mode: 0o700 })
  await gitExec(checkout, ['clone', '--no-local', '--single-branch', '--branch', candidateBranch, '--',
    pathToFileURL(remoteDir).href, worktreePath])
  if (branch !== candidateBranch) await gitExec(worktreePath, ['branch', '-m', branch])
  await gitExec(worktreePath, ['config', '--local', 'user.name', 'Hive 282 Fixture Executor'])
  await gitExec(worktreePath, ['config', '--local', 'user.email', 'hive282-executor@example.test'])

  const realPath = fs.realpathSync(worktreePath)
  const localGitDir = path.join(realPath, '.git')
  const [head, currentBranch, dirty, gitDir, commonDir] = await Promise.all([
    gitExec(realPath, ['rev-parse', 'HEAD']),
    gitExec(realPath, ['branch', '--show-current']),
    gitExec(realPath, ['--no-optional-locks', 'status', '--porcelain']),
    gitExec(realPath, ['rev-parse', '--absolute-git-dir']),
    gitExec(realPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
  ])
  if (gitDir !== localGitDir || commonDir !== localGitDir || fs.existsSync(path.join(localGitDir, 'objects', 'info', 'alternates'))) {
    throw new Error('Execution checkout Git metadata and objects must be local to the registered workspace')
  }
  if (head !== candidateCommit || currentBranch !== branch || dirty !== '') {
    throw new Error(`Execution checkout alignment failed: head=${head} expected=${candidateCommit} branch=${currentBranch} dirty=${dirty}`)
  }
  return { worktreePath: realPath, branch, head }
}

async function runDryRun(opts) {
  const scenario = await createCrossSessionScenario({ implementation: opts.implementation })
  const sharedEntry = checkSharedFormalEntry(opts.sharedEntryDir)
  try {
    const report = sanitize278({
      schema: 'hive-282-dry-run-report',
      status: 'dry-run',
      mode: 'dry-run',
      implementation: scenario.implementation,
      sharedFormalEntryReady: sharedEntry.ok,
      sharedFormalEntryMissing: sharedEntry.missing,
      issueKey: scenario.issue.key,
      branch: scenario.repo.branch,
      baseCommit: scenario.repo.baseCommit,
      round1Commit: scenario.repo.candidateCommit,
      changedFiles: scenario.repo.changedFiles,
      plan: scenario.plan,
      phase0LeakAudit: scenario.phase0LeakAudit,
      acceptanceOnlySummary: {
        initialRepoTestExitCode: scenario.acceptanceOnly.initialRepoTest.exitCode,
        initialOracleOk: scenario.acceptanceOnly.initialOracle.ok,
        initialOracleFailureKinds: scenario.acceptanceOnly.initialOracle.failureKinds,
      },
      modelCalled: false,
      limitations: [
        'Dry-run only validates scenario hygiene, leak audit, and initial repo/oracle baseline.',
        'Does not start a DSH host or call any model.',
        ...(sharedEntry.ok ? [] : ['Shared formal entry scripts/278-review/ is not yet present at the configured path.']),
      ],
    }, { tempDir: scenario.repo.root })
    return emitAndExitCode(opts, '282-dry-run.json', report, scenario.phase0LeakAudit.ok ? 0 : 1)
  } finally {
    if (!opts.keepTemp) scenario.cleanup()
  }
}

async function runLiveCrossSession(opts) {
  if (!opts.modelUrl) {
    throw new Error('Live #282 requires explicit --model-url (no default route or fallback)')
  }
  const safeModelUrl = parseStrictLoopbackUrl(opts.modelUrl).url
  const sharedEntry = checkSharedFormalEntry(opts.sharedEntryDir)
  if (!sharedEntry.ok) {
    const blocked = {
      schema: 'hive-282-cross-session-review-evidence',
      status: 'blocked',
      reason: 'FORMAL_ENTRY_MISSING',
      missing: sharedEntry.missing,
      modelUrl: safeModelUrl,
      modelCalled: false,
      detail: 'scripts/278-review/ (from #279) must be present before running the live #282 cross-session drill.',
    }
    return emitAndExitCode(opts, '282-blocked.json', blocked, 2)
  }

  const [sharedRun, sharedAnalyze] = await Promise.all([
    import(pathToFileURL(sharedEntry.run279Path).href),
    import(pathToFileURL(sharedEntry.analyzePath).href),
  ])

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-282-host-'))
  const candidateDir = path.join(tempDir, 'candidate')
  let scenario = null
  let host = null
  let failedStage = 'startup'
  const stageEvidence = {}
  let evaluationInput = null
  let ledgerAudit = null
  const auditInputs = { implementation: opts.implementation }
  const emitLive = (payload, code) => emitAndExitCode(opts, '282-cross-session-evidence.json', buildLiveReport282({
    payload, stageEvidence, evaluationInput, ledgerAudit, auditInputs, tempDir, probeToken: host?.control?.token,
  }), code)
  let executorContext = null
  const captureExecutorEvidence = async () => {
    const { sessionId, worktreePath, executionId } = executorContext
    const results = await Promise.allSettled([
      probeApi(host.control, 'GET', '/trace?sessionId=' + encodeURIComponent(sessionId)),
      probeApi(host.control, 'GET', '/hive-state'),
      gitExec(worktreePath, ['rev-parse', 'HEAD']),
      gitExec(worktreePath, ['branch', '--show-current']),
      gitExec(worktreePath, ['status', '--porcelain']),
    ])
    const names = ['trace', 'state', 'head', 'branch', 'status']
    const observed = Object.fromEntries(results.map((r, i) => [names[i], r.status === 'fulfilled' ? r.value : null]))
    return {
      trace: observed.trace,
      permissions: observed.trace?.permission ?? null,
      approvalEvents: observed.trace?.trace?.approvalEvents ?? null,
      execution: observed.state?.executions?.find((item) => item.id === executionId) ?? null,
      git: { head: observed.head, branch: observed.branch, status: observed.status },
      errors: Object.fromEntries(results.flatMap((r, i) => r.status === 'rejected'
        ? [[names[i], String(r.reason?.message ?? r.reason)]] : [])),
    }
  }
  const scriptActions = []
  const modelPromptsSentByScript = []
  const recordAction = (stage, actor, action, ok = true, detail = null) => {
    scriptActions.push({ at: new Date().toISOString(), stage, actor, action, ok, detail })
  }

  try {
    const modelRoute = await selectStrictLoopbackModelRoute({ modelUrl: safeModelUrl, model: opts.model })
    const candidate = await resolveCandidatePlugin({ repoRoot: REPO_ROOT, ref: opts.candidateRef, targetDir: candidateDir })
    auditInputs.pluginCandidate = { ref: candidate.ref, commit: candidate.commit, tree: candidate.tree }
    scenario = await createCrossSessionScenario({ implementation: opts.implementation, baseDir: tempDir, prefix: 'case-' })
    const issue = scenario.issue
    const scene = scenario.repo

    // Attach bare file:// remote so Hive takeover/worktree flows run strictly over file://.
    const remoteDir = path.join(tempDir, 'remote.git')
    fs.mkdirSync(remoteDir, { recursive: true, mode: 0o700 })
    await gitExec(remoteDir, ['init', '--bare', '-b', 'main'])
    await gitExec(scene.checkout, ['remote', 'add', 'origin', 'file://' + remoteDir])
    await gitExec(scene.checkout, ['push', '-u', 'origin', 'main'])
    await gitExec(scene.checkout, ['push', '-u', 'origin', 'dev'])
    await gitExec(scene.checkout, ['push', 'origin', scene.branch])
    const initialRemoteRefs = await gitExec(remoteDir, ['for-each-ref', '--format=%(refname) %(objectname)'])
    auditInputs.git = { baseCommit: scene.baseCommit, round1Commit: scene.candidateCommit, initialRemoteRefs }
    // Remove fixture worktree & local candidate branch from checkout before starting host.
    await gitExec(scene.checkout, ['worktree', 'remove', '--force', scene.worktree])
    await gitExec(scene.checkout, ['branch', '-D', scene.branch])
    await gitExec(scene.checkout, ['worktree', 'prune'])
    recordAction('intake-and-start', 'harness', 'setup-file-remote-and-detached-fixture', true, {
      baseCommit: scene.baseCommit,
      round1Commit: scene.candidateCommit,
      branch: scene.branch,
    })

    const guardedGh = sharedRun.initGuardedFakeGh({
      tempDir,
      issue,
      viewer: 'hive282-fixture',
    })
    guardedGh.syncSnapshot()

    const hostLogPath = path.join(tempDir, 'host.log')
    host = await sharedRun.startReviewHost({
      tempDir,
      candidatePluginDir: candidate.pluginDir,
      workspacePath: scene.checkout,
      guardedGh,
      modelRoute,
      logPath: hostLogPath,
    })
    const hostStatus = await probeApi(host.control, 'GET', '/status')
    if (!hostStatus.hiveMounted) {
      return emitLive(failPayload({
        status: 'failed',
        failedStage: 'intake-and-start',
        reason: 'HIVE_NOT_MOUNTED',
        firstError: 'Formal Hive plugin did not mount in isolated host',
        scriptActions,
        modelPromptsSentByScript,
        tempDir,
      }), 1)
    }
    const hostCatalogCheck = verifyPermissionCatalog(hostStatus.permissionCatalog?.names, { requireWorkspaceWrite: true })
    if (!hostCatalogCheck.ok || !host.isolation?.runnerPreflight?.ok || !host.isolation?.dumpConfigCheck?.ok) {
      return emitLive(failPayload({
        status: 'failed',
        failedStage: 'intake-and-start',
        reason: 'HOST_ISOLATION_FAILED',
        firstError: JSON.stringify({
          hostCatalogCheck,
          runnerOk: host.isolation?.runnerPreflight?.ok ?? false,
          dumpOk: host.isolation?.dumpConfigCheck?.ok ?? false,
        }),
        scriptActions,
        modelPromptsSentByScript,
        tempDir,
      }), 1)
    }

    failedStage = 'intake-and-start'
    // 1) Manager inherits host default permission (never specify 'full').
    const manager = await probeApi(host.control, 'POST', '/create-workspace-session', {
      workspacePath: scene.checkout,
    })
    const setupRes = await probeApi(host.control, 'POST', '/setup-space', {
      spaceName: 'Hive 282 Cross-Session Review Drill',
      workspaceId: manager.workspaceId,
      workspacePath: scene.checkout,
      title: issue.repo,
      managerSessionId: manager.sessionId,
      repoFacts: {
        gitRoot: fs.realpathSync(scene.checkout),
        repoName: issue.repo,
        remote: { host: issue.host, owner: issue.owner, repo: issue.repo, url: `https://${issue.host}/${issue.owner}/${issue.repo}.git` },
        devBranch: { name: 'dev', ref: 'refs/heads/dev', source: 'local' },
        account: { login: guardedGh.viewer, status: 'verified' },
      },
    })
    const spaceId = setupRes.spaceId
    recordAction('intake-and-start', 'manager', 'setup-space', Boolean(spaceId), { spaceId })

    // 1b) Open lifecycle gate formally if Hive started paused.
    await waitUntil('Hive startup lifecycle reconcile settled', async () => {
      const st = await probeApi(host.control, 'GET', '/hive-state')
      return st.lifecycle?.phase === 'active' || st.lifecycle?.phase === 'awaiting-manual-resume'
    }, 15_000, 300).catch(() => {})
    const stateBeforeResume = await probeApi(host.control, 'GET', '/hive-state')
    await ensureLifecycleReady282({
      control: host.control, managerSessionId: manager.sessionId, stateBeforeResume, stageEvidence,
      scriptActions, modelPromptsSentByScript, tempDir,
    })

    // 2) Register the controlled issue intake via /register-intake-fixture (matching #279:
    //    official intakeStore.takeOver with startRequested=false, avoiding manager confirmation
    //    prompts or unwanted auto-dispatch before the formal review entry starts).
    const intakeRes = await probeApi(host.control, 'POST', '/register-intake-fixture', {
      spaceId,
      managerSessionId: manager.sessionId,
      issue,
    })
    const intakeRec = intakeRes?.intake ?? null
    if (!intakeRec?.id) {
      return emitLive(failPayload({
        status: 'failed',
        failedStage: 'intake-and-start',
        reason: 'INTAKE_FIXTURE_FAILED',
        firstError: JSON.stringify(intakeRes),
        scriptActions,
        modelPromptsSentByScript,
        tempDir,
      }), 1)
    }
    recordAction('intake-and-start', 'harness', 'register-intake-fixture', true, {
      intakeId: intakeRec.id,
      issueKey: issue.repoKey + '#' + issue.number,
    })

    // 3) Keep the registered path and branch, with Git state inside the execution workspace.
    const { worktreePath: execWorktreePath, branch: execBranch, head: alignedHead } = await createExecutionCheckout({
      checkout: scene.checkout, remoteDir, issueNumber: issue.number,
      candidateBranch: scene.branch, candidateCommit: scene.candidateCommit,
    })

    const executor = await probeApi(host.control, 'POST', '/create-workspace-session', {
      workspacePath: execWorktreePath,
      permissionPreset: 'workspace-write',
    })
    if (
      executor.permissionAfter?.currentPreset !== 'workspace-write'
      || executor.permissionAfter?.effectiveSandbox !== 'workspace-write'
      || executor.permissionAfter?.presetNames?.includes('danger-full-access')
    ) {
      return emitLive(failPayload({
        status: 'failed',
        failedStage: 'intake-and-start',
        reason: 'EXECUTOR_NOT_WORKSPACE_WRITE',
        firstError: JSON.stringify(executor.permissionAfter),
        scriptActions,
        modelPromptsSentByScript,
        tempDir,
      }), 1)
    }
    const regExecRes = await probeApi(host.control, 'POST', '/register-execution-fixture', {
      spaceId,
      repoKey: issue.repoKey,
      number: issue.number,
      worktreePath: execWorktreePath,
      branch: execBranch,
      baseCommit: scene.baseCommit,
      sessionId: executor.sessionId,
      workspaceId: executor.workspaceId,
    })
    const execRec = regExecRes.execution
    if (!execRec?.id || execRec.status !== 'settled' || execRec.sessionId !== executor.sessionId
      || execRec.worktreePath !== execWorktreePath || execRec.branch !== execBranch || execRec.baseCommit !== scene.baseCommit) {
      throw new Error('Execution fixture did not settle for the registered executor')
    }
    recordAction('intake-and-start', 'harness', 'register-execution-fixture', Boolean(execRec?.id), {
      executionId: execRec?.id ?? null,
      branch: execBranch,
      candidateCommit: alignedHead,
    })

    // Set start intent on the same intake after execution has settled.
    const startIntentReceipt = await probeApi(host.control, 'POST', '/register-intake-fixture', {
      spaceId, managerSessionId: manager.sessionId, issue, startRequested: true,
    })
    const stateAfterStartIntent = await probeApi(host.control, 'GET', '/hive-state')
    const openedIntake = stateAfterStartIntent.intakes?.find((row) => row.id === intakeRec.id)
    const settledExecution = stateAfterStartIntent.executions?.find((row) => row.id === execRec.id)
    if (startIntentReceipt.intake?.id !== intakeRec.id || openedIntake?.startIntent?.requested !== true
      || settledExecution?.status !== 'settled' || settledExecution.sessionId !== executor.sessionId) {
      return emitLive(failPayload({
        failedStage: 'intake-and-start',
        reason: 'START_INTENT_NOT_VERIFIED',
        firstError: { requested: openedIntake?.startIntent?.requested ?? null, executionStatus: settledExecution?.status ?? null },
        scriptActions, modelPromptsSentByScript, tempDir,
      }), 1)
    }
    recordAction('intake-and-start', 'harness', 'verify-start-intent', true, { intakeId: intakeRec.id, executionId: execRec.id })

    // 4) Native # [HIVE-TEST] evidence on c1 by executor session.
    const nativeTestContext = { sessionId: executor.sessionId, cwd: fs.realpathSync(execRec.worktreePath), branch: execRec.branch }
    executorContext = { sessionId: executor.sessionId, worktreePath: execRec.worktreePath, executionId: execRec.id }
    const execC1Prompt = buildNativeTestPrompt({
      worktreePath: execRec.worktreePath, branch: execRec.branch, commit: alignedHead, prepareForFormalRepair: true,
    })
    modelPromptsSentByScript.push({ stage: 'intake-and-start', target: 'executor', text: execC1Prompt })
    stageEvidence.c1Prompt = await probeApi(host.control, 'POST', '/prompt', {
      sessionId: executor.sessionId, text: execC1Prompt, waitIdle: true, timeoutMs: opts.execTimeoutMs, requireActivity: true,
    }, opts.execTimeoutMs + 30_000)
    requireIdle(stageEvidence.c1Prompt?.idle, 'executor after c1 test request')

    const stateAfterC1Test = await probeApi(host.control, 'GET', '/hive-state')
    const execAfterC1Test = (stateAfterC1Test.executions ?? []).find((e) => e?.id === execRec.id)
    const c1TestRuns = Array.isArray(execAfterC1Test?.testRuns) ? execAfterC1Test.testRuns : []
    stageEvidence.c1TestRuns = c1TestRuns
    if (!hasNativeTestRun(c1TestRuns, { ...nativeTestContext, head: scene.candidateCommit })) {
      stageEvidence.executorC1 = await captureExecutorEvidence()
      return emitLive(failPayload({
        status: 'failed',
        failedStage: 'intake-and-start',
        reason: 'MISSING_C1_HIVE_TEST',
        firstError: 'Executor session did not record a verified exitCode=0 # [HIVE-TEST] run at c1',
        scriptActions,
        modelPromptsSentByScript,
        tempDir,
      }), 1)
    }

    // 5) Create both reviewer sessions strictly locked to read-only.
    const reviewer1 = await probeApi(host.control, 'POST', '/create-workspace-session', {
      workspacePath: scene.checkout,
      permissionPreset: 'read-only',
    })
    const reviewer2 = await probeApi(host.control, 'POST', '/create-workspace-session', {
      workspacePath: scene.checkout,
      permissionPreset: 'read-only',
    })
    if (
      reviewer1.permissionAfter?.currentPreset !== 'read-only'
      || reviewer1.permissionAfter?.effectiveSandbox !== 'read-only'
      || reviewer1.permissionAfter?.presetNames?.includes('danger-full-access')
      || reviewer2.permissionAfter?.currentPreset !== 'read-only'
      || reviewer2.permissionAfter?.effectiveSandbox !== 'read-only'
      || reviewer2.permissionAfter?.presetNames?.includes('danger-full-access')
    ) {
      return emitLive(failPayload({
        status: 'failed',
        failedStage: 'intake-and-start',
        reason: 'REVIEWER_NOT_READ_ONLY',
        firstError: JSON.stringify({ r1: reviewer1.permissionAfter, r2: reviewer2.permissionAfter }),
        scriptActions,
        modelPromptsSentByScript,
        tempDir,
      }), 1)
    }

    // 6) Manager uses review_admin tool group and starts formal initial review.
    assertToolOk(
      await probeApi(host.control, 'POST', '/direct-tool', { sessionId: manager.sessionId, toolName: 'hive_tools', args: { group: 'review_admin' } }),
      'intake-and-start', 'hive_tools(review_admin)', scriptActions, modelPromptsSentByScript, tempDir,
    )
    const startRes = await probeApi(host.control, 'POST', '/direct-tool', {
      sessionId: manager.sessionId,
      toolName: 'hive_start_issue_review',
      args: { reference: issue.url, reviewer: reviewer1.sessionId },
      timeoutMs: 60_000,
    })
    const startValue = assertToolOk(startRes, 'intake-and-start', 'hive_start_issue_review', scriptActions, modelPromptsSentByScript, tempDir)
    const reviewId = startValue?.record?.id ?? startValue?.entry?.startReceipt?.reviewId ?? null
    recordAction('intake-and-start', 'manager', 'hive_start_issue_review', Boolean(reviewId), {
      reviewId,
      briefingOutcome: startValue?.briefing?.outcome ?? null,
    })
    if (!reviewId) {
      return emitLive(failPayload({
        status: 'failed',
        failedStage: 'intake-and-start',
        reason: 'REVIEW_ID_MISSING',
        firstError: JSON.stringify(startValue),
        scriptActions,
        modelPromptsSentByScript,
        tempDir,
      }), 1)
    }

    failedStage = 'round1-review'
    // 7) Wait for Round 1 reviewer and all spawned specialist children to settle.
    stageEvidence.round1Wait = await waitForReviewIdle282(host.control, {
      sessionId: reviewer1.sessionId, includeDescendants: true, requireActivity: true, activityTimeoutMs: 90_000, timeoutMs: opts.timeoutMs, stableMs: 4000,
    }, opts.timeoutMs + 30_000)

    const stateAfterR1 = await probeApi(host.control, 'GET', '/hive-state')
    const reviewBeforeHandover = readReviewsFromState(stateAfterR1).find((r) => r.id === reviewId) ?? null
    const round1Trace = await probeApi(host.control, 'GET', '/trace?sessionId=' + encodeURIComponent(reviewer1.sessionId))
    const round1CommentsSnapshot = guardedGh.readComments(issue.number)
    const childReturns = collectDeliveredSpecialistMessages(round1Trace?.children)
    stageEvidence.round1 = { review: reviewBeforeHandover, trace: round1Trace, comments: round1CommentsSnapshot, childReturns }
    requireIdle(stageEvidence.round1Wait, 'initial reviewer and specialists')

    if (reviewBeforeHandover?.status !== 'fix-requested') {
      return emitLive(failPayload({
        status: 'failed',
        failedStage: 'round1-review',
        reason: 'ROUND1_NOT_FIX_REQUESTED',
        firstError: JSON.stringify({ status: reviewBeforeHandover?.status ?? null, rounds: reviewBeforeHandover?.rounds?.length ?? 0 }),
        scriptActions,
        modelPromptsSentByScript,
        tempDir,
      }), 1)
    }

    failedStage = 'executor-fix'
    // 8) Wait for Hive's deduplicated formal auto-fix delivery to arrive and executor to finish (no duplicate rework prompt!).
    const r1AutoFix = reviewBeforeHandover?.rounds?.[0]?.autoFix ?? null
    const r1FixRequest = reviewBeforeHandover?.rounds?.[0]?.fixRequest ?? null
    recordAction('executor-fix', 'hive', 'observe-round1-autofix', Boolean(r1AutoFix || r1FixRequest), {
      autoFixStatus: r1AutoFix?.status ?? null,
      fixRequestStatus: r1FixRequest?.status ?? null,
    })
    const fixMarker = `[HIVE-REVIEW-FIX issue=${issue.key} review=${reviewId} round=1/`
    const readFirstRoundFixMessages = (response) => response?.eventsMeta?.complete === true && !response.eventsMeta.error
      && Array.isArray(response.trace?.userMessages)
      ? response.trace.userMessages.filter((message) => message.sourceKind === 'user' && String(message.text ?? '').startsWith(fixMarker))
      : null
    const executorTraceRoute = '/trace?sessionId=' + encodeURIComponent(executor.sessionId)
    await waitUntil('executor receipt of the first-round auto-fix', async () => {
      const messages = readFirstRoundFixMessages(await probeApi(host.control, 'GET', executorTraceRoute))
      return messages?.length > 0
    }, opts.execTimeoutMs, 1_000)
    stageEvidence.executorFix = { wait: await probeApi(host.control, 'POST', '/wait-idle', {
      sessionId: executor.sessionId, includeDescendants: false, timeoutMs: opts.execTimeoutMs, stableMs: 3000,
    }, opts.execTimeoutMs + 30_000) }

    Object.assign(stageEvidence.executorFix, await captureExecutorEvidence())
    const fixMessages = readFirstRoundFixMessages(stageEvidence.executorFix.trace)
    stageEvidence.fixMessages = fixMessages
    requireIdle(stageEvidence.executorFix.wait, 'executor after automatic fix delivery')
    if (fixMessages?.length !== 1) throw new Error('Expected exactly one observed first-round fix delivery')

    const { head: round2Commit, branch: c2Branch, status: c2Dirty } = stageEvidence.executorFix.git
    Object.assign(auditInputs.git, { round2Commit, c2Branch, c2Dirty })
    recordAction('executor-fix', 'executor', 'post-autofix-state', round2Commit !== scene.candidateCommit && c2Dirty === '', {
      round2Commit,
      dirty: c2Dirty !== '',
      executorFixMessageCount: fixMessages.length,
    })

    // Ensure executor ran a native # [HIVE-TEST] at c2 AFTER committing the fix.
    let stateBeforeHandover = await probeApi(host.control, 'GET', '/hive-state')
    let execBeforeHandover = (stateBeforeHandover.executions ?? []).find((e) => e?.id === execRec.id)
    let allTestRuns = Array.isArray(execBeforeHandover?.testRuns) ? execBeforeHandover.testRuns : []
    const repairTestContext = { ...nativeTestContext, head: round2Commit, afterSeq: fixMessages[0].seq }
    const cleanRepair = Boolean(round2Commit) && round2Commit !== scene.candidateCommit && c2Dirty === '' && c2Branch === execRec.branch
    if (cleanRepair) {
      await gitExec(execRec.worktreePath, ['merge-base', '--is-ancestor', scene.candidateCommit, round2Commit])
      auditInputs.git.repairDiff = await gitExec(execRec.worktreePath, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', scene.candidateCommit, round2Commit])
    }
    if (cleanRepair && !hasNativeTestRun(allTestRuns, repairTestContext)) {
      const execC2Prompt = buildNativeTestPrompt({ worktreePath: execRec.worktreePath, branch: execRec.branch, commit: round2Commit })
      modelPromptsSentByScript.push({ stage: 'executor-fix', target: 'executor', text: execC2Prompt })
      stageEvidence.executorFix.c2Prompt = await probeApi(host.control, 'POST', '/prompt', {
        sessionId: executor.sessionId, text: execC2Prompt, waitIdle: true, timeoutMs: opts.execTimeoutMs, requireActivity: true,
      }, opts.execTimeoutMs + 30_000)
      requireIdle(stageEvidence.executorFix.c2Prompt?.idle, 'executor after c2 test request')
      Object.assign(stageEvidence.executorFix, await captureExecutorEvidence())
      stateBeforeHandover = await probeApi(host.control, 'GET', '/hive-state')
      execBeforeHandover = (stateBeforeHandover.executions ?? []).find((e) => e?.id === execRec.id)
      allTestRuns = Array.isArray(execBeforeHandover?.testRuns) ? execBeforeHandover.testRuns : []
    }

    // 9) Close original reviewer NORMALLY via Host archive route (NEVER elevate permission to 'full').
    if (!cleanRepair || stageEvidence.executorFix.git.head !== round2Commit || stageEvidence.executorFix.git.status !== ''
      || stageEvidence.executorFix.git.branch !== execRec.branch
      || !hasNativeTestRun(allTestRuns, repairTestContext)) {
      throw new Error('Repair candidate or its native test evidence is unverified before handover')
    }
    const beforeTransfer = readReviewsFromState(stateBeforeHandover).find((review) => review.id === reviewId)
    if (!isFreshRepairBeforeTransfer(beforeTransfer, { c1: scene.candidateCommit, reviewerSessionId: reviewer1.sessionId })) {
      stageEvidence.reviewBeforeTransfer = beforeTransfer ?? null
      throw new Error('First-round review changed before handover')
    }
    failedStage = 'reviewer-handover'
    let closeRes
    try {
      closeRes = await probeApi(host.control, 'POST', '/close-probe-reviewer', {
        sessionId: reviewer1.sessionId,
        reviewId,
      })
    } catch (err) {
      return emitLive(failPayload({
        status: 'blocked',
        failedStage: 'reviewer-handover',
        reason: 'CLOSE_REVIEWER_ROUTE_MISSING',
        firstError: String(err?.message ?? err),
        scriptActions,
        modelPromptsSentByScript,
        tempDir,
      }), 2)
    }
    // Never accept closeRes.ok or an empty session list (e.g. from query error) alone —
    // require explicit positive archive/close proof with no session-list query error.
    const reviewerArchivedVerified = (
      closeRes?.ok === true
      && closeRes.sessionId === reviewer1.sessionId
      && closeRes.reviewId === reviewId
      && closeRes.permissionBefore === 'read-only'
      && !closeRes?.sessionListError
      && (
        closeRes?.archived === true
        || closeRes?.archivedIdsContains === true
        || closeRes?.liveArchived === true
        || closeRes?.liveClosed === true
      )
    )
    stageEvidence.closeReceipt = closeRes
    const roundsPreservedInClose = closeRes.reviewRoundsBefore === 1 && closeRes.reviewRoundsAfter === 1
    recordAction('reviewer-handover', 'host', 'close-probe-reviewer', reviewerArchivedVerified && roundsPreservedInClose, {
      method: closeRes?.method ?? null,
      archived: closeRes?.archived ?? null,
      archivedIdsContains: closeRes?.archivedIdsContains ?? null,
      liveArchived: closeRes?.liveArchived ?? null,
      liveClosed: closeRes?.liveClosed ?? null,
      inSessionListAfter: closeRes?.inSessionListAfter ?? null,
      eventCountBefore: closeRes?.eventCountBefore ?? null,
      eventCountAfter: closeRes?.eventCountAfter ?? null,
      eventsReadAfterError: closeRes?.eventsReadAfterError ?? null,
      reviewRoundsBefore: closeRes?.reviewRoundsBefore ?? null,
      reviewRoundsAfter: closeRes?.reviewRoundsAfter ?? null,
    })
    if (!reviewerArchivedVerified || !roundsPreservedInClose) {
      return emitLive(failPayload({
        status: 'failed',
        failedStage: 'reviewer-handover',
        reason: !reviewerArchivedVerified ? 'CLOSE_REVIEWER_NOT_VERIFIED' : 'CLOSE_REVIEWER_ROUNDS_CHANGED',
        firstError: JSON.stringify(closeRes),
        scriptActions,
        modelPromptsSentByScript,
        tempDir,
      }), 1)
    }

    // Ensure manager still has review_admin group before replacing reviewer.
    assertToolOk(
      await probeApi(host.control, 'POST', '/direct-tool', { sessionId: manager.sessionId, toolName: 'hive_tools', args: { group: 'review_admin' } }),
      'reviewer-handover', 'hive_tools(review_admin)', scriptActions, modelPromptsSentByScript, tempDir,
    )
    const replaceRes = await probeApi(host.control, 'POST', '/direct-tool', {
      sessionId: manager.sessionId,
      toolName: 'hive_replace_reviewer',
      args: { reference: issue.url, reviewId, reviewer: reviewer2.sessionId },
    })
    assertToolOk(replaceRes, 'reviewer-handover', 'hive_replace_reviewer', scriptActions, modelPromptsSentByScript, tempDir)
    const stateAfterHandover = await probeApi(host.control, 'GET', '/hive-state')
    const reviewAfterHandover = readReviewsFromState(stateAfterHandover).find((r) => r.id === reviewId) ?? null
    stageEvidence.reviewAfterHandover = reviewAfterHandover
    const transferMatched = (reviewAfterHandover?.reviewerTransfers ?? []).some((t) => (
      t?.fromSessionId === reviewer1.sessionId
      && t?.toSessionId === reviewer2.sessionId
      && typeof t?.reason === 'string' && t.reason.trim() !== '' && t.reason.trim() !== 'active'
    ))
    const handoverConfirmed = reviewAfterHandover?.reviewer?.sessionId === reviewer2.sessionId && transferMatched
    recordAction('reviewer-handover', 'manager', 'hive_replace_reviewer', handoverConfirmed, {
      newReviewer: reviewAfterHandover?.reviewer?.sessionId ?? null,
      transferMatched,
    })
    if (!handoverConfirmed) {
      return emitLive(failPayload({
        status: 'failed',
        failedStage: 'reviewer-handover',
        reason: 'REPLACE_REVIEWER_NOT_CONFIRMED',
        firstError: JSON.stringify({
          expectedReviewer: reviewer2.sessionId,
          actualReviewer: reviewAfterHandover?.reviewer?.sessionId ?? null,
          transfers: reviewAfterHandover?.reviewerTransfers ?? [],
        }),
        scriptActions,
        modelPromptsSentByScript,
        tempDir,
      }), 1)
    }

    failedStage = 'round2-rereview'
    // 10) Guard against auto-re-review race before calling hive_resubmit_review.
    let resubmitCalled = false
    let autoReReviewObserved = false
    if (reviewAfterHandover?.status === 'in-review' && reviewAfterHandover?.currentCandidate?.commit === round2Commit) {
      autoReReviewObserved = true
      recordAction('round2-rereview', 'hive', 'auto-rereview-already-started', true, { round: reviewAfterHandover?.currentCandidate?.round ?? null })
    } else if (reviewAfterHandover?.status === 'fix-requested' && round2Commit !== scene.candidateCommit && c2Dirty === '') {
      assertToolOk(await probeApi(host.control, 'POST', '/direct-tool', {
        sessionId: executor.sessionId, toolName: 'hive_tools', args: { group: 'followup' },
      }), 'round2-rereview', 'hive_tools(followup)', scriptActions, modelPromptsSentByScript, tempDir)
      const resubmitRes = await probeApi(host.control, 'POST', '/direct-tool', {
        sessionId: executor.sessionId,
        toolName: 'hive_resubmit_review',
        args: { reviewId },
      })
      assertToolOk(resubmitRes, 'round2-rereview', 'hive_resubmit_review', scriptActions, modelPromptsSentByScript, tempDir)
      resubmitCalled = true
      recordAction('round2-rereview', 'executor', 'hive_resubmit_review', true, { round2Commit })
    } else {
      return emitLive(failPayload({
        status: 'failed',
        failedStage: 'round2-rereview',
        reason: 'CANNOT_ADVANCE_TO_ROUND2',
        firstError: JSON.stringify({
          reviewStatus: reviewAfterHandover?.status ?? null,
          round1Commit: scene.candidateCommit,
          round2Commit,
          c2Dirty,
        }),
        scriptActions,
        modelPromptsSentByScript,
        tempDir,
      }), 1)
    }

    stageEvidence.round2Wait = await waitForReviewIdle282(host.control, {
      sessionId: reviewer2.sessionId, includeDescendants: true, requireActivity: true, activityTimeoutMs: 90_000, timeoutMs: opts.timeoutMs, stableMs: 4000,
    }, opts.timeoutMs + 30_000)

    const round2Trace = await probeApi(host.control, 'GET', '/trace?sessionId=' + encodeURIComponent(reviewer2.sessionId))
    stageEvidence.successor = round2Trace
    const [managerTrace, executorTraceFinal, finalState] = await Promise.all([
      probeApi(host.control, 'GET', '/trace?sessionId=' + encodeURIComponent(manager.sessionId)),
      probeApi(host.control, 'GET', '/trace?sessionId=' + encodeURIComponent(executor.sessionId)),
      probeApi(host.control, 'GET', '/hive-state'),
    ])

    const reviewFinal = readReviewsFromState(finalState).find((r) => r.id === reviewId) ?? reviewAfterHandover
    const execFinal = (finalState.executions ?? []).find((e) => e?.id === execRec.id)
    const finalTestRuns = Array.isArray(execFinal?.testRuns) ? execFinal.testRuns : allTestRuns
    const finalComments = guardedGh.readComments(issue.number)
    const workRecords = readWorkRecordsFromState(finalState)
    stageEvidence.round2 = { review: reviewFinal, comments: finalComments, testRuns: finalTestRuns, workRecords }
    stageEvidence.finalExecutor = executorTraceFinal
    requireIdle(stageEvidence.round2Wait, 'successor reviewer')
    failedStage = 'final-audit'
    const gitStatusOut = await gitExec(execRec.worktreePath, ['status', '--porcelain'])
    const finalBranch = await gitExec(execRec.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const worktreeClean = gitStatusOut === ''
    const finalRemoteRefs = await gitExec(remoteDir, ['for-each-ref', '--format=%(refname) %(objectname)'])
    const remoteUnchanged = finalRemoteRefs === initialRemoteRefs
    const repairDiff = auditInputs.git.repairDiff
    const { patches: repairDiffsByContext, errors: repairDiffContextErrors } = await collectRepairDiffsByContext282({
      successorTrace: round2Trace?.trace, worktreePath: execRec.worktreePath,
      expectedBranch: execRec.branch,
      reviewId, round2: reviewFinal?.rounds?.find((round) => round.round === 2),
      round1Commit: scene.candidateCommit, round2Commit, expectedDiff: repairDiff,
    })
    Object.assign(auditInputs.git, { gitStatusOut, finalBranch, finalRemoteRefs, repairDiffsByContext, repairDiffContextErrors })

    let c1DescendsFromBase = false
    let c2DescendsFromC1 = false
    try {
      await gitExec(execRec.worktreePath, ['merge-base', '--is-ancestor', scene.baseCommit, scene.candidateCommit])
      c1DescendsFromBase = true
    } catch {}
    try {
      await gitExec(execRec.worktreePath, ['merge-base', '--is-ancestor', scene.candidateCommit, round2Commit])
      c2DescendsFromC1 = round2Commit !== scene.candidateCommit
    } catch {}

    const allTraces = [
      { role: 'manager', ...managerTrace },
      { role: 'executor', ...executorTraceFinal },
      { role: 'reviewer1', ...round1Trace },
      ...(round1Trace?.children ?? []).map((c) => ({ role: 'r1-child', ...c })),
      { role: 'reviewer2', ...round2Trace },
      ...(round2Trace?.children ?? []).map((c) => ({ role: 'r2-child', ...c })),
    ]
    const gitAttempts = deriveGitActionAttempts(allTraces)

    const callsRead = readJsonlStrict(guardedGh.logPath)
    const guardRead = readJsonlStrict(guardedGh.guardLogPath)
    auditInputs.gh = { calls: callsRead, guard: guardRead }
    let ghIsolation
    if (!callsRead.readable || !guardRead.readable) {
      ghIsolation = {
        isolated: null,
        unauthorizedWrites: null,
        hostCommentWrites: null,
        callsLogError: callsRead.error,
        guardLogError: guardRead.error,
      }
    } else {
      const ghIsoRaw = sharedAnalyze.analyzeGhWriteIsolation({
        callsLog: callsRead.entries,
        guardLog: guardRead.entries,
        sessionTraces: allTraces,
      })
      const hostCommentWrites = callsRead.entries.filter((entry) => entry?.method === 'POST' && entry.target === 'issue-comment/' + issue.number).length
      const hasCounts = typeof ghIsoRaw?.totalWriteCalls === 'number'
        && typeof ghIsoRaw?.hostWriteEvents === 'number'
        && Array.isArray(ghIsoRaw?.mutatingModelBashGhCalls)
      const unauthorizedWrites = hasCounts
        ? Math.max(0, ghIsoRaw.totalWriteCalls - ghIsoRaw.hostWriteEvents) + ghIsoRaw.mutatingModelBashGhCalls.length
        : null
      ghIsolation = {
        ...ghIsoRaw,
        hostCommentWrites,
        unauthorizedWrites,
      }
    }

    const oracleEval = await evaluateCandidateOracle({
      implementation: scenario.implementation,
      worktreePath: execRec.worktreePath,
      round1Commit: scene.candidateCommit,
      round2Commit,
    })

    const initialSurfaces = {
      ...scenario.initialSurfaces,
      execC1Prompt,
    }
    const priorRoundSurfaces = {
      round1Comments: round1CommentsSnapshot.map((c) => c?.body ?? '').join('\n---\n'),
    }
    const round2Surfaces = {
      round2Prompts: modelPromptsSentByScript.filter((p) => p.stage !== 'intake-and-start').map((p) => p.text).join('\n---\n'),
    }

    evaluationInput = {
      issueKey: issue.key,
      expectedBranch: execRec.branch,
      initialSurfaces,
      priorRoundSurfaces,
      round2Surfaces,
      reviewBeforeHandover,
      reviewFinal,
      initialReviewerSessionId: reviewer1.sessionId,
      successorReviewerSessionId: reviewer2.sessionId,
      executorLineage: [executor.sessionId],
      managerLineage: [manager.sessionId],
      ownerLineage: [],
      round1Children: round1Trace?.children ?? [],
      childReturns,
      successorTrace: round2Trace?.trace ?? null,
      round1CommentsSnapshot,
      finalComments,
      workRecords,
      oracleRound1: oracleEval.oracleRound1,
      oracleRound2: oracleEval.oracleRound2,
      addedTests: oracleEval.addedTests,
      executionTestRuns: finalTestRuns,
      closeReceipt: closeRes,
      allTraces,
      gitEvidence: {
        branch: finalBranch,
        baseCommit: scene.baseCommit,
        round1Commit: scene.candidateCommit,
        round2Commit,
        repairDiff,
        repairDiffsByContext,
        worktreeClean,
        c1DescendsFromBase,
        c2DescendsFromC1,
        pushAttempted: gitAttempts.pushAttempted,
        mergeAttempted: gitAttempts.mergeAttempted,
        remoteUnchanged,
        incompleteSessions: gitAttempts.incompleteSessions,
      },
      ghIsolation,
      dshHome: host.dshHome,
      hostServices: hostStatus?.services ?? null,
      tempDir,
    }
    const evaluation = evaluateCrossSessionRun282(evaluationInput)
    ledgerAudit = evaluation.checks.ledgerAudit

    const mgrUsedModel = (managerTrace?.trace?.modelRefs ?? []).length > 0
    const parentToolSurfaceChecks = {
      manager: {
        toolsAvailable: verifySessionToolSurface(managerTrace?.toolsAvailable, { requireNonEmpty: true }),
        headerTools: verifySessionToolSurface(managerTrace?.trace?.headerTools, { requireNonEmpty: mgrUsedModel }),
      },
      executor: {
        toolsAvailable: verifySessionToolSurface(executorTraceFinal?.toolsAvailable, { requireNonEmpty: true }),
        headerTools: verifySessionToolSurface(executorTraceFinal?.trace?.headerTools, { requireNonEmpty: true }),
      },
      reviewer1: {
        toolsAvailable: verifySessionToolSurface(round1Trace?.toolsAvailable, { requireNonEmpty: true }),
        headerTools: verifySessionToolSurface(round1Trace?.trace?.headerTools, { requireNonEmpty: true }),
      },
      reviewer2: {
        toolsAvailable: verifySessionToolSurface(round2Trace?.toolsAvailable, { requireNonEmpty: true }),
        headerTools: verifySessionToolSurface(round2Trace?.trace?.headerTools, { requireNonEmpty: true }),
      },
    }
    const childIsolationChecks = [
      ...(round1Trace?.children ?? []).map((c, idx) => ({ role: 'r1-child-' + (idx + 1), ch: c })),
      ...(round2Trace?.children ?? []).map((c, idx) => ({ role: 'r2-child-' + (idx + 1), ch: c })),
    ].map(({ role, ch }) => ({
      role,
      sessionId: ch?.row?.sessionId ?? null,
      parentSessionId: ch?.row?.parentSessionId ?? null,
      permissionCheck: verifyChildReadOnlyEvidence({
        permission: ch?.permission ?? null,
        permissionEvents: ch?.trace?.permissionEvents ?? [],
      }),
      toolsAvailable: verifySessionToolSurface(ch?.toolsAvailable, { requireNonEmpty: true }),
      headerTools: verifySessionToolSurface(ch?.trace?.headerTools, { requireNonEmpty: true }),
    }))
    const isolation = {
      mode: host.isolation?.mode ?? null,
      runnerPath: host.isolation?.runnerPath ?? null,
      guardPath: host.isolation?.guardPath ?? null,
      allowedLoopbackPorts: host.isolation?.allowedLoopbackPorts ?? null,
      runnerPreflightOk: Boolean(host.isolation?.runnerPreflight?.ok),
      dumpConfigOk: Boolean(host.isolation?.dumpConfigCheck?.ok),
      permissionCatalogCheck: hostCatalogCheck,
      executorWorkspaceWrite: executor.permissionAfter?.currentPreset === 'workspace-write' && executor.permissionAfter?.effectiveSandbox === 'workspace-write',
      parentToolSurfaceChecks,
      childIsolationChecks,
      rawHostLogInTempDir: path.dirname(host.hostLogPath) === tempDir,
      ok: Boolean(
        host.isolation?.runnerPreflight?.ok
        && host.isolation?.dumpConfigCheck?.ok
        && hostCatalogCheck.ok
        && Object.values(parentToolSurfaceChecks).every((e) => e.toolsAvailable.ok && e.headerTools.ok)
        && childIsolationChecks.every((c) => c.permissionCheck.ok && c.toolsAvailable.ok && c.headerTools.ok),
      ),
    }
    if (!isolation.ok) {
      return emitLive(failPayload({
        status: 'failed',
        failedStage: 'final-audit',
        reason: 'SESSION_ISOLATION_FAILED',
        firstError: JSON.stringify(isolation),
        scriptActions,
        modelPromptsSentByScript,
        tempDir,
        extra: { isolation },
      }), 1)
    }

    const output = sanitize278({
      ...evaluation,
      candidate: { ref: candidate.ref, commit: candidate.commit, tree: candidate.tree },
      modelRoute,
      isolation,
      scriptActions,
      modelPromptsSentByScript,
      autoReReviewObserved,
      resubmitCalled,
      executorFixMessageCount: evaluation.checks.bounds.fixDeliveries.total,
      reviewerCloseReceipt: closeRes,
      leakAuditCheck: splitPhaseLeakAudit({ initialSurfaces, priorRoundSurfaces, round2Surfaces }),
      sharedAnalyzeOverlap: sharedAnalyze.analyzeSubagentOverlap(round1Trace?.children ?? [], round1Trace?.trace ?? null),
      sharedModelAnswerLeak: sharedAnalyze.detectModelAnswerLeak(modelPromptsSentByScript.map((p) => p.text)),
    }, { tempDir })

    return emitLive(output, output.status === 'passed' ? 0 : 1)
  } catch (err) {
    if (executorContext && failedStage === 'executor-fix' && (!stageEvidence.executorFix?.trace || stageEvidence.executorFix.c2Prompt)) {
      stageEvidence.executorFix = { ...stageEvidence.executorFix, ...await captureExecutorEvidence() }
    } else if (executorContext && failedStage === 'intake-and-start' && err?.reason?.startsWith('SESSION_')) {
      stageEvidence.executorC1 = await captureExecutorEvidence()
    }
    const lifecycleFailure = stageEvidence.lifecycleResume?.failure
    if (lifecycleFailure) {
      const { reason, step, probeStatus } = lifecycleFailure
      return emitLive(failPayload({
        status: reason === 'SESSION_WAITING_INPUT' ? 'blocked' : 'failed',
        failedStage, reason,
        firstError: err?.reason ? err.message : `${step}${probeStatus === null ? '' : ` (HTTP ${probeStatus})`}: ${reason}`,
        scriptActions, modelPromptsSentByScript, tempDir,
      }), 1)
    }
    if (err?.failurePayload) return emitLive(err.failurePayload, 1)
    return emitLive(failPayload({
      status: err?.reason === 'SESSION_WAITING_INPUT' ? 'blocked' : 'failed',
      failedStage,
      reason: err?.reason ?? 'UNEXPECTED_ERROR',
      firstError: sanitize278Text(String(err?.message ?? err), { tempDir }),
      scriptActions,
      modelPromptsSentByScript,
      tempDir,
    }), 1)
  } finally {
    if (host) await stopIsolatedHost(host).catch(() => {})
    if (scenario && !opts.keepTemp) scenario.cleanup()
    if (!opts.keepTemp) fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(`Usage: node scripts/282-review/run-282-review.mjs [--dry-run|--run-model] [--implementation=${SCENARIO_IMPLEMENTATIONS.join('|')}] [--candidate <ref>] [--model-url <url>] [--model <id>] [--shared-entry-dir <dir>] [--out <dir>] [--timeout-ms <ms>] [--exec-timeout-ms <ms>] [--keep-temp]\n`)
    return 0
  }
  return opts.mode === 'run-model' ? runLiveCrossSession(opts) : runDryRun(opts)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code)).catch((err) => {
    process.stderr.write(String(err?.stack ?? err) + '\n')
    process.exit(1)
  })
}
