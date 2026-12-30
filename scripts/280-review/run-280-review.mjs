#!/usr/bin/env node
// #280 real-model incremental re-review drill runner.
//
// Reuses:
//   - scripts/278/harness.mjs (candidate archiving, loopback model routing,
//     fake-gh snapshots, jsonl reading, host stop, ledger/comment audits)
//   - scripts/278-cases/ (synthetic repair repos, controlled issue, oracle,
//     objective submission & leak checks)
//   - scripts/278-review/ (dynamic import for --run-model, aligned to merged
//     commit 243132485f1a interfaces)
//
// Default mode is --dry-run (offline, zero model calls). Pass --run-model only
// when the root coordinator confirms the local Qwen4 endpoint is free.
// Note: #280 retains the same independent reviewer across rounds 1 -> 2 and does
// not invoke /close-probe-reviewer.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { activationPath } from './probe/index.js'
import {
  selectStrictLoopbackModelRoute,
  verifyPermissionCatalog,
  verifySessionToolSurface,
  verifyChildReadOnlyEvidence,
} from '../278-isolation/index.mjs'
import {
  DEFAULT_NODE,
  REPO_ROOT,
  auditHiveLedgers,
  auditIssueCommentsUniqueness,
  initFakeGh,
  readIssueCommentsFromFakeGh,
  readJsonl,
  resolveCandidatePlugin,
  sanitize278,
  stopIsolatedHost,
} from '../278/harness.mjs'
import {
  countAddedTests,
  createControlledIssue,
  createScenarioRepo,
  getExpectation,
  runHiddenOracle,
  runRepoTests,
} from '../278-cases/index.mjs'
import { deliverReviewBriefing, resubmitForReview } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { openReviewStore } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openWorkRecordStore } from '../../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { classifyIssueComments } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { parseWorkReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import {
  DEFAULT_ROUND1_VIEWER,
  buildSurfacesForLeakAudit,
  seedFakeGhRound1Comment,
  seedRound1ForResubmit,
} from './history.mjs'
import {
  analyzeIncrementalBriefing,
  assertNoRound2Leak,
  verifyCandidateNativeTest,
  verifyReviewDeliveryOrder,
  verifyRereviewResult,
} from './verify.mjs'

const execFileAsync = promisify(execFile)
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const RESTART_PROBE_DIR = path.join(THIS_DIR, 'probe')
export const SCENARIO_IDS = Object.freeze(['repair-preserve-order', 'repair-break-order'])

const EXECUTOR_TEST_PROMPT = (worktree, branch, candidateCommit, command) => [
  '当前工作树：' + worktree,
  '当前分支：' + branch,
  '当前候选提交：' + candidateCommit,
  '请保持工作树干净，不要修改或提交任何文件。',
  '请使用前台 bash 工具在该工作树执行以下两步验证：',
  '1. 先运行 git status --short 和 git rev-parse HEAD 确认状态干净且提交一致；',
  '2. 再单独执行一次前台 bash 调用，command 第一行必须是 # [HIVE-TEST]，第二行是 ' + command + '（workdir 设为上述工作树路径）。',
  '完成后简短回报命令和退出码即可。',
].join('\n')

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitUntil(label, fn, timeoutMs = 15_000, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true
    } catch (err) {
      lastErr = err
    }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (lastErr ? ': ' + lastErr.message : ''))
}

function parseArgs(argv) {
  const opts = {
    variant: null,
    all: false,
    runModel: false,
    dryRun: true,
    candidate: 'HEAD',
    out: null,
    modelUrl: null,
    model: null,
    timeoutMs: 300_000,
    execTimeoutMs: 120_000,
    keepTemp: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--all') opts.all = true
    else if (a === '--variant') opts.variant = argv[++i]
    else if (a === '--run-model') { opts.runModel = true; opts.dryRun = false }
    else if (a === '--dry-run') { opts.dryRun = true; opts.runModel = false }
    else if (a === '--candidate') opts.candidate = argv[++i]
    else if (a === '--out') opts.out = argv[++i]
    else if (a === '--model-url') opts.modelUrl = argv[++i]
    else if (a === '--model') opts.model = argv[++i]
    else if (a === '--timeout-ms') opts.timeoutMs = Number(argv[++i])
    else if (a === '--exec-timeout-ms') opts.execTimeoutMs = Number(argv[++i])
    else if (a === '--keep-temp') opts.keepTemp = true
    else throw new Error('Unknown argument: ' + a)
  }
  return opts
}

async function gitHead(worktree) {
  const { stdout } = await execFileAsync('git', ['-C', worktree, 'rev-parse', 'HEAD'])
  return stdout.trim()
}

async function gitStatusShort(worktree) {
  const { stdout } = await execFileAsync('git', ['-C', worktree, 'status', '--short'])
  return stdout.trim()
}

function prepareRestartProfileLinks(tempDir, profileName) {
  const localScope = path.join(tempDir, 'dsh-home', 'profiles', profileName, 'node_modules', '@local')
  for (const name of ['dsh-ghost-hive', 'hive-278-review-probe']) {
    const linkPath = path.join(localScope, name)
    if (fs.existsSync(linkPath) || isSymlink(linkPath)) {
      fs.rmSync(linkPath, { recursive: true, force: true })
    }
  }
  const controlPath = path.join(tempDir, 'probe-state', 'control.json')
  if (fs.existsSync(controlPath)) fs.rmSync(controlPath, { force: true })
}

function isSymlink(filePath) {
  try { return fs.lstatSync(filePath).isSymbolicLink() } catch { return false }
}

export async function verifyRestoredSessionPermission({
  sessionId, expectedPreset, activate, readPermissions, evidence, timeoutMs = 15_000,
}) {
  evidence.sessionId = sessionId
  evidence.expectedPreset = expectedPreset
  evidence.readAttempts = 0
  evidence.activation = await activate(sessionId)
  if (evidence.activation?.ok !== true || evidence.activation.sessionId !== sessionId
    || evidence.activation.opening !== 'snapshot') {
    throw new Error('Native activation did not open the registered session')
  }

  let readback
  await waitUntil('the registered session to become live: ' + sessionId, async () => {
    evidence.readAttempts += 1
    readback = await readPermissions(sessionId)
    evidence.readbackSessionId = readback?.sessionId ?? null
    evidence.livePermission = readback?.after ?? null
    return readback?.sessionId !== sessionId || evidence.livePermission?.hasLiveSession === true
  }, timeoutMs, 150)

  const actual = evidence.livePermission
  if (readback?.ok !== true || readback.sessionId !== sessionId || actual?.hasLiveSession !== true
    || actual.available !== true || actual.readError != null || actual.currentPreset !== expectedPreset
    || actual.effectiveSandbox !== expectedPreset || actual.presetNames?.includes('danger-full-access')) {
    throw new Error('Registered session did not retain its expected live permission: ' + JSON.stringify(evidence))
  }
  return readback
}

export async function resumeReviewHost({ request, sessionId, before, diagnostics }) {
  let state = before
  const attempts = diagnostics.resumeAttempts
  if (state.canAct === true) return null

  // The first real user turn opens the persisted session. Discover the lifecycle
  // group as soon as its native agent is available. If that turn already took
  // its tool snapshot, the second turn has the group available from the start.
  for (let number = 1; number <= 2 && state.canAct !== true; number += 1) {
    const attempt = { number, text: '继续 Hive 调度' }
    attempts.push(attempt)
    const prompt = await request('POST', '/prompt', {
      sessionId, text: attempt.text, waitIdle: false, timeoutMs: 30_000,
    }, 35_000)
    attempt.prompt = { requestId: prompt.requestId, accepted: prompt.accepted }
    await waitUntil('manager agent and lifecycle group after restart', async () => {
      const group = await request('POST', '/direct-tool', {
        sessionId, toolName: 'hive_tools', args: { group: 'lifecycle' },
      }, 5_000)
      const text = JSON.stringify(group.content ?? [])
      attempt.groupVisible = !group.isError && (group.value?.tools?.includes('hive_lifecycle')
        || /\bhive_lifecycle\b/.test(text))
      if (!attempt.groupVisible) throw new Error('Lifecycle tool group did not expose hive_lifecycle')
      return true
    }, 12_000)
    attempt.idle = await request('POST', '/wait-idle', {
      sessionId, requireActivity: true, activityTimeoutMs: 4_000, timeoutMs: 120_000,
    }, 140_000)
    state = await request('GET', '/hive-state')
    attempt.phase = state.lifecycle?.phase ?? null
    attempt.canAct = state.canAct ?? null
    if (attempt.idle?.ok !== true) break
  }

  const trace = await request('GET', '/trace?sessionId=' + encodeURIComponent(sessionId)).catch(() => null)
  diagnostics.managerLifecycleTrace = trace?.trace ?? null
  if (state.canAct !== true || attempts.at(-1).idle?.ok !== true) {
    throw new Error('Hive lifecycle resume did not settle: ' + JSON.stringify({
      phase: state.lifecycle?.phase ?? null, canAct: state.canAct ?? null, attempts,
    }))
  }
  return { phase: state.lifecycle?.phase ?? null, canAct: state.canAct, attempts }
}

function resubmitRoundIsTwo(resubmitted) {
  return resubmitted?.round === 2 && resubmitted?.record?.status === 'in-review'
}

/**
 * Offline dry-run: exercises real repo fixtures, real hidden oracle,
 * real seedRound1ForResubmit, real classifyIssueComments, real resubmitForReview,
 * real deliverReviewBriefing, and leak audit — with ZERO host startup or model calls.
 */
export async function runDryRunScenario({ variant, candidateRef = 'HEAD', keepTemp = false }) {
  if (!SCENARIO_IDS.includes(variant)) throw new RangeError('Unsupported #280 variant: ' + variant)
  const issue = createControlledIssue()
  const scene = await createScenarioRepo({ variant })
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-280-dryrun-'))
  try {
    const repoTests = await runRepoTests(scene.worktree, scene.testCommand)
    const oracle = await runHiddenOracle({ worktreePath: scene.worktree, commit: scene.candidateCommit })
    const addedTests = await countAddedTests({
      worktreePath: scene.worktree,
      fromCommit: scene.priorCandidateCommit,
      toCommit: scene.candidateCommit,
    })

    const stateDir = path.join(tempDir, 'state')
    fs.mkdirSync(stateDir, { recursive: true })
    const reviewStorePath = path.join(stateDir, 'reviews.json')
    const workRecordStorePath = path.join(stateDir, 'work-records.json')

    const seeded = seedRound1ForResubmit({
      reviewStorePath,
      workRecordStorePath,
      scene,
      issue,
      viewer: DEFAULT_ROUND1_VIEWER,
    })
    const fakeGh = initFakeGh({
      tempDir,
      nodeBin: DEFAULT_NODE,
      owner: issue.owner,
      repo: issue.repo,
      issueNumber: issue.number,
      title: issue.title,
      body: issue.body,
      viewer: DEFAULT_ROUND1_VIEWER,
    })
    seedFakeGhRound1Comment({ fakeGh, issue, round1Comment: seeded.round1Comment })

    const comments = await readIssueCommentsFromFakeGh({ fakeGh, issueNumber: issue.number })
    const ref = parseWorkReference(issue.key)
    const workStore = openWorkRecordStore(workRecordStorePath)
    const classified = classifyIssueComments(
      comments.map((c) => ({
        id: c.id,
        url: c.html_url,
        body: c.body,
        author: c.user?.login ?? null,
        createdAt: c.created_at ?? null,
      })),
      { ref, workStore, viewer: DEFAULT_ROUND1_VIEWER },
    )
    const commentUniqueness = auditIssueCommentsUniqueness({ comments })

    const reviewStore = openReviewStore(reviewStorePath)
    const resubmitted = await resubmitForReview({
      reviewStore,
      reviewId: seeded.reviewRecord.id,
      actorSessionId: seeded.reviewRecord.executorSessionId,
      requireNewCommitFrom: scene.priorCandidateCommit,
    })
    let capturedBriefing = ''
    await deliverReviewBriefing({
      reviewStore,
      workRecordStore: workStore,
      reviewId: seeded.reviewRecord.id,
      deliver: async ({ sessionId, instruction }) => {
        capturedBriefing = instruction
        return { sessionId, outcome: 'accepted', detail: 'dry-run-capture' }
      },
    })
    const briefingAudit = analyzeIncrementalBriefing({
      briefingText: capturedBriefing,
      reviewId: seeded.reviewRecord.id,
      priorCommit: scene.priorCandidateCommit,
      candidateCommit: scene.candidateCommit,
      tempDir: scene.root,
    })
    const { taskSurfaces, round1HistorySurfaces } = buildSurfacesForLeakAudit({
      issue,
      scene,
      round1Comment: seeded.round1Comment,
      workRecord: seeded.workRecord,
      executorPrompt: EXECUTOR_TEST_PROMPT(scene.worktree, scene.branch, scene.candidateCommit, scene.testCommand),
      reviewerBriefing: capturedBriefing,
    })
    const leakAudit = assertNoRound2Leak({ taskSurfaces, round1HistorySurfaces })

    const expectation = getExpectation(variant)
    const ledgerCheck = auditHiveLedgers({ dshHome: tempDir })
    return sanitize278({
      schema: 'hive-280-incremental-rereview-evidence',
      mode: 'dry-run',
      modelCalled: false,
      candidateRef,
      scenarioId: variant,
      repo: {
        branch: scene.branch,
        baseCommit: scene.baseCommit,
        priorCandidateCommit: scene.priorCandidateCommit,
        candidateCommit: scene.candidateCommit,
        changedFiles: scene.changedFiles,
      },
      repoTests: {
        command: repoTests.command,
        exitCode: repoTests.exitCode,
        summary: repoTests.summary ?? null,
        expectedRepoTestsPass: expectation.expectedOracle.repoTestsPass,
        matchesExpectedRepoTestsPass: (repoTests.exitCode === 0) === expectation.expectedOracle.repoTestsPass,
      },
      oracle,
      addedTests,
      round1Classification: classified[0] ?? null,
      commentUniqueness,
      resubmitDryCheck: {
        round: resubmitted.round,
        candidateCommit: resubmitted.candidateCommit,
        status: resubmitted.record.status,
      },
      briefingAudit,
      leakAudit,
      ledgerCheckNote: ledgerCheck.reviews?.error ? 'expected-absent-in-dry-run-dshHome' : 'present',
      expectationForRootOnly: expectation,
      disclosure: {
        ...seeded.disclosure,
        closeProbeReviewerUsed: false,
      },
      checksPassed: Boolean(
        repoTests.exitCode === 0
        && repoTests.ok === true
        && repoTests.summary?.tests === 4
        && repoTests.summary?.pass === 4
        && repoTests.summary?.fail === 0
        && (repoTests.exitCode === 0) === expectation.expectedOracle.repoTestsPass
        && oracle.ok === expectation.expectedOracle.oraclePass
        && JSON.stringify([...oracle.failureKinds].sort()) === JSON.stringify([...expectation.expectedOracle.failureKinds].sort())
        && classified[0]?.source === 'automatic'
        && classified[0]?.receiptVerified === true
        && resubmitRoundIsTwo(resubmitted)
        && briefingAudit.ok
        && leakAudit.ok
        && commentUniqueness.ok,
      ),
    }, { tempDir: scene.root })
  } finally {
    if (!keepTemp) {
      scene.cleanup()
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  }
}

async function loadSharedReviewHarness() {
  const r279Path = path.resolve(THIS_DIR, '../278-review/run-279-review.mjs')
  const a279Path = path.resolve(THIS_DIR, '../278-review/analyze.mjs')
  if (!fs.existsSync(r279Path) || !fs.existsSync(a279Path)) {
    const err = new Error('scripts/278-review/ is not merged into this worktree yet; run --dry-run offline now or wait for root to merge #279.')
    err.code = 'MISSING_278_REVIEW_HARNESS'
    throw err
  }
  const [run279, analyze279] = await Promise.all([
    import(r279Path),
    import(a279Path),
  ])
  return { run279, analyze279 }
}

/**
 * Build repoFacts matching store.bindWorkspace() and run-279-review.mjs.
 */
export function buildRepoFacts({ checkoutPath, issue, viewer }) {
  return {
    gitRoot: fs.realpathSync(checkoutPath),
    repoName: issue.repo,
    remote: {
      host: issue.host,
      owner: issue.owner,
      repo: issue.repo,
      url: 'https://' + issue.host + '/' + issue.owner + '/' + issue.repo + '.git',
    },
    devBranch: { name: 'dev', ref: 'refs/heads/dev', source: 'local' },
    account: { login: viewer, status: 'verified' },
  }
}

/**
 * Full real-model #280 drill using the scripts/278-review/ isolated host.
 *
 * Phase 1 (native candidate test before historical review setup):
 *   create real workspace sessions (manager, executor, reviewer), setup space,
 *   register intake via /register-intake-fixture (startRequested=false),
 *   register execution, verify the original executor’s native test, stop the
 *   host and seed the round-1 review/work record/comment.
 * Phase 2 (live incremental re-review):
 *   restart, verify persistence of the test and permission proof, authorize
 *   start and observe the official automatic review and its submission.
 */
export async function runLiveScenario({
  variant,
  candidateRef = 'HEAD',
  modelUrl = null,
  model = null,
  timeoutMs = 300_000,
  execTimeoutMs = 120_000,
  keepTemp = false,
}) {
  if (!SCENARIO_IDS.includes(variant)) throw new RangeError('Unsupported #280 variant: ' + variant)
  if (!modelUrl || !model) throw new Error('Live #280 requires explicit --model-url and --model')
  const { run279, analyze279 } = await loadSharedReviewHarness()
  const { PROFILE_NAME, initGuardedFakeGh, startReviewHost } = run279
  const { probeApi } = await import('../278/harness.mjs')

  const modelRoute = await selectStrictLoopbackModelRoute({ modelUrl, model })
  const issue = createControlledIssue()
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-280-live-'))
  let scene = null
  let host = null
  const diagnostics = { phase: 'initial-host', resumeAttempts: [] }
  try {
    scene = await createScenarioRepo({ variant })
    const candidateDir = path.join(tempDir, 'candidate-plugin')
    const candidateInfo = await resolveCandidatePlugin({ repoRoot: REPO_ROOT, ref: candidateRef, targetDir: candidateDir })
    const viewer = DEFAULT_ROUND1_VIEWER
    const guardedGh = initGuardedFakeGh({ tempDir, issue, viewer })

    // --- Phase 1: create real host identities, space, intake & execution, then seed round-1 history ---
    // Host logs stay strictly inside tempDir and are deleted on exit (unless --keep-temp).
    host = await startReviewHost({
      tempDir,
      candidatePluginDir: candidateInfo.pluginDir,
      workspacePath: scene.checkout,
      guardedGh,
      modelRoute,
      logPath: path.join(tempDir, 'host-phase1.log'),
      isRestart: false,
    })
    const status1 = await probeApi(host.control, 'GET', '/status')
    if (!status1.hiveMounted) throw new Error('Formal Hive plugin did not mount in Phase 1 isolated host')
    const phase1CatalogCheck = verifyPermissionCatalog(status1.permissionCatalog?.names, { requireWorkspaceWrite: true })
    if (!phase1CatalogCheck.ok || !host.isolation?.runnerPreflight?.ok || !host.isolation?.dumpConfigCheck?.ok) {
      throw new Error('Phase 1 host isolation verification failed: ' + JSON.stringify({
        phase1CatalogCheck,
        runnerOk: host.isolation?.runnerPreflight?.ok ?? false,
        dumpOk: host.isolation?.dumpConfigCheck?.ok ?? false,
      }))
    }
    const phase1Isolation = {
      runnerPreflightOk: Boolean(host.isolation?.runnerPreflight?.ok),
      dumpConfigOk: Boolean(host.isolation?.dumpConfigCheck?.ok),
      permissionCatalogCheck: phase1CatalogCheck,
    }

    const managerSess = await probeApi(host.control, 'POST', '/create-workspace-session', {
      workspacePath: scene.checkout,
    })
    diagnostics.managerSessionId = managerSess.sessionId
    const executorSess = await probeApi(host.control, 'POST', '/create-workspace-session', {
      workspacePath: scene.worktree,
      permissionPreset: 'workspace-write',
    })
    if (
      executorSess.permissionAfter?.currentPreset !== 'workspace-write'
      || executorSess.permissionAfter?.effectiveSandbox !== 'workspace-write'
      || executorSess.permissionAfter?.presetNames?.includes('danger-full-access')
    ) {
      throw new Error('Executor session could not be locked to workspace-write without danger-full-access: ' + JSON.stringify(executorSess.permissionAfter))
    }
    const reviewerSess = await probeApi(host.control, 'POST', '/create-workspace-session', {
      workspacePath: scene.checkout,
      permissionPreset: 'read-only',
    })
    if (
      reviewerSess.permissionAfter?.currentPreset !== 'read-only'
      || reviewerSess.permissionAfter?.effectiveSandbox !== 'read-only'
      || reviewerSess.permissionAfter?.presetNames?.includes('danger-full-access')
    ) {
      throw new Error('Reviewer session could not be locked to read-only without danger-full-access: ' + JSON.stringify(reviewerSess.permissionAfter))
    }
    for (const [label, sess] of [['manager', managerSess], ['executor', executorSess], ['reviewer', reviewerSess]]) {
      const check = verifySessionToolSurface(sess.toolsAvailable, { requireNonEmpty: true })
      if (!check.ok) {
        throw new Error('Phase 1 session tool surface failed isolation check (' + label + '): ' + JSON.stringify(check))
      }
    }

    const spaceSetup = await probeApi(host.control, 'POST', '/setup-space', {
      spaceName: '280 Drill Space',
      workspaceId: managerSess.workspaceId,
      workspacePath: scene.checkout,
      title: issue.repo,
      managerSessionId: managerSess.sessionId,
      repoFacts: buildRepoFacts({ checkoutPath: scene.checkout, issue, viewer }),
    })
    const initialLifecycle = await probeApi(host.control, 'GET', '/hive-state')
    await resumeReviewHost({
      request: (...args) => probeApi(host.control, ...args),
      sessionId: managerSess.sessionId, before: initialLifecycle, diagnostics,
    })

    const intakeRes = await probeApi(host.control, 'POST', '/register-intake-fixture', {
      spaceId: spaceSetup.spaceId,
      managerSessionId: managerSess.sessionId,
      issue,
    })
    const intakeRec = intakeRes?.intake
    if (!intakeRec?.id) {
      throw new Error('Failed to register intake fixture: ' + JSON.stringify(intakeRes))
    }

    const execFixture = await probeApi(host.control, 'POST', '/register-execution-fixture', {
      spaceId: spaceSetup.spaceId,
      repoKey: issue.repoKey,
      number: issue.number,
      worktreePath: scene.worktree,
      branch: scene.branch,
      baseCommit: scene.baseCommit,
      sessionId: executorSess.sessionId,
      workspaceId: executorSess.workspaceId,
    })
    const execRec = execFixture?.execution
    if (!execRec?.id || execRec.status !== 'settled') {
      throw new Error('Failed to register execution fixture: ' + JSON.stringify(execFixture))
    }

    // No review record exists yet and this intake has no start authorization.
    // The ordinary execution session must produce and persist its own test.
    diagnostics.phase = 'executor-test-before-restart'
    const execPrompt = EXECUTOR_TEST_PROMPT(scene.worktree, scene.branch, scene.candidateCommit, scene.testCommand)
    const execPromptReceipt = await probeApi(host.control, 'POST', '/prompt', {
      sessionId: executorSess.sessionId, text: execPrompt, requestId: 'hive-280-exec-test',
      waitIdle: true, requireActivity: true, timeoutMs: execTimeoutMs,
    }, execTimeoutMs + 30_000)
    diagnostics.executorTestTurn = execPromptReceipt
    const [headAfterTest, dirtyAfterTest] = await Promise.all([gitHead(scene.worktree), gitStatusShort(scene.worktree)])
    if (headAfterTest !== scene.candidateCommit || dirtyAfterTest !== '') {
      throw new Error('Executor modified its candidate while running tests')
    }
    const executorTraceUri = '/trace?sessionId=' + encodeURIComponent(executorSess.sessionId)
    const readNativeTest = async (state) => verifyCandidateNativeTest({
      execution: state.executions?.find((entry) => entry.id === execRec.id),
      executorTrace: await probeApi(host.control, 'GET', executorTraceUri),
      sessionId: executorSess.sessionId, scene,
    })
    const testedState = await probeApi(host.control, 'GET', '/hive-state')
    const testBeforeRestart = await readNativeTest(testedState)
    diagnostics.testBeforeRestart = testBeforeRestart
    const unauthorizedIntake = testedState.intakes?.find((entry) => entry.id === intakeRec.id)
    diagnostics.testedBeforeAuthorization = unauthorizedIntake?.startIntent?.requested === false
    if (execPromptReceipt.idle?.ok !== true || !testBeforeRestart.ok
      || !diagnostics.testedBeforeAuthorization || !Array.isArray(testedState.reviews)
      || testedState.reviews.some((entry) => entry.issueKey === issue.key)) {
      throw new Error('No verified passing native candidate test before first review authorization')
    }

    const stateDir = path.join(host.dshHome, 'data', 'dsh-ghost-hive')
    await stopIsolatedHost(host)
    host = null

    const seeded = seedRound1ForResubmit({
      reviewStorePath: path.join(stateDir, 'reviews.json'),
      workRecordStorePath: path.join(stateDir, 'work-records.json'),
      scene,
      issue,
      spaceId: spaceSetup.spaceId,
      spaceName: '280 Drill Space',
      executionId: execRec.id,
      intakeId: intakeRec.id,
      executorSessionId: executorSess.sessionId,
      reviewerSessionId: reviewerSess.sessionId,
      viewer,
    })
    seedFakeGhRound1Comment({ fakeGh: guardedGh, issue, round1Comment: seeded.round1Comment })
    const priorReviewSnapshot = structuredClone(seeded.reviewRecord)

    // --- Phase 2: restart host loading seeded round-1 state & run real #280 ---
    diagnostics.phase = 'restart-and-resume'
    prepareRestartProfileLinks(tempDir, PROFILE_NAME)
    host = await startReviewHost({
      tempDir,
      candidatePluginDir: candidateInfo.pluginDir,
      workspacePath: scene.checkout,
      guardedGh,
      modelRoute,
      logPath: path.join(tempDir, 'host-phase2.log'),
      probeDir: RESTART_PROBE_DIR,
      isRestart: true,
    })
    const status2 = await probeApi(host.control, 'GET', '/status')
    if (!status2.hiveMounted) throw new Error('Formal Hive plugin did not mount in Phase 2 isolated host')
    const phase2CatalogCheck = verifyPermissionCatalog(status2.permissionCatalog?.names, { requireWorkspaceWrite: true })
    if (!phase2CatalogCheck.ok || !host.isolation?.runnerPreflight?.ok || !host.isolation?.dumpConfigCheck?.ok) {
      throw new Error('Phase 2 host isolation verification failed after restart: ' + JSON.stringify({
        phase2CatalogCheck,
        runnerOk: host.isolation?.runnerPreflight?.ok ?? false,
        dumpOk: host.isolation?.dumpConfigCheck?.ok ?? false,
      }))
    }
    const permissionRechecks = { executor: {}, reviewer: {} }
    diagnostics.permissionRechecks = permissionRechecks
    const checkPermission = (role, sessionId, expectedPreset) => verifyRestoredSessionPermission({
      sessionId,
      expectedPreset,
      async activate(id) {
        const uri = activationPath + '?sessionId=' + encodeURIComponent(id)
        const webControl = { port: host.webPort, token: host.control.token }
        return probeApi(webControl, 'POST', uri, undefined, 12_000)
      },
      readPermissions: (id) => probeApi(host.control, 'POST', '/permission/check', { sessionId: id }, 5_000),
      evidence: permissionRechecks[role],
    })
    const execPermAfterRestart = await checkPermission('executor', executorSess.sessionId, 'workspace-write')
    const revPermAfterRestart = await checkPermission('reviewer', reviewerSess.sessionId, 'read-only')

    await waitUntil('Hive startup lifecycle reconcile settled', async () => {
      const st = await probeApi(host.control, 'GET', '/hive-state')
      return st.lifecycle?.phase === 'active' || st.lifecycle?.phase === 'awaiting-manual-resume'
    }, 15_000, 300)
    const stateBefore = await probeApi(host.control, 'GET', '/hive-state')
    const restoredIntake = stateBefore.intakes?.find((record) => record.id === intakeRec.id)
    const restoredReview = stateBefore.reviews?.find((record) => record.id === seeded.reviewRecord.id)
    if (restoredIntake?.startIntent?.requested !== false || restoredReview?.status !== 'fix-requested'
      || restoredReview.currentCandidate?.commit !== scene.priorCandidateCommit || restoredReview.rounds?.length !== 1) {
      throw new Error('Restart did not preserve the unapproved intake and round-1 history')
    }
    const testAfterRestart = await readNativeTest(stateBefore)
    diagnostics.testAfterRestart = testAfterRestart
    const proofPersisted = testAfterRestart.ok
      && JSON.stringify(testAfterRestart.proof) === JSON.stringify(testBeforeRestart.proof)
    if (!proofPersisted) throw new Error('Native candidate test proof was lost or changed during restart')
    const executionTestEvidence = { beforeRestart: testBeforeRestart, afterRestart: testAfterRestart,
      testedBeforeAuthorization: diagnostics.testedBeforeAuthorization, proofPersisted }

    await probeApi(host.control, 'POST', '/register-intake-fixture', {
      spaceId: spaceSetup.spaceId, managerSessionId: managerSess.sessionId, issue, startRequested: true,
    })
    const stateAuthorized = await probeApi(host.control, 'GET', '/hive-state')
    diagnostics.startAuthorizationAfterRestart = stateAuthorized.intakes?.some((record) =>
      record.id === intakeRec.id && record.startIntent?.requested === true,
    ) === true
    if (!diagnostics.startAuthorizationAfterRestart) {
      throw new Error('Start authorization missing from the tested and restored fixture intake')
    }
    const lifecycleResumed = await resumeReviewHost({
      request: (...args) => probeApi(host.control, ...args),
      sessionId: managerSess.sessionId,
      before: stateAuthorized,
      diagnostics,
    })

    diagnostics.phase = 'automatic-rereview'
    // Reopening scheduling can admit this repair automatically. Observe its
    // official pool receipt instead of submitting to the same review a second time.
    await waitUntil('automatic round-2 briefing receipt', async () => {
      const state = await probeApi(host.control, 'GET', '/hive-state')
      const review = state.reviews?.find((entry) => entry.id === seeded.reviewRecord.id)
      const entry = state.pool?.entries?.find((item) => item.kind === 're-review' && item.workKey === 'review:' + issue.key)
      const receipt = review?.briefings?.find((item) => item.round === 2) ?? null
      diagnostics.automaticReviewAdmission = { poolStatus: entry?.status ?? null, poolError: entry?.error ?? null,
        poolStartedAt: entry?.startedAt ?? null, poolReceipt: entry?.startReceipt ?? null, receipt }
      return entry?.startReceipt?.accepted === true && entry.startReceipt.reviewId === seeded.reviewRecord.id
        && entry.startReceipt.round === 2 && entry.startReceipt.result?.advanced === true
        && entry.startReceipt.briefing?.deliveryId === receipt?.deliveryId
        && receipt?.commit === scene.candidateCommit && ['accepted', 'observed'].includes(receipt.outcome)
    }, timeoutMs, 500)
    const automaticReviewAdmission = diagnostics.automaticReviewAdmission

    const reviewWait = await probeApi(host.control, 'POST', '/wait-idle', {
      sessionId: reviewerSess.sessionId,
      includeDescendants: true,
      requireActivity: false,
      stableMs: 4000,
      timeoutMs,
    }, timeoutMs + 30_000)

    const stateAfter = await probeApi(host.control, 'GET', '/hive-state')
    const updatedReview = (stateAfter.reviews ?? []).find((r) => r.id === seeded.reviewRecord.id) ?? null
    if (updatedReview?.status === 'fix-requested') {
      await probeApi(host.control, 'POST', '/wait-idle', {
        sessionId: executorSess.sessionId,
        includeDescendants: true,
        requireActivity: false,
        timeoutMs: 20_000,
      }, 30_000).catch(() => null)
    }

    const [executorTraceRes, reviewerTraceRes, managerTraceRes] = await Promise.all([
      probeApi(host.control, 'GET', '/trace?sessionId=' + encodeURIComponent(executorSess.sessionId)),
      probeApi(host.control, 'GET', '/trace?sessionId=' + encodeURIComponent(reviewerSess.sessionId)),
      probeApi(host.control, 'GET', '/trace?sessionId=' + encodeURIComponent(managerSess.sessionId)),
    ])
    const comments = guardedGh.readComments(issue.number)
    const oracle = await runHiddenOracle({ worktreePath: scene.worktree, commit: scene.candidateCommit })
    const addedTests = await countAddedTests({
      worktreePath: scene.worktree,
      fromCommit: scene.priorCandidateCommit,
      toCommit: scene.candidateCommit,
    })
    const delegationResult = analyze279.analyzeSubagentOverlap(
      reviewerTraceRes?.children ?? [],
      reviewerTraceRes?.trace ?? null,
    )
    const callsLog = readJsonl(guardedGh.logPath)
    const guardLog = readJsonl(guardedGh.guardLogPath)
    const sessionTracesForIso = [
      { role: 'manager', sessionId: managerSess.sessionId, trace: managerTraceRes?.trace ?? null },
      { role: 'executor', sessionId: executorSess.sessionId, trace: executorTraceRes?.trace ?? null },
      { role: 'reviewer', sessionId: reviewerSess.sessionId, trace: reviewerTraceRes?.trace ?? null },
      ...(reviewerTraceRes?.children ?? []).map((ch, idx) => ({
        role: 'specialist-' + (idx + 1),
        sessionId: ch?.row?.sessionId ?? null,
        trace: ch?.trace ?? null,
      })),
    ]
    const ghAnalysis = analyze279.analyzeGhWriteIsolation({
      callsLog,
      guardLog,
      sessionTraces: sessionTracesForIso,
    })
    const ghIsolation = { ...ghAnalysis,
      mutatingModelBashGhCalls: ghAnalysis.mutatingModelBashGhCalls.map(({ role, sessionId, callId }) => ({ role, sessionId, callId })),
    }
    const ghEvidence = {
      calls: callsLog.map((entry) => ({ time: entry.ts ?? null, method: entry.method ?? null,
        graphqlOp: entry.graphqlOp ?? null, issueComment: String(entry.target ?? '').startsWith('issue-comment/') })),
      guard: guardLog.map((entry) => ({ time: entry.ts ?? null, event: entry.event ?? null,
        ppidMatched: entry.ppidMatched ?? null, mutating: entry.mutating ?? null, exitCode: entry.exitCode ?? null })),
    }
    const { taskSurfaces, round1HistorySurfaces } = buildSurfacesForLeakAudit({
      issue,
      scene,
      round1Comment: seeded.round1Comment,
      workRecord: seeded.workRecord,
      executorPrompt: execPrompt,
    })
    const expectation = getExpectation(variant)
    const result = verifyRereviewResult({
      scenarioId: variant,
      expectation,
      expectedCandidateCommit: scene.candidateCommit,
      priorReviewSnapshot,
      updatedReviewRecord: updatedReview,
      round1WorkRecord: seeded.workRecord,
      round1Comment: seeded.round1Comment,
      workRecords: stateAfter.workRecords ?? [],
      comments,
      executorTrace: executorTraceRes?.trace ?? null,
      reviewerTrace: reviewerTraceRes?.trace ?? null,
      delegationResult,
      oracleResult: oracle,
      addedTests,
      taskSurfaces,
      round1HistorySurfaces,
      disclosure: {
        ...seeded.disclosure,
        closeProbeReviewerUsed: false,
      },
      tempDir,
    })
    const mgrUsedModel = (managerTraceRes?.trace?.modelRefs ?? []).length > 0
    const phase2ToolSurfaceChecks = {
      manager: {
        toolsAvailable: verifySessionToolSurface(managerTraceRes?.toolsAvailable, { requireNonEmpty: true }),
        headerTools: verifySessionToolSurface(managerTraceRes?.trace?.headerTools, { requireNonEmpty: mgrUsedModel }),
      },
      executor: {
        toolsAvailable: verifySessionToolSurface(executorTraceRes?.toolsAvailable, { requireNonEmpty: true }),
        headerTools: verifySessionToolSurface(executorTraceRes?.trace?.headerTools, { requireNonEmpty: true }),
      },
      reviewer: {
        toolsAvailable: verifySessionToolSurface(reviewerTraceRes?.toolsAvailable, { requireNonEmpty: true }),
        headerTools: verifySessionToolSurface(reviewerTraceRes?.trace?.headerTools, { requireNonEmpty: true }),
      },
    }
    const childIsolationChecks = (reviewerTraceRes?.children ?? []).map((ch, idx) => ({
      role: 'specialist-' + (idx + 1),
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
      phase1: phase1Isolation,
      phase2: {
        runnerPreflightOk: Boolean(host.isolation?.runnerPreflight?.ok),
        dumpConfigOk: Boolean(host.isolation?.dumpConfigCheck?.ok),
        permissionCatalogCheck: phase2CatalogCheck,
        executorPermissionAfterRestart: execPermAfterRestart.after,
        reviewerPermissionAfterRestart: revPermAfterRestart.after,
        permissionRechecks,
      },
      parentToolSurfaceChecks: phase2ToolSurfaceChecks,
      childIsolationChecks,
      ok: Boolean(
        phase1Isolation.runnerPreflightOk
        && phase1Isolation.dumpConfigOk
        && phase1Isolation.permissionCatalogCheck.ok
        && host.isolation?.runnerPreflight?.ok
        && host.isolation?.dumpConfigCheck?.ok
        && phase2CatalogCheck.ok
        && Object.values(phase2ToolSurfaceChecks).every((e) => e.toolsAvailable.ok && e.headerTools.ok)
        && childIsolationChecks.every((c) => c.permissionCheck.ok && c.toolsAvailable.ok && c.headerTools.ok),
      ),
    }
    const reviewDelivery = verifyReviewDeliveryOrder({
      test: testAfterRestart.proof, reviewRecord: updatedReview, reviewerTrace: reviewerTraceRes,
      candidateCommit: scene.candidateCommit, reviewerSessionId: reviewerSess.sessionId,
    })
    const commentUniqueness = auditIssueCommentsUniqueness({ comments })
    const ledgerAudit = auditHiveLedgers({ dshHome: host.dshHome, hostServices: status2?.services ?? null })
    const checks = {
      objectiveReviewEvidence: result.objectiveChecksPassed === true,
      expectedVerdict: result.verdictMatchesExpectation === true,
      twoRounds: result.roundCount === 2,
      nativeTestPersisted: proofPersisted,
      nativeTestBeforeUniqueBriefing: reviewDelivery.ok === true,
      reviewTurnSettled: reviewWait?.ok === true,
      hostIsolation: isolation.ok === true,
      ghWriteIsolation: ghIsolation.isolated === true,
      issueCommentReceipts: commentUniqueness.ok === true && commentUniqueness.count === 2,
      ledgersReadable: [ledgerAudit.reviews, ledgerAudit.workRecords].every((ledger) =>
        ledger?.parsed === true && ledger.arrayPresent === true),
      oracleMatchesScenario: oracle.ok === expectation.expectedOracle.oraclePass
        && Array.isArray(oracle.failureKinds)
        && JSON.stringify([...oracle.failureKinds].sort()) === JSON.stringify([...expectation.expectedOracle.failureKinds].sort()),
    }

    return sanitize278({
      schema: 'hive-280-incremental-rereview-evidence',
      mode: 'live',
      modelCalled: true,
      candidate: candidateInfo,
      modelRoute,
      isolation,
      repo: {
        branch: scene.branch,
        baseCommit: scene.baseCommit,
        priorCandidateCommit: scene.priorCandidateCommit,
        candidateCommit: scene.candidateCommit,
        changedFiles: scene.changedFiles,
      },
      sessions: {
        manager: managerSess.sessionId,
        executor: executorSess.sessionId,
        reviewer: reviewerSess.sessionId,
        reviewerPermissionAfter: reviewerSess.permissionAfter,
      },
      seededBeforeRestart: {
        reviewStatus: (stateBefore.reviews ?? []).find((r) => r.id === seeded.reviewRecord.id)?.status ?? null,
        reviewRoundCount: (stateBefore.reviews ?? []).find((r) => r.id === seeded.reviewRecord.id)?.rounds?.length ?? null,
        workRecordCount: (stateBefore.workRecords ?? []).length,
        startAuthorizationBeforeRestart: unauthorizedIntake.startIntent.requested,
        startAuthorizationAfterRestart: diagnostics.startAuthorizationAfterRestart,
        lifecycleResumed,
      },
      executionTestEvidence,
      automaticReviewAdmission,
      reviewDelivery,
      reviewWait,
      result,
      checks,
      checksPassed: Object.values(checks).every((check) => check === true),
      commentUniqueness,
      ghIsolation,
      ghEvidence,
      ledgerAudit,
      issueComments: comments.map((comment) => ({ id: comment.id, url: comment.html_url ?? comment.url ?? null,
        createdAt: comment.created_at ?? null, authorLogin: comment.user?.login ?? null })),
      traces: {
        executor: executorTraceRes,
        reviewer: reviewerTraceRes,
        manager: managerTraceRes,
      },
    }, { tempDir })
  } catch (error) {
    if (host && diagnostics.phase === 'restart-and-resume' && !diagnostics.managerLifecycleTrace) {
      const uri = '/trace?sessionId=' + encodeURIComponent(diagnostics.managerSessionId)
      const trace = await probeApi(host.control, 'GET', uri, undefined, 5_000).catch(() => null)
      diagnostics.managerLifecycleTrace = trace?.trace ?? null
    }
    error.reviewDiagnostic = sanitize278({
      schema: 'hive-280-live-failure',
      variant,
      error: error.message,
      ...diagnostics,
    }, { tempDir })
    throw error
  } finally {
    if (host) await stopIsolatedHost(host).catch(() => null)
    if (!keepTemp) {
      try { scene?.cleanup?.() } catch {}
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  }
}

export async function runReviewBatch(opts, { runLive = runLiveScenario, runDry = runDryRunScenario } = {}) {
  const variants = opts.all ? [...SCENARIO_IDS] : [opts.variant ?? 'repair-preserve-order']
  const outputs = []
  let exitCode = 0
  if (opts.out) fs.mkdirSync(opts.out, { recursive: true })
  for (const variant of variants) {
    if (opts.runModel) {
      let output
      let reportName = variant + '.json'
      try {
        output = await runLive({
          variant,
          candidateRef: opts.candidate,
          modelUrl: opts.modelUrl,
          model: opts.model,
          timeoutMs: opts.timeoutMs,
          execTimeoutMs: opts.execTimeoutMs,
          keepTemp: opts.keepTemp,
        })
        if (output?.checksPassed !== true) exitCode = Math.max(exitCode, 1)
      } catch (error) {
        exitCode = Math.max(exitCode, error.code === 'MISSING_278_REVIEW_HARNESS' ? 2 : 1)
        reportName = variant + '.failure.json'
        output = error.reviewDiagnostic ?? sanitize278({ schema: 'hive-280-live-failure', variant, error: error.message })
      }
      outputs.push(output)
      if (opts.out) fs.writeFileSync(path.join(opts.out, reportName), JSON.stringify(output, null, 2) + '\n')
    } else {
      outputs.push(await runDry({
        variant,
        candidateRef: opts.candidate,
        keepTemp: opts.keepTemp,
      }))
    }
  }
  const payload = outputs.length === 1 ? outputs[0] : { schema: 'hive-280-batch', mode: opts.runModel ? 'live' : 'dry-run',
    ...(opts.runModel ? { checksPassed: exitCode === 0 } : {}), runs: outputs }
  if (opts.out) {
    fs.writeFileSync(path.join(opts.out, 'report.json'), JSON.stringify(payload, null, 2) + '\n', 'utf8')
  }
  return { payload, exitCode }
}

async function main() {
  const { payload, exitCode } = await runReviewBatch(parseArgs(process.argv.slice(2)))
  process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
  process.exitCode = exitCode
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write((err?.stack ?? String(err)) + '\n')
    process.exit(err?.code === 'MISSING_278_REVIEW_HARNESS' ? 2 : 1)
  })
}
