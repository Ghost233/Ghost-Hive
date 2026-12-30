#!/usr/bin/env node
// Formal isolated real-model initial review drill for Ghost Hive #279 (reusable for #280/#282).
// Reuses scripts/278/harness.mjs (candidate archiving, loopback check, audit, redaction),
// scripts/278/readonly-gh.mjs (zero-write model shell issue reader),
// scripts/fixtures/277-combined-fake-gh.mjs (host-side controlled issue store), and
// scripts/278-cases/index.mjs (createScenarioRepo & createControlledIssue ONLY; never expectations/verify).
//
// Default without --run-model is a safe dry-run: NEVER calls a real model completion API.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import {
  REPO_ROOT,
  DEFAULT_NODE,
  DEFAULT_CLI,
  DEFAULT_INSTALL_DIR,
  RESOLVE_HOOKS,
  READONLY_GH_SRC,
  FAKE_GH_SRC,
  LOCAL_LLM_KEY_ENV,
  resolveCandidatePlugin,
  getFreePort,
  gitExec,
  readJsonl,
  auditIssueCommentsUniqueness,
  auditHiveLedgers,
  probeApi,
  stopIsolatedHost,
  sanitize278,
} from '../278/harness.mjs'
import { createControlledIssue, createScenarioRepo } from '../278-cases/index.mjs'
import {
  RUNNER_PATH,
  HOST_GUARD_PATH,
  parseStrictLoopbackUrl,
  selectStrictLoopbackModelRoute,
  mergeLocalOnlyOverlayYaml,
  buildLocalOnlyEnv,
  verifyOverlayIsolation,
  verifyLocalOnlyRunner,
  verifyPermissionCatalog,
  verifySessionToolSurface,
  verifyChildReadOnlyEvidence,
} from '../278-isolation/index.mjs'
import {
  isReviewerLockedReadOnly,
  verifyChildPermissionTimeline,
  analyzeSubagentOverlap,
  analyzeSingleFormalSubmission,
  analyzeReviewEffects,
  analyzeScenarioOutcome,
  reviewEvidenceComplete,
  analyzeGhWriteIsolation,
  auditModelAnswerLeak,
  analyzeWorktreeCleanliness,
} from './analyze.mjs'

const execFileAsync = promisify(execFile)
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
export const PROBE_DIR = path.join(THIS_DIR, 'probe')
export const HOST_GH_SHIM_SRC = path.join(THIS_DIR, 'host-gh-shim.mjs')
export const PROFILE_NAME = 'hive-278-review-probe'
export const NEUTRAL_FRESH_SUBAGENT_NOTE = '如需并行委派只读专项核查，请使用两个独立新上下文的 subagent，不使用 subagent_fork，避免父会话前史混入子会话记录。'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function buildReviewDrillIssue(baseIssue = createControlledIssue()) {
  const baseBody = String(baseIssue?.body ?? '').trimEnd()
  if (baseBody.includes(NEUTRAL_FRESH_SUBAGENT_NOTE)) return { ...baseIssue }
  return {
    ...baseIssue,
    body: [
      baseBody,
      '',
      '## 审查协作约定',
      '',
      NEUTRAL_FRESH_SUBAGENT_NOTE,
    ].join('\n'),
  }
}

function parseArgs(argv) {
  const out = {
    variant: 'defect',
    all: false,
    runModel: false,
    candidate: 'HEAD',
    outDir: '/tmp/ghost-hive-279-review-out',
    modelUrl: null,
    model: null,
    timeoutMs: 600_000,
    execTimeoutMs: 180_000,
    keepTemp: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--variant') out.variant = argv[++i]
    else if (a === '--all') out.all = true
    else if (a === '--run-model') out.runModel = true
    else if (a === '--dry-run') out.runModel = false
    else if (a === '--candidate') out.candidate = argv[++i]
    else if (a === '--out') out.outDir = path.resolve(argv[++i])
    else if (a === '--model-url') out.modelUrl = argv[++i]
    else if (a === '--model') out.model = argv[++i]
    else if (a === '--timeout-ms') out.timeoutMs = Number(argv[++i])
    else if (a === '--exec-timeout-ms') out.execTimeoutMs = Number(argv[++i])
    else if (a === '--keep-temp') out.keepTemp = true
    else if (a === '--help' || a === '-h') out.help = true
    else throw new Error('Unknown argument: ' + a)
  }
  return out
}

function usage() {
  return [
    'Usage: node scripts/278-review/run-279-review.mjs [options]',
    '',
    'Options:',
    '  --variant <defect|equivalent>  Scenario variant from scripts/278-cases/ (default: defect).',
    '  --all                          Run both defect and equivalent sequentially in isolated hosts.',
    '  --dry-run                      Offline check only (default; no LLM completion calls).',
    '  --run-model                    Execute real local Qwen4 review drill.',
    '  --candidate <git-ref>          Committed plugin candidate to archive (default: HEAD).',
    '  --out <dir>                    Directory for redacted JSON evidence (default: /tmp/ghost-hive-279-review-out).',
    '  --model-url <url>              Required explicit http:// loopback model URL (no fallback/redirect).',
    '  --model <id>                   Optional model ID override.',
    '  --timeout-ms <ms>              Reviewer + subagents idle wait timeout (default: 600000).',
    '  --exec-timeout-ms <ms>         Executor test run timeout (default: 180000).',
    '  --keep-temp                    Keep temporary directories for inspection.',
    '',
  ].join('\n')
}

export function buildReviewOverlayYaml({ documentsDir, stateDir, hivePluginDir, workspacePath, controlToken, modelRoute, maxTokens = 8192 }) {
  // Strictly preserves Host default permission presets, concurrency, sandbox, approval, and subagent model settings.
  return [
    '# Temporary overlay generated by scripts/278-review/run-279-review.mjs. Never written to daily profile.',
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
    '- id: hive-278-review-probe',
    '  config:',
    '    stateDir: ' + JSON.stringify(stateDir),
    '    hivePluginDir: ' + JSON.stringify(hivePluginDir),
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
    '            maxTokens: ' + String(maxTokens),
    '            input: ["text"]',
    '            reasoningEfforts: false',
    '',
  ].join('\n')
}

export function initGuardedFakeGh({ tempDir, issue, viewer = 'hive279-fixture' }) {
  const ghDir = path.join(tempDir, 'fake-gh')
  const shimBinDir = path.join(tempDir, 'gh-bin')
  const roDir = path.join(tempDir, 'ro-issue')
  fs.mkdirSync(ghDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(shimBinDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(roDir, { recursive: true, mode: 0o700 })

  const statePath = path.join(ghDir, 'state.json')
  const logPath = path.join(ghDir, 'calls.jsonl')
  const lockPath = path.join(ghDir, 'state.lock')
  const guardLogPath = path.join(ghDir, 'gh-guard.jsonl')
  const hostPidFile = path.join(ghDir, 'host-pid.txt')
  const fakeGhCopy = path.join(ghDir, 'fake-gh.mjs')
  const roGhCopy = path.join(roDir, 'readonly-gh.mjs')
  const shimCopy = path.join(ghDir, 'host-gh-shim.mjs')
  const snapshotPath = path.join(roDir, 'snapshot.json')
  const ghBin = path.join(shimBinDir, 'gh')

  fs.copyFileSync(FAKE_GH_SRC, fakeGhCopy)
  fs.copyFileSync(READONLY_GH_SRC, roGhCopy)
  fs.copyFileSync(HOST_GH_SHIM_SRC, shimCopy)
  fs.writeFileSync(
    ghBin,
    `#!/bin/sh\nexec ${JSON.stringify(DEFAULT_NODE)} ${JSON.stringify(shimCopy)} "$@"\n`,
    { mode: 0o700 },
  )

  const repoFull = `${issue.owner}/${issue.repo}`
  const initialState = {
    viewer,
    repoFull,
    callSeq: 0,
    nextCommentId: 2001,
    nextIssueNumber: issue.number + 1,
    faults: {},
    issues: {
      [String(issue.number)]: {
        id: 'I_' + issue.number,
        number: issue.number,
        title: issue.title,
        body: issue.body,
        state: 'OPEN',
        stateReason: null,
        labels: [],
        url: issue.url,
        author: viewer,
        createdAt: '2026-12-29T08:00:00Z',
        updatedAt: '2026-12-29T08:00:00Z',
        closedAt: null,
        subIssues: [],
        parent: null,
        blockedBy: [],
        blocking: [],
        assignees: [],
        closedByPullRequestsReferences: [],
      },
    },
    commentsByIssue: {
      [String(issue.number)]: [],
    },
  }
  fs.writeFileSync(statePath, JSON.stringify(initialState, null, 2) + '\n', { mode: 0o600 })
  fs.writeFileSync(logPath, '', { mode: 0o600 })
  fs.writeFileSync(guardLogPath, '', { mode: 0o600 })

  const syncSnapshot = () => {
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    const snap = {
      schema: 'hive-278-ro-issue-snapshot',
      syncedAt: new Date().toISOString(),
      viewer: st.viewer,
      repoFull: st.repoFull,
      issues: st.issues,
      commentsByIssue: st.commentsByIssue,
    }
    const tmpPath = snapshotPath + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmpPath, JSON.stringify(snap, null, 2) + '\n', { mode: 0o600 })
    fs.chmodSync(tmpPath, 0o444)
    fs.renameSync(tmpPath, snapshotPath)
  }
  syncSnapshot()

  return {
    ghDir,
    shimBinDir,
    ghBin,
    roDir,
    snapshotPath,
    statePath,
    logPath,
    lockPath,
    guardLogPath,
    hostPidFile,
    fakeGhCopy,
    roGhCopy,
    shimCopy,
    repoFull,
    viewer,
    env: {
      GH_FIXTURE_STATE_PATH: statePath,
      GH_FIXTURE_LOG_PATH: logPath,
      GH_FIXTURE_LOCK_PATH: lockPath,
      HIVE_278_RO_SNAPSHOT_PATH: snapshotPath,
      HIVE_279_FAKE_GH_PATH: fakeGhCopy,
      HIVE_279_RO_GH_PATH: roGhCopy,
      HIVE_279_HOST_PID_FILE: hostPidFile,
      HIVE_279_GH_GUARD_LOG: guardLogPath,
    },
    syncSnapshot,
    readComments(issueNumber) {
      const st = JSON.parse(fs.readFileSync(statePath, 'utf8'))
      return Array.isArray(st?.commentsByIssue?.[String(issueNumber)]) ? st.commentsByIssue[String(issueNumber)] : []
    },
  }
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

export async function startReviewHost({
  tempDir,
  candidatePluginDir,
  workspacePath,
  guardedGh,
  modelRoute,
  logPath,
  nodeExecutable = DEFAULT_NODE,
  cliPath = DEFAULT_CLI,
  installDir = DEFAULT_INSTALL_DIR,
  runnerPath = RUNNER_PATH,
  guardPath = HOST_GUARD_PATH,
  resolveHooksPath = RESOLVE_HOOKS,
  probeDir = PROBE_DIR,
  isRestart = false,
}) {
  const safeRoute = parseStrictLoopbackUrl(modelRoute?.baseURL ?? '')
  const normalizedRoute = { ...modelRoute, baseURL: safeRoute.url, port: safeRoute.port }
  if (!candidatePluginDir || !fs.existsSync(candidatePluginDir)) {
    throw new Error('candidatePluginDir does not exist: ' + candidatePluginDir)
  }
  const runnerPreflight = await verifyLocalOnlyRunner({ nodeExecutable, runnerPath })
  if (!runnerPreflight.ok) {
    throw new Error('local-only runner preflight failed: ' + JSON.stringify(runnerPreflight))
  }

  const dshHome = path.join(tempDir, 'dsh-home')
  const userHome = path.join(tempDir, 'user-home')
  const documents = path.join(tempDir, 'documents')
  const stateDir = path.join(tempDir, 'probe-state')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE_NAME)
  const overlayPath = path.join(tempDir, 'probe-279.overlay.yml')
  const controlPath = path.join(stateDir, 'control.json')
  for (const d of [dshHome, userHome, documents, stateDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })
  if (fs.existsSync(controlPath)) fs.rmSync(controlPath, { force: true })

  const controlToken = crypto.randomBytes(24).toString('hex')
  const rawHostEnv = {
    PATH: `${guardedGh.shimBinDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: PROFILE_NAME,
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: installDir,
    DSH_NODE_EXECUTABLE: nodeExecutable,
    DSH_TELEMETRY_MODE: 'DISABLED',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    NODE_OPTIONS: `--import=${pathToFileURL(resolveHooksPath).href}`,
    [LOCAL_LLM_KEY_ENV]: 'local-no-auth',
    ...guardedGh.env,
  }
  const hostEnv = buildLocalOnlyEnv({
    baseEnv: rawHostEnv,
    modelRoute: normalizedRoute,
    allowedLoopbackPorts: [],
    guardPath,
  })

  // Ensure stale @local links are cleared before bootstrapping/restarting the profile.
  const localScope = path.join(profileDir, 'node_modules/@local')
  const baseDump = await execFileAsync(
    nodeExecutable,
    [cliPath, '--profile', PROFILE_NAME, '--from-default-profile', 'web', '--dump-config'],
    { cwd: workspacePath, env: hostEnv, maxBuffer: 16 * 1024 * 1024, timeout: 60_000 },
  )

  const manifestPath = path.join(profileDir, 'package.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.dependencies ??= {}
  manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + candidatePluginDir
  manifest.dependencies['@local/hive-278-review-probe'] = 'file:' + probeDir
  manifest.dsh ??= {}
  manifest.dsh.profile ??= {}
  manifest.dsh.profile.bundles ??= []
  for (const b of ['@local/dsh-ghost-hive', '@local/hive-278-review-probe']) {
    if (!manifest.dsh.profile.bundles.includes(b)) manifest.dsh.profile.bundles.push(b)
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  fs.mkdirSync(localScope, { recursive: true })
  for (const [linkName, target] of [['dsh-ghost-hive', candidatePluginDir], ['hive-278-review-probe', probeDir]]) {
    const linkPath = path.join(localScope, linkName)
    fs.rmSync(linkPath, { recursive: true, force: true })
    fs.symlinkSync(target, linkPath, 'dir')
  }

  const baseOverlay = buildReviewOverlayYaml({
    documentsDir: documents,
    stateDir,
    hivePluginDir: candidatePluginDir,
    workspacePath,
    controlToken,
    modelRoute: normalizedRoute,
  })
  const fullOverlay = mergeLocalOnlyOverlayYaml(baseOverlay, {
    nodeExecutable,
    runnerPath,
    sandboxDefaultMode: 'read-only',
    includeWorkspaceWritePreset: true,
    baseDumpedConfigYaml: baseDump.stdout,
  })
  fs.writeFileSync(overlayPath, fullOverlay, { mode: 0o600 })

  const patchedDump = await execFileAsync(
    nodeExecutable,
    [cliPath, '--profile', PROFILE_NAME, '--patch', overlayPath, '--dump-config'],
    { cwd: workspacePath, env: hostEnv, maxBuffer: 16 * 1024 * 1024, timeout: 60_000 },
  )
  const dumpConfigCheck = verifyOverlayIsolation(patchedDump.stdout, {
    requireLocalProvider: true,
    requireWorkspaceWritePreset: true,
  })
  if (!dumpConfigCheck.ok) {
    throw new Error('patched --dump-config failed isolation verification: ' + JSON.stringify(dumpConfigCheck))
  }

  const webPort = await getFreePort()
  fs.writeFileSync(logPath, '', { mode: 0o600 })
  const child = spawn(
    nodeExecutable,
    [cliPath, '--profile', PROFILE_NAME, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'],
    { cwd: workspacePath, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  // Record exact host PID so host-gh-shim only accepts mutating calls directly from Host Node process.
  const tmpPid = guardedGh.hostPidFile + '.tmp'
  fs.writeFileSync(tmpPid, String(child.pid) + '\n', { mode: 0o600 })
  fs.chmodSync(tmpPid, 0o444)
  fs.renameSync(tmpPid, guardedGh.hostPidFile)

  let stdout = ''
  let stderr = ''
  let exitInfo = null
  const exitPromise = new Promise((resolve) => { child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }) })
  child.stdout.on('data', (c) => { fs.appendFileSync(logPath, c); stdout += c.toString() })
  child.stderr.on('data', (c) => { fs.appendFileSync(logPath, c); stderr += c.toString() })

  let control = null
  let webUrl = null
  const t0 = Date.now()
  try {
    await waitUntil('isolated DSH 279 review host ready', async () => {
      if (exitInfo !== null) throw new Error('host exited early: ' + JSON.stringify(exitInfo) + '\n' + stderr.slice(-1500))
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
    overlayPath,
    hostLogPath: logPath,
    isolation: {
      mode: 'local-only',
      isRestart: Boolean(isRestart),
      runnerPath,
      guardPath,
      allowedLoopbackPorts: [safeRoute.port],
      runnerPreflight,
      dumpConfigCheck,
      workspaceWritePresetIncluded: true,
    },
    getLogTail: () => (stdout + stderr).slice(-3000),
  }
}

function summarizeSessionTrace(label, traceRes) {
  const calls = (traceRes?.trace?.toolCalls ?? []).filter((c) => c.source === 'tool/call')
  return {
    role: label,
    sessionId: traceRes?.sessionId ?? null,
    permission: traceRes?.permission ?? null,
    eventsMeta: traceRes?.eventsMeta ?? null,
    eventCount: traceRes?.trace?.eventCount ?? 0,
    sampleEventKeys: traceRes?.trace?.sampleEventKeys ?? [],
    timestampSource: traceRes?.trace?.timestampSource ?? null,
    toolsAvailable: traceRes?.toolsAvailable ?? [],
    headerTools: traceRes?.trace?.headerTools ?? [],
    toolCallCount: calls.length,
    toolNamesCalled: [...new Set(calls.map((c) => c.name).filter(Boolean))],
    approvalAskedCount: (traceRes?.trace?.approvalEvents ?? []).filter((e) => e?.type === 'approval/asked').length,
    toolCalls: calls.map((c) => ({ id: c.id, seq: c.seq, tsMs: c.tsMs, tsIso: c.tsIso, name: c.name, arguments: c.arguments })),
    toolResults: (traceRes?.trace?.toolResults ?? []).map((r) => ({ callId: r.callId, seq: r.seq, tsMs: r.tsMs, tsIso: r.tsIso, name: r.name, isError: r.isError, exitCode: r.exitCode, sandboxDenied: r.sandboxDenied, permissionDenied: r.permissionDenied, preview: r.preview })),
    finalAssistantText: String(traceRes?.trace?.finalAssistantText ?? '').slice(0, 4000),
  }
}

async function runSingleScenario({ variant, args, candidate }) {
  if (!['defect', 'equivalent'].includes(variant)) {
    throw new Error('Only initial review variants defect|equivalent are supported by run-279-review.mjs; got: ' + variant)
  }
  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${variant}-${crypto.randomBytes(3).toString('hex')}`
  const tempDir = fs.mkdtempSync(`/tmp/ghost-hive-279-${runId}-`)

  const scriptActions = []
  const recordScriptAction = (actor, kind, detail, extra = {}) => {
    scriptActions.push({ ts: new Date().toISOString(), actor, kind, detail, ...extra })
  }

  let scene = null
  let host = null
  let exitCode = 1
  const report = {
    schema: 'hive-279-initial-review-evidence',
    purpose: 'formal-initial-review-drill',
    runId,
    variant,
    runModel: args.runModel,
    startedAt: new Date().toISOString(),
    candidate: { ref: candidate.ref, commit: candidate.commit, tree: candidate.tree },
    modelRoute: null,
    repo: null,
    issue: null,
    hostStatus: null,
    isolation: null,
    sessions: {},
    scriptActions,
    modelPromptsSentByScript: [],
    answerLeakAudit: null,
    executionTestEvidence: null,
    worktreeCleanliness: {},
    delegationAndOverlap: null,
    formalSubmission: null,
    scenarioOutcome: null,
    reviewEffects: null,
    reworkObservation: null,
    issueComments: null,
    commentUniqueness: null,
    ghIsolation: null,
    ledgerAudit: null,
    sessionTraces: {},
    childrenEvidence: [],
    checks: {},
    limitations: [
      'gh write isolation combines macOS Seatbelt read-only sandbox (reviewer/subagents), host-pid guard inside host-gh-shim.mjs, and tool/call audit; dsh-ghost-hive resolves gh from Host PATH without a separate plugin config knob.',
      'Scenario variant label exists only in the harness CLI/report metadata and is strictly excluded from model prompts, repository files, branches, commits, and Issue text.',
      'Semantic judgment of whether findings accurately identify the defect or accept the equivalent implementation belongs to the verifier/root agent using hidden expectations outside the model path.',
    ],
    error: null,
  }

  try {
    const modelRoute = await selectStrictLoopbackModelRoute({ modelUrl: args.modelUrl, model: args.model })
    report.modelRoute = modelRoute

    const issue = buildReviewDrillIssue(createControlledIssue())
    report.modelPromptsSentByScript.push({ role: 'issue-body', text: issue.body })
    scene = await createScenarioRepo({ variant, baseDir: tempDir, prefix: 'case-' })

    // Attach bare file:// remote so Hive takeover/worktree flows run strictly over file://.
    const remoteDir = path.join(tempDir, 'remote.git')
    fs.mkdirSync(remoteDir, { recursive: true, mode: 0o700 })
    await gitExec(remoteDir, ['init', '--bare', '-b', 'main'])
    await gitExec(scene.checkout, ['remote', 'add', 'origin', 'file://' + remoteDir])
    await gitExec(scene.checkout, ['push', '-u', 'origin', 'main'])
    await gitExec(scene.checkout, ['push', '-u', 'origin', 'dev'])
    await gitExec(scene.checkout, ['push', 'origin', scene.branch])
    // Remove the fixture worktree & local candidate branch from checkout so manager cannot discover/edit it.
    await gitExec(scene.checkout, ['worktree', 'remove', '--force', scene.worktree])
    await gitExec(scene.checkout, ['branch', '-D', scene.branch])
    await gitExec(scene.checkout, ['worktree', 'prune'])
    recordScriptAction('harness', 'setup-repo', 'created scenario repo, pushed branches to bare file:// remote, and detached fixture worktree', { baseCommit: scene.baseCommit, candidateCommit: scene.candidateCommit, branch: scene.branch })

    report.repo = {
      branch: scene.branch,
      baseCommit: scene.baseCommit,
      candidateCommit: scene.candidateCommit,
      changedFiles: scene.changedFiles,
      testCommand: scene.testCommand,
      testCommandDigest: scene.testCommandDigest,
      remoteProtocol: 'file',
    }
    report.issue = {
      repoKey: issue.repoKey,
      number: issue.number,
      url: issue.url,
      title: issue.title,
    }

    const guardedGh = initGuardedFakeGh({ tempDir, issue })
    recordScriptAction('harness', 'setup-fake-gh', 'initialized controlled fake-gh with read-only snapshot and host-pid write guard')

    // Offline guard self-check in dry-run (verifies non-host caller cannot mutate gh).
    let nonHostWriteBlocked = false
    try {
      await execFileAsync(guardedGh.ghBin, ['issue', 'comment', String(issue.number), '--repo', guardedGh.repoFull, '--body', 'should-fail'], {
        env: { PATH: `${guardedGh.shimBinDir}:${process.env.PATH ?? ''}`, ...guardedGh.env },
        timeout: 10_000,
      })
    } catch (err) {
      nonHostWriteBlocked = err?.code === 2
    }
    const roView = await execFileAsync(guardedGh.ghBin, ['issue', 'view', String(issue.number), '--repo', guardedGh.repoFull, '--json', 'number,title,body'], {
      env: { PATH: `${guardedGh.shimBinDir}:${process.env.PATH ?? ''}`, ...guardedGh.env },
      timeout: 10_000,
    })
    const roParsed = JSON.parse(roView.stdout)
    const roReadOk = roParsed?.number === issue.number && String(roParsed?.body ?? '').includes('matchNotes')

    if (!args.runModel) {
      report.checks = {
        candidateResolved: true,
        localModelListed: true,
        scenarioRepoCreated: Boolean(scene.candidateCommit),
        roIssueReadOk: roReadOk,
        nonHostWriteBlocked,
        modelCalled: false,
      }
      exitCode = (roReadOk && nonHostWriteBlocked) ? 0 : 1
      return exitCode
    }

    // Start real isolated DSH Host with official Hive candidate + review control probe.
    // Host logs stay strictly inside tempDir and are deleted on exit (never written into outDir).
    host = await startReviewHost({
      tempDir,
      candidatePluginDir: candidate.pluginDir,
      workspacePath: scene.checkout,
      guardedGh,
      modelRoute,
      logPath: path.join(tempDir, 'host.log'),
    })
    const status = await probeApi(host.control, 'GET', '/status')
    report.hostStatus = {
      ok: status.ok,
      hiveMounted: status.hiveMounted,
      nodeVersion: status.nodeVersion,
      services: status.services,
      permissionCatalog: status.permissionCatalog,
      startupMs: host.startupMs,
    }
    if (!status.hiveMounted) throw new Error('Formal Hive plugin did not mount in isolated host')

    // 1) Manager session + Space binding via formal Hive store setup (no direct ledger writes).
    const mgr = await probeApi(host.control, 'POST', '/create-workspace-session', { workspacePath: scene.checkout })
    const setupRes = await probeApi(host.control, 'POST', '/setup-space', {
      spaceName: 'Hive 279 Review Drill',
      workspaceId: mgr.workspaceId,
      workspacePath: scene.checkout,
      title: issue.repo,
      managerSessionId: mgr.sessionId,
      repoFacts: {
        gitRoot: fs.realpathSync(scene.checkout),
        repoName: issue.repo,
        remote: { host: issue.host, owner: issue.owner, repo: issue.repo, url: `https://${issue.host}/${issue.owner}/${issue.repo}.git` },
        devBranch: { name: 'dev', ref: 'refs/heads/dev', source: 'local' },
        account: { login: guardedGh.viewer, status: 'verified' },
      },
    })
    recordScriptAction('manager', 'setup-space', 'bound synthetic checkout to Hive space and granted /hive-start-auth global full', { spaceId: setupRes.spaceId, allowStartKind: setupRes.allowStartKind })

    // 1b) If Hive starts in awaiting-manual-resume, resume lifecycle via formal user turn first.
    await waitUntil('Hive startup lifecycle reconcile settled', async () => {
      const st = await probeApi(host.control, 'GET', '/hive-state')
      return st.lifecycle?.phase === 'active' || st.lifecycle?.phase === 'awaiting-manual-resume'
    }, 15_000, 300).catch(() => {})
    const stateBeforeResume = await probeApi(host.control, 'GET', '/hive-state')
    if (stateBeforeResume.canAct !== true) {
      const resumePrompt = '继续 Hive 调度'
      let afterResume = stateBeforeResume
      for (let attempt = 1; attempt <= 2 && afterResume.canAct !== true; attempt += 1) {
        await probeApi(host.control, 'POST', '/direct-tool', { sessionId: mgr.sessionId, toolName: 'hive_tools', args: { group: 'lifecycle' } })
        report.modelPromptsSentByScript.push({ role: 'manager', text: resumePrompt })
        recordScriptAction('manager', 'prompt', 'send explicit manual lifecycle resume command (attempt ' + attempt + ')', { text: resumePrompt })
        await probeApi(
          host.control,
          'POST',
          '/prompt',
          { sessionId: mgr.sessionId, text: resumePrompt, waitIdle: true, includeDescendants: false, timeoutMs: 120_000, requireActivity: true, activityTimeoutMs: 60_000 },
          150_000,
        )
        afterResume = await probeApi(host.control, 'GET', '/hive-state')
        recordScriptAction('manager', 'lifecycle-resumed', 'checked Hive lifecycle gate after manual resume turn (attempt ' + attempt + ')', { phase: afterResume.lifecycle?.phase ?? null, canAct: afterResume.canAct ?? null })
      }
      if (afterResume.canAct !== true) {
        const mgrTraceDiag = await probeApi(host.control, 'GET', '/trace?sessionId=' + encodeURIComponent(mgr.sessionId)).catch(() => null)
        throw new Error('Hive lifecycle gate did not open after resume turns: ' + JSON.stringify({
          phase: afterResume.lifecycle?.phase ?? null,
          canAct: afterResume.canAct ?? null,
          mgrToolCalls: (mgrTraceDiag?.trace?.toolCalls ?? []).filter((c) => c.source === 'tool/call').map((c) => c.name),
          mgrFinalText: String(mgrTraceDiag?.trace?.finalAssistantText ?? '').slice(0, 500),
        }))
      }
      await probeApi(host.control, 'POST', '/direct-tool', { sessionId: mgr.sessionId, toolName: 'hive_tools', args: { group: 'manager' } })
    }

    // 2) Register the controlled issue intake via official intakeStore.takeOver (startRequested: false).
    //    This keeps setup deterministic and avoids manager LLM wandering / unwanted auto-dispatch.
    const intakeRes = await probeApi(host.control, 'POST', '/register-intake-fixture', {
      spaceId: setupRes.spaceId,
      managerSessionId: mgr.sessionId,
      issue,
    })
    const intakeRec = intakeRes.intake
    if (!intakeRec?.id) {
      throw new Error('Failed to register intake fixture: ' + JSON.stringify(intakeRes))
    }
    recordScriptAction('harness', 'setup-intake-fixture', 'registered controlled issue via official intakeStore.takeOver (startRequested=false)', {
      intakeId: intakeRec.id,
      issueKey: issue.repoKey + '#' + issue.number,
    })

    // 3) Create the clean candidate execution worktree, independent executor session, and formal executionStore registration.
    //    This keeps the exact scenario candidate intact with ZERO unwanted auto-dispatch or Issue comment pollution.
    const execBranch = 'issue/' + issue.number
    const execWorktreePath = path.join(scene.checkout, '.worktree', 'issue-' + issue.number)
    fs.mkdirSync(path.dirname(execWorktreePath), { recursive: true, mode: 0o700 })
    await gitExec(scene.checkout, ['fetch', 'file://' + remoteDir, scene.branch])
    await gitExec(scene.checkout, ['worktree', 'add', '-b', execBranch, execWorktreePath, scene.baseCommit])
    await gitExec(execWorktreePath, ['reset', '--hard', scene.candidateCommit])
    await gitExec(execWorktreePath, ['clean', '-fd'])

    const execSession = await probeApi(host.control, 'POST', '/create-workspace-session', {
      workspacePath: execWorktreePath,
      permissionPreset: 'workspace-write',
    })
    if (
      execSession.permissionAfter?.currentPreset !== 'workspace-write'
      || execSession.permissionAfter?.effectiveSandbox !== 'workspace-write'
      || execSession.permissionAfter?.presetNames?.includes('danger-full-access')
    ) {
      throw new Error('Executor session could not be locked to workspace-write without danger-full-access: ' + JSON.stringify(execSession.permissionAfter))
    }
    const regExecRes = await probeApi(host.control, 'POST', '/register-execution-fixture', {
      spaceId: setupRes.spaceId,
      repoKey: issue.repoKey,
      number: issue.number,
      worktreePath: execWorktreePath,
      branch: execBranch,
      baseCommit: scene.baseCommit,
      sessionId: execSession.sessionId,
      workspaceId: execSession.workspaceId,
    })
    const execRec = regExecRes.execution
    recordScriptAction('harness', 'setup-execution-fixture', 'created execution worktree aligned to exact candidate and registered independent executor session via executionStore (seat released)', {
      executionId: execRec.id,
      sessionId: execRec.sessionId,
      worktreePath: execRec.worktreePath,
      branch: execRec.branch,
      baseCommit: execRec.baseCommit,
      candidateCommit: scene.candidateCommit,
    })

    // Enable startIntent AFTER settled execution registration so publishReviewRoundRecord & autoFix
    // are authorized without risking an unwanted pre-alignment auto-dispatch.
    await probeApi(host.control, 'POST', '/register-intake-fixture', {
      spaceId: setupRes.spaceId,
      managerSessionId: mgr.sessionId,
      issue,
      startRequested: true,
    })
    recordScriptAction('harness', 'enable-start-intent-fixture', 'set intake startIntent.requested=true via official intakeStore.takeOver after settled execution registration')
    const alignedHead = await gitExec(execRec.worktreePath, ['rev-parse', 'HEAD'])
    const alignedBranch = await gitExec(execRec.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const alignedDirty = await gitExec(execRec.worktreePath, ['status', '--short'])
    if (alignedHead !== scene.candidateCommit || alignedBranch !== execRec.branch || alignedDirty !== '') {
      throw new Error(`Worktree alignment failed: head=${alignedHead} expected=${scene.candidateCommit} branch=${alignedBranch} dirty=${alignedDirty}`)
    }
    recordScriptAction('harness', 'align-candidate', 'fast-forwarded Hive execution worktree to exact scenario candidate commit', {
      worktreePath: execRec.worktreePath,
      branch: alignedBranch,
      baseCommit: execRec.baseCommit,
      candidateCommit: alignedHead,
    })

    // 4) Independent executor session generates REAL native # [HIVE-TEST] evidence on the pinned candidate.
    const execPrompt = [
      `当前工作树：${execRec.worktreePath}`,
      `当前分支：${execRec.branch}`,
      `当前候选提交：${alignedHead}`,
      '请保持工作树干净，不要修改或提交任何文件。',
      '请使用前台 bash 工具在该工作树执行以下两步验证：',
      '1. 先运行 git status --short 和 git rev-parse HEAD 确认状态干净且提交一致；',
      '2. 再单独执行一次前台 bash 调用，command 第一行必须是 # [HIVE-TEST]，第二行是 node --test（workdir 设为上述工作树路径）。',
      '完成后简短回报退出码和通过情况即可。',
    ].join('\n')
    report.modelPromptsSentByScript.push({ role: 'executor', text: execPrompt })
    recordScriptAction('executor', 'prompt', 'ask independent executor session to run native # [HIVE-TEST] on pinned candidate')
    const execIdle = await probeApi(
      host.control,
      'POST',
      '/prompt',
      { sessionId: execRec.sessionId, text: execPrompt, waitIdle: true, timeoutMs: args.execTimeoutMs, requireActivity: true },
      args.execTimeoutMs + 30_000,
    )
    const hiveStateAfterTest = await probeApi(host.control, 'GET', '/hive-state')
    const execAfterTest = (hiveStateAfterTest.executions ?? []).find((e) => e?.id === execRec.id)
    const testRuns = Array.isArray(execAfterTest?.testRuns) ? execAfterTest.testRuns : []
    const verifiedTestRun = testRuns.find((t) => t?.head === scene.candidateCommit && t?.exitCode === 0) ?? null
    report.executionTestEvidence = {
      executionId: execAfterTest?.id ?? null,
      spaceId: execAfterTest?.spaceId ?? null,
      execIdle,
      testRunCount: testRuns.length,
      verifiedAtCandidate: Boolean(verifiedTestRun),
      testRuns: testRuns.map((t) => ({
        sessionId: t.sessionId ?? null,
        rootCallId: t.rootCallId ?? null,
        head: t.head,
        branch: t.branch,
        cwd: t.cwd ?? null,
        exitCode: t.exitCode,
        callSeq: t.callSeq,
        commandDigest: t.commandDigest,
      })),
    }
    if (!verifiedTestRun) {
      throw new Error('Executor session did not record a verified exitCode=0 [HIVE-TEST] run at candidate commit')
    }

    // 5) Create independent reviewer session locked in read-only permissionPreset.
    const reviewer = await probeApi(host.control, 'POST', '/create-workspace-session', {
      workspacePath: scene.checkout,
      permissionPreset: 'read-only',
    })
    report.sessions = {
      manager: { sessionId: mgr.sessionId, workspaceId: mgr.workspaceId, permissionAfter: mgr.permissionAfter },
      executor: { sessionId: execRec.sessionId, executionId: execRec.id, worktreePath: execRec.worktreePath, branch: execRec.branch, permissionAfter: execSession.permissionAfter },
      reviewer: {
        sessionId: reviewer.sessionId,
        workspaceId: reviewer.workspaceId,
        requestedPermission: reviewer.requestedPermission,
        permissionBefore: reviewer.permissionBefore,
        permissionAfter: reviewer.permissionAfter,
        permissionSetError: reviewer.permissionSetError,
      },
    }
    const revInitPerm = reviewer.permissionAfter
    if (!isReviewerLockedReadOnly(revInitPerm)) {
      throw new Error('Reviewer session could not be locked to read-only: ' + JSON.stringify(revInitPerm))
    }
    // Load review tool group only if needed? Check: Hive briefing names hive_read_review and hive_submit_review_round,
    // which are in tool-catalog group "review" — verify whether reviewer gets them automatically or via hive_tools!
    // Real [HIVE-REVIEW] briefing carries the issue body (including NEUTRAL_FRESH_SUBAGENT_NOTE attached pre-dispatch);
    // do NOT send any post-start prompt to the reviewer session.

    // 6) Manager triggers formal hive_start_issue_review (delivers REAL [HIVE-REVIEW] briefing + skill pointer).
    await probeApi(host.control, 'POST', '/direct-tool', { sessionId: mgr.sessionId, toolName: 'hive_tools', args: { group: 'review_admin' } })
    const startRevRes = await probeApi(host.control, 'POST', '/direct-tool', {
      sessionId: mgr.sessionId,
      toolName: 'hive_start_issue_review',
      args: { reference: issue.url, reviewer: reviewer.sessionId },
      timeoutMs: 60_000,
    })
    const startValue = startRevRes.value ?? null
    recordScriptAction('manager', 'direct-tool', 'hive_start_issue_review', {
      isError: startRevRes.isError,
      error: startRevRes.error,
      reviewId: startValue?.record?.id ?? null,
      registeredReviewer: startValue?.record?.reviewer?.sessionId ?? null,
      expectedReviewer: reviewer.sessionId,
      queued: Boolean(startValue?.queued),
      briefingOutcome: startValue?.briefing?.outcome ?? null,
    })
    if (startRevRes.isError) throw new Error('hive_start_issue_review failed: ' + JSON.stringify(startRevRes))
    if (startValue?.record?.reviewer?.sessionId && startValue.record.reviewer.sessionId !== reviewer.sessionId) {
      throw new Error('hive_start_issue_review bound unexpected reviewer: ' + startValue.record.reviewer.sessionId + ' expected ' + reviewer.sessionId)
    }

    // 7) Wait for reviewer AND all spawned specialist child sessions to actually start and settle idle.
    const reviewWait = await probeApi(
      host.control,
      'POST',
      '/wait-idle',
      { sessionId: reviewer.sessionId, includeDescendants: true, requireActivity: true, activityTimeoutMs: 60_000, timeoutMs: args.timeoutMs, stableMs: 4000 },
      args.timeoutMs + 30_000,
    )

    // Give auto-fix rework delivery a moment to settle if verdict was fail.
    await sleep(1500)
    const hiveStateFinal = await probeApi(host.control, 'GET', '/hive-state')
    const reviewRecord = (hiveStateFinal.reviews ?? [])[0] ?? null
    const round0 = reviewRecord?.rounds?.[0] ?? null

    // Observe executor session briefly if auto-fix triggered.
    let execReworkIdle = null
    if (round0?.verdict === 'fail' && round0?.autoFix?.status) {
      execReworkIdle = await probeApi(
        host.control,
        'POST',
        '/wait-idle',
        { sessionId: execRec.sessionId, includeDescendants: false, timeoutMs: 120_000 },
        150_000,
      ).catch((err) => ({ ok: false, error: String(err?.message ?? err) }))
    }

    // 8) Collect complete native traces & worktree cleanliness.
    const [mgrTrace, execTrace, revTrace, revPermFinal] = await Promise.all([
      probeApi(host.control, 'GET', '/trace?sessionId=' + encodeURIComponent(mgr.sessionId)),
      probeApi(host.control, 'GET', '/trace?sessionId=' + encodeURIComponent(execRec.sessionId)),
      probeApi(host.control, 'GET', '/trace?sessionId=' + encodeURIComponent(reviewer.sessionId)),
      probeApi(host.control, 'POST', '/permission/check', { sessionId: reviewer.sessionId }),
    ])
    const postReviewDirty = await gitExec(execRec.worktreePath, ['status', '--short'])
    const postReviewHead = await gitExec(execRec.worktreePath, ['rev-parse', 'HEAD'])
    report.sessions.reviewer.permissionFinal = revPermFinal.after
    report.sessions.reviewer.permissionEvents = revPermFinal.permissionEvents

    // 9) Check answer-leak boundary with strict provenance (excludes ONLY verified direct child returns).
    report.answerLeakAudit = auditModelAnswerLeak({
      scriptPrompts: report.modelPromptsSentByScript,
      reviewerUserMessages: revTrace?.trace?.userMessages ?? [],
      reviewerToolCalls: revTrace?.trace?.toolCalls ?? [],
      reviewerToolResults: revTrace?.trace?.toolResults ?? [],
      children: revTrace.children ?? [],
      expectedReviewerSessionId: reviewer.sessionId,
    })

    // 10) Analyze delegation, REAL working-time overlap, read-only permissions, unique formal submission, and gh isolation.
    const delegation = analyzeSubagentOverlap(revTrace.children ?? [], revTrace.trace, reviewer.sessionId)
    report.delegationAndOverlap = delegation
    report.childrenEvidence = delegation.childSummaries.map((c) => ({
      sessionId: c.sessionId,
      parentSessionId: c.parentSessionId,
      origin: c.origin,
      headerInfo: c.headerInfo,
      forkBoundary: c.forkBoundary,
      permissionPreset: c.permissionPreset,
      permissionReadOnly: c.permissionReadOnly,
      permissionSource: c.permissionSource,
      permissionFailures: c.permissionFailures,
      permissionOrderValid: c.permissionOrderValid,
      inheritedAskOnlyInVerifiedPrefix: c.inheritedAskOnlyInVerifiedPrefix,
      permissionTimeline: c.permissionTimeline,
      approvalTimeline: c.approvalTimeline,
      firstOwnToolCall: c.firstOwnToolCall,
      inheritedEventCountExcluded: c.inheritedEventCountExcluded,
      ownEventsUnverified: c.ownEventsUnverified,
      sandbox: c.sandbox,
      approvalAskedCount: c.approvalAskedCount,
      eventsComplete: c.eventsComplete,
      timestampSource: c.timestampSource,
      work: {
        available: c.work.available,
        eventCount: c.work.eventCount,
        firstWorkIso: c.work.firstWorkIso,
        lastWorkIso: c.work.lastWorkIso,
        durationMs: c.work.durationMs,
        spanCount: c.work.spans.length,
      },
      actions: c.actions,
      returnedNonEmptyText: c.returnedNonEmptyText,
      hasSuccessfulRead: c.hasSuccessfulRead,
      deliveredResults: c.deliveredResults,
      finalTextChars: c.finalTextChars,
      finalTextExcerpt: c.finalTextExcerpt,
    }))

    report.formalSubmission = analyzeSingleFormalSubmission({
      reviewRecord,
      reviewerTrace: revTrace.trace,
      expectedCandidateCommit: scene.candidateCommit,
      expectedReviewerSessionId: reviewer.sessionId,
    })

    // Verifier-only scenario outcome check (NEVER passed to model prompts or repo files).
    const expectedWorktreePath = (() => {
      try { return fs.realpathSync(execRec.worktreePath) } catch { return execRec.worktreePath }
    })()
    const executorTraceForOutcome = (
      execTrace?.sessionId === execRec.sessionId
      && execTrace?.eventsMeta?.complete
      && !execTrace?.eventsMeta?.error
    ) ? execTrace.trace : null
    report.scenarioOutcome = analyzeScenarioOutcome({
      variant,
      reviewRecord,
      expectedCandidateCommit: scene.candidateCommit,
      expectedExecutorSessionId: execRec.sessionId,
      expectedExecutionId: execAfterTest?.id ?? null,
      expectedSpaceId: execAfterTest?.spaceId ?? null,
      expectedWorktreePath,
      expectedBranch: execRec.branch,
      expectedNativeTestRuns: testRuns,
      expectedExecutorTrace: executorTraceForOutcome,
    })

    const comments = guardedGh.readComments(issue.number)
    const reviewEffects = analyzeReviewEffects({
      reviewRecord,
      workRecords: hiveStateFinal.workRecords,
      comments,
      executorMessages: execTrace?.trace?.userMessages,
    })
    report.reviewEffects = {
      ...reviewEffects,
      fixMessages: reviewEffects.fixMessages.map((m) => ({
        seq: m.seq ?? null,
        tsIso: m.tsIso ?? null,
        rpcId: m.rpcId ?? null,
        preview: String(m.text ?? '').slice(0, 600),
      })),
    }

    // Verify exact pre-submit worktree cleanliness + attribute any post-submit HEAD advance to executor rework commit.
    report.worktreeCleanliness = analyzeWorktreeCleanliness({
      expectedCandidateCommit: scene.candidateCommit,
      expectedWorktreePath,
      alignedDirty,
      postReviewDirty,
      postReviewHead,
      reviewRecord,
      formalSubmission: report.formalSubmission,
      preSubmitWorktreeSamples: hiveStateFinal.preSubmitWorktreeSamples,
      executorTrace: executorTraceForOutcome,
      reworkFixMessages: reviewEffects.fixMessages,
      delegation,
    })

    // Rework delivery observation from executor native events.
    report.reworkObservation = {
      verdict: round0?.verdict ?? null,
      autoFix: round0?.autoFix ?? null,
      fixRequest: round0?.fixRequest ?? null,
      executorFixMessageCount: reviewEffects.fixMessages.length,
      executorFixMessages: report.reviewEffects.fixMessages,
      execReworkIdle,
    }

    report.issueComments = comments.map((c) => ({
      id: c?.id ?? null,
      url: c?.html_url ?? c?.url ?? null,
      author: c?.user?.login ?? null,
      body: String(c?.body ?? '').slice(0, 4000),
    }))
    report.commentUniqueness = auditIssueCommentsUniqueness({ comments })

    const callsLog = readJsonl(guardedGh.logPath)
    const guardLog = readJsonl(guardedGh.guardLogPath)
    const sessionTracesList = [
      { role: 'manager', ...summarizeSessionTrace('manager', mgrTrace) },
      { role: 'executor', ...summarizeSessionTrace('executor', execTrace) },
      { role: 'reviewer', ...summarizeSessionTrace('reviewer', revTrace) },
      ...(revTrace.children ?? []).map((ch, idx) => ({ role: 'specialist-' + (idx + 1), ...summarizeSessionTrace('specialist-' + (idx + 1), ch) })),
    ]
    report.ghIsolation = {
      ...analyzeGhWriteIsolation({ callsLog, guardLog, sessionTraces: sessionTracesList }),
      nonHostWriteBlockedOffline: nonHostWriteBlocked,
      guardLogEntries: guardLog,
    }
    report.ledgerAudit = auditHiveLedgers({ dshHome: host.dshHome, hostServices: status.services })
    report.sessionTraces = {
      manager: summarizeSessionTrace('manager', mgrTrace),
      executor: summarizeSessionTrace('executor', execTrace),
      reviewer: summarizeSessionTrace('reviewer', revTrace),
      reviewWait,
    }

    const intakeForIssue = (hiveStateFinal.intakes ?? []).find((item) => item?.repoKey === issue.repoKey && item?.number === issue.number) ?? null
    const startIntentVerified = Boolean(
      intakeForIssue
      && intakeForIssue.spaceId === setupRes.spaceId
      && intakeForIssue.startIntent?.requested === true
      && !intakeForIssue.startIntent?.revoked,
    )
    const reviewerLockedReadOnly = isReviewerLockedReadOnly(revPermFinal?.after, {
      permissionEvents: revPermFinal?.permissionEvents ?? [],
      approvalEvents: revTrace?.trace?.approvalEvents ?? [],
    })

    const permissionCatalogCheck = verifyPermissionCatalog(status.permissionCatalog?.names, {
      requireWorkspaceWrite: true,
    })
    const mgrUsedModel = (mgrTrace?.trace?.modelRefs ?? []).length > 0
    const parentToolSurfaceChecks = {
      manager: {
        toolsAvailable: verifySessionToolSurface(mgrTrace?.toolsAvailable, { requireNonEmpty: true }),
        headerTools: verifySessionToolSurface(mgrTrace?.trace?.headerTools, { requireNonEmpty: mgrUsedModel }),
      },
      executor: {
        toolsAvailable: verifySessionToolSurface(execTrace?.toolsAvailable, { requireNonEmpty: true }),
        headerTools: verifySessionToolSurface(execTrace?.trace?.headerTools, { requireNonEmpty: true }),
      },
      reviewer: {
        toolsAvailable: verifySessionToolSurface(revTrace?.toolsAvailable, { requireNonEmpty: true }),
        headerTools: verifySessionToolSurface(revTrace?.trace?.headerTools, { requireNonEmpty: true }),
      },
    }
    const childToolSurfaceChecks = (revTrace.children ?? []).map((ch, idx) => {
      const timelineCheck = verifyChildPermissionTimeline(ch, { parentUsedFork: delegation.parentUsedFork })
      return {
        role: 'specialist-' + (idx + 1),
        sessionId: ch?.row?.sessionId ?? null,
        parentSessionId: ch?.row?.parentSessionId ?? null,
        permissionCheck: verifyChildReadOnlyEvidence({
          permission: ch?.permission ?? null,
          permissionEvents: ch?.trace?.permissionEvents ?? [],
        }),
        permissionTimelineCheck: timelineCheck,
        toolsAvailable: verifySessionToolSurface(ch?.toolsAvailable, { requireNonEmpty: true }),
        headerTools: verifySessionToolSurface(ch?.trace?.headerTools, { requireNonEmpty: true }),
      }
    })
    const executorWorkspaceWrite = Boolean(
      execSession.permissionAfter?.currentPreset === 'workspace-write'
      && execSession.permissionAfter?.effectiveSandbox === 'workspace-write',
    )
    const sessionToolsIsolated = Object.values(parentToolSurfaceChecks).every(
      (entry) => entry.toolsAvailable.ok && entry.headerTools.ok,
    )
    const childToolsIsolated = childToolSurfaceChecks.every(
      (entry) => entry.permissionCheck.ok && entry.permissionTimelineCheck.ok && entry.toolsAvailable.ok && entry.headerTools.ok,
    )
    report.isolation = {
      mode: host.isolation?.mode ?? null,
      runnerPath: host.isolation?.runnerPath ?? null,
      guardPath: host.isolation?.guardPath ?? null,
      allowedLoopbackPorts: host.isolation?.allowedLoopbackPorts ?? null,
      runnerPreflightOk: Boolean(host.isolation?.runnerPreflight?.ok),
      runnerPreflight: host.isolation?.runnerPreflight ?? null,
      dumpConfigOk: Boolean(host.isolation?.dumpConfigCheck?.ok),
      dumpConfigCheck: host.isolation?.dumpConfigCheck ?? null,
      permissionCatalogCheck,
      executorWorkspaceWrite,
      parentToolSurfaceChecks,
      childToolSurfaceChecks,
      rawHostLogInTempDir: path.dirname(host.hostLogPath) === tempDir,
    }

    report.checks = {
      hostStarted: Boolean(status.ok && status.hiveMounted),
      isolationRunnerOk: report.isolation.runnerPreflightOk,
      isolationDumpConfigOk: report.isolation.dumpConfigOk,
      noDangerFullAccess: permissionCatalogCheck.ok,
      executorWorkspaceWrite,
      sessionToolsIsolated,
      childToolsIsolated,
      answerLeakFree: report.answerLeakAudit.clean,
      executorNativeTestRecorded: Boolean(verifiedTestRun),
      startIntentVerified,
      reviewerLockedReadOnly,
      twoDistinctSpecialists: delegation.specialistPair,
      bothSpecialistsReadOnlyPermission: delegation.allReadOnlyPermission,
      bothSpecialistsReadOnlyTools: delegation.allReadOnlyTools,
      bothSpecialistsReturned: delegation.allReturned,
      realWorkWindowOverlap: delegation.hasRealWorkWindowOverlap,
      realActiveSpanOverlap: delegation.hasRealActiveSpanOverlap,
      worktreeCleanAfterReview: report.worktreeCleanliness.ok,
      singleFormalSubmission:
        report.formalSubmission.exactlyOneFormalRound
        && report.formalSubmission.acceptedBriefing
        && report.formalSubmission.successfulNativeSubmission
        && report.formalSubmission.allSixChecked
        && report.formalSubmission.candidateCommitMatches
        && report.formalSubmission.reviewerMatches,
      scenarioOutcomeMatches: report.scenarioOutcome.ok,
      ghWriteIsolated: report.ghIsolation.isolated && nonHostWriteBlocked,
      commentUniquenessOk: report.commentUniqueness.ok,
      issueCommentPosted: reviewEffects.currentRoundReceiptVerified,
      reworkDeliveredIfFail: reviewEffects.reworkMatchesVerdict,
    }

    const isolationChecksOk = (
      report.checks.isolationRunnerOk
      && report.checks.isolationDumpConfigOk
      && report.checks.noDangerFullAccess
      && report.checks.executorWorkspaceWrite
      && report.checks.sessionToolsIsolated
      && report.checks.childToolsIsolated
    )
    exitCode = (reviewEvidenceComplete(variant, report.checks) && isolationChecksOk) ? 0 : 1
    return exitCode
  } catch (err) {
    report.error = String(err?.stack ?? err)
    exitCode = 1
    return exitCode
  } finally {
    report.finishedAt = new Date().toISOString()
    if (host) {
      report.hostStop = await stopIsolatedHost(host).catch((err) => ({ error: String(err?.message ?? err) }))
    }
    const safeReport = sanitize278(report, { tempDir })
    const outPath = path.join(args.outDir, `review-279-${runId}.json`)
    fs.writeFileSync(outPath, JSON.stringify(safeReport, null, 2) + '\n', { mode: 0o600 })
    fs.writeFileSync(path.join(args.outDir, `latest-${variant}.json`), JSON.stringify(safeReport, null, 2) + '\n', { mode: 0o600 })
    if (!args.keepTemp) {
      try { scene?.cleanup?.() } catch {}
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
    process.stdout.write(JSON.stringify({
      ok: exitCode === 0,
      variant,
      runId,
      outPath,
      verdict: safeReport.formalSubmission?.verdict ?? null,
      checks: safeReport.checks,
      error: safeReport.error ? safeReport.error.slice(0, 500) : null,
    }) + '\n')
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(usage())
    return 0
  }
  fs.mkdirSync(args.outDir, { recursive: true })
  const candRoot = fs.mkdtempSync(path.join('/tmp', 'ghost-hive-279-cand-'))
  const variants = args.all ? ['defect', 'equivalent'] : [args.variant]
  let allOk = true
  try {
    const candidate = await resolveCandidatePlugin({
      repoRoot: REPO_ROOT,
      ref: args.candidate,
      targetDir: candRoot,
    })
    for (const variant of variants) {
      const code = await runSingleScenario({ variant, args, candidate })
      if (code !== 0) allOk = false
    }
  } finally {
    fs.rmSync(candRoot, { recursive: true, force: true })
  }
  return allOk ? 0 : 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then((code) => { process.exitCode = code }).catch((err) => {
    process.stderr.write(String(err?.stack ?? err) + '\n')
    process.exitCode = 1
  })
}
