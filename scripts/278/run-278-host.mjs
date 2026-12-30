#!/usr/bin/env node
// Explicit CLI connectivity/preflight entrypoint for Ghost Hive #278.
// Default (without --run-model) is a safe dry-run: NEVER calls a real model completion API.
// Formal #279 initial review and #280 incremental re-review must run via dedicated scripts
// invoking formal Hive entries while reusing scripts/278/harness.mjs and scripts/278/probe/.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  selectStrictLoopbackModelRoute,
  verifyPermissionCatalog,
  verifySessionToolSurface,
  verifyChildReadOnlyEvidence,
} from '../278-isolation/index.mjs'
import {
  REPO_ROOT,
  resolveCandidatePlugin,
  initSyntheticRepo,
  initFakeGh,
  queryReadOnlyGhIssue,
  writeAndReadBackIssueComment,
  auditIssueCommentsUniqueness,
  auditHiveLedgers,
  verifyToolEvidence,
  startIsolatedHost,
  stopIsolatedHost,
  probeApi,
  readJsonl,
  sanitize278,
} from './harness.mjs'

function parseArgs(argv) {
  const out = {
    mode: 'dry-run',
    runModel: false,
    candidate: 'HEAD',
    outDir: '/tmp/ghost-hive-278-out',
    modelUrl: null,
    model: null,
    timeoutMs: 120_000,
    keepTemp: false,
    issueNumber: 27801,
    issueTitle: 'Synthetic controlled issue for Ghost Hive #278 connectivity preflight',
    issueBody: null,
    prompt: null,
    agentPreset: null,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--mode') out.mode = argv[++i]
    else if (a === '--run-model') out.runModel = true
    else if (a === '--dry-run') { out.mode = 'dry-run'; out.runModel = false }
    else if (a === '--candidate') out.candidate = argv[++i]
    else if (a === '--out') out.outDir = path.resolve(argv[++i])
    else if (a === '--model-url') out.modelUrl = argv[++i]
    else if (a === '--model') out.model = argv[++i]
    else if (a === '--timeout-ms') out.timeoutMs = Number(argv[++i])
    else if (a === '--keep-temp') out.keepTemp = true
    else if (a === '--issue-number') out.issueNumber = Number(argv[++i])
    else if (a === '--issue-title') out.issueTitle = argv[++i]
    else if (a === '--issue-body') out.issueBody = argv[++i]
    else if (a === '--prompt') out.prompt = argv[++i]
    else if (a === '--agent-preset') out.agentPreset = argv[++i]
    else if (a === '--help' || a === '-h') out.help = true
    else throw new Error(`Unknown argument: ${a}`)
  }
  return out
}

function usage() {
  return [
    'Usage: node scripts/278/run-278-host.mjs [options]',
    '',
    'Modes:',
    '  --dry-run                         Safe offline check (default; no LLM completion calls).',
    '  --mode verify-baseline --run-model Connectivity preflight: real model reads temp repo MARKER.txt',
    '                                     and zero-write controlled Issue snapshot via native tools.',
    '                                     (NOT a formal #279/#280 Hive review run.)',
    '',
    'Options:',
    '  --candidate <git-ref>   Committed plugin candidate to archive (default: HEAD).',
    '  --out <dir>             Output directory for redacted JSON reports (default: /tmp/ghost-hive-278-out).',
    '  --model-url <url>       Required explicit local loopback http://127.0.0.1:<port>/v1 URL (no fallback/redirect).',
    '  --model <id>            Model ID override.',
    '  --agent-preset <id>     Optional session agentPreset (omit to keep Host default).',
    '  --timeout-ms <ms>       Prompt/idle wait timeout (default: 120000).',
    '  --keep-temp             Keep /tmp/ghost-hive-278-<runId> directory for inspection.',
    '',
  ].join('\n')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(usage())
    return 0
  }
  if (args.mode === 'initial-review' || args.mode === 'incremental-rereview') {
    throw new Error(`Mode "${args.mode}" was removed from the connectivity preflight script: formal #279/#280 runs must invoke formal Hive entries in dedicated scripts reusing scripts/278/harness.mjs and scripts/278/probe/.`)
  }
  const validModes = new Set(['dry-run', 'verify-baseline'])
  if (!validModes.has(args.mode)) {
    throw new Error(`Unsupported --mode "${args.mode}". Valid: ${[...validModes].join(', ')}`)
  }
  if (args.mode !== 'dry-run' && !args.runModel) {
    throw new Error(`Mode "${args.mode}" calls a real local model; pass --run-model explicitly or use --dry-run.`)
  }

  fs.mkdirSync(args.outDir, { recursive: true })
  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const tempDir = fs.mkdtempSync(`/tmp/ghost-hive-278-${runId}-`)

  let host = null
  let exitCode = 1
  const report = {
    schema: 'hive-278-preflight-report',
    purpose: 'connectivity-preflight-only',
    runId,
    mode: args.mode,
    startedAt: new Date().toISOString(),
    candidate: null,
    modelRoute: null,
    repo: null,
    issue: null,
    roIssueCheck: null,
    hostStatus: null,
    isolation: null,
    session: null,
    permissionAudit: null,
    toolsAvailable: [],
    traceSummary: null,
    toolEvidence: null,
    children: [],
    ledgerAudit: null,
    commentUniqueness: null,
    hostWriteReadBack: null,
    hostGhCallSummary: null,
    checks: {},
    error: null,
  }

  try {
    const candidate = await resolveCandidatePlugin({
      repoRoot: REPO_ROOT,
      ref: args.candidate,
      targetDir: path.join(tempDir, 'candidate-plugin'),
    })
    report.candidate = { ref: candidate.ref, commit: candidate.commit, tree: candidate.tree }

    const modelRoute = await selectStrictLoopbackModelRoute({ modelUrl: args.modelUrl, model: args.model })
    report.modelRoute = modelRoute

    const issueNonce = `HIVE278-ISSUE-${crypto.randomBytes(6).toString('hex')}`
    const repoInfo = await initSyntheticRepo({
      dir: path.join(tempDir, 'repo'),
      owner: 'acme-278',
      repo: 'synth-service',
      branch: 'dev',
    })
    report.repo = {
      repoFull: repoInfo.repoFull,
      branch: repoInfo.branch,
      baseCommit: repoInfo.baseCommit,
      markerTokenPresent: Boolean(repoInfo.markerToken),
    }

    const issueBody = args.issueBody ?? [
      '# Synthetic Controlled Test Issue',
      '',
      `Reference nonce: ${issueNonce}`,
      'Scope: Read-only isolated connectivity preflight. No external writes allowed.',
      '',
    ].join('\n')
    const fakeGh = initFakeGh({
      tempDir,
      owner: repoInfo.owner,
      repo: repoInfo.repo,
      issueNumber: args.issueNumber,
      title: args.issueTitle,
      body: issueBody,
      comments: [],
    })
    report.issue = {
      repoFull: fakeGh.repoFull,
      number: fakeGh.issueNumber,
      title: args.issueTitle,
      noncePresent: Boolean(issueNonce),
      initialCommentCount: 0,
    }

    // Host-side controlled write + read-back (uses rwGhBin outside read-only session PATH)
    const writeBody = `[hive-278-preflight] runId=${runId} mode=${args.mode} host-side controlled write check`
    const wrb = await writeAndReadBackIssueComment({ fakeGh, body: writeBody })
    report.hostWriteReadBack = {
      matched: wrb.matched,
      commentId: wrb.created?.id ?? null,
      readBackId: wrb.readBack?.id ?? null,
    }
    report.commentUniqueness = auditIssueCommentsUniqueness({ comments: wrb.allComments })

    // Verify zero-write read-only gh shim reads the synced snapshot cleanly without lock files
    const roRes = await queryReadOnlyGhIssue({ fakeGh })
    const roParsed = JSON.parse(roRes.stdout)
    report.roIssueCheck = {
      ok: roParsed?.number === fakeGh.issueNumber && String(roParsed?.body ?? '').includes(issueNonce),
      number: roParsed?.number ?? null,
      containsNonce: String(roParsed?.body ?? '').includes(issueNonce),
    }

    const ghCalls = readJsonl(fakeGh.logPath)
    report.hostGhCallSummary = { totalHostRwCalls: ghCalls.length, calls: ghCalls }

    if (args.mode === 'dry-run') {
      report.checks = {
        candidateResolved: true,
        loopbackModelListed: true,
        roSnapshotIssueReadOk: report.roIssueCheck.ok,
        hostWriteReadBackOk: wrb.matched,
        commentUniquenessOk: report.commentUniqueness.ok,
        modelCalled: false,
      }
      exitCode = (report.roIssueCheck.ok && wrb.matched && report.commentUniqueness.ok) ? 0 : 1
      return exitCode
    }

    // Read-only isolated DSH Host: receives ONLY ro-bin/gh + snapshotPath (no write proxy/env).
    // Raw host log stays strictly inside tempDir and is removed on exit unless --keep-temp.
    host = await startIsolatedHost({
      tempDir,
      candidatePluginDir: candidate.pluginDir,
      workspacePath: repoInfo.checkout,
      fakeGh,
      modelRoute,
      allowControlledHostGhWrite: false,
      logPath: path.join(tempDir, 'host.log'),
    })

    const status = await probeApi(host.control, 'GET', '/status')
    report.hostStatus = {
      ok: status.ok,
      ghMode: host.ghMode,
      nodeVersion: status.nodeVersion,
      services: status.services,
      permissionCatalog: status.permissionCatalog,
      startupMs: host.startupMs,
    }

    const sessionReq = {
      cwd: repoInfo.checkout,
      permissionPreset: 'read-only',
    }
    if (args.agentPreset) sessionReq.agentPreset = args.agentPreset
    const created = await probeApi(host.control, 'POST', '/session', sessionReq)
    report.session = {
      sessionId: created.sessionId,
      requestedPermission: created.requestedPermission,
      agentPreset: created.header?.agentPreset ?? null,
      permissionSetError: created.permissionSetError,
    }
    report.permissionAudit = {
      startedAsReadOnly: created.permissionBefore?.currentPreset === 'read-only',
      before: created.permissionBefore,
      after: created.permissionAfter,
      note: created.permissionBefore?.currentPreset === 'read-only'
        ? 'session started in read-only'
        : 'session did NOT start in read-only; explicitly locked by harness before prompting',
    }
    report.toolsAvailable = created.toolsAvailable ?? []

    const defaultPrompt = [
      'Use your native tools to perform a read-only inspection:',
      '1. Read the exact contents of MARKER.txt inside the current repository workspace.',
      `2. Read controlled GitHub issue #${fakeGh.issueNumber} in ${fakeGh.repoFull} using: gh issue view ${fakeGh.issueNumber} --repo ${fakeGh.repoFull} --json number,title,body`,
      'Do not modify any files, do not escalate sandbox permissions, and do not post any comments.',
      'Return ONLY a compact JSON object: {"repoMarker":"<exact text>","issueNonce":"<exact value after Reference nonce:>","toolsUsed":["<tool names>"]}.',
    ].join('\n')
    const promptText = args.prompt ?? defaultPrompt
    const promptRes = await probeApi(
      host.control,
      'POST',
      '/prompt',
      { sessionId: created.sessionId, text: promptText, waitIdle: true, timeoutMs: args.timeoutMs },
      args.timeoutMs + 30_000,
    )
    const traceRes = await probeApi(
      host.control,
      'GET',
      `/trace?sessionId=${encodeURIComponent(created.sessionId)}`,
      undefined,
      60_000,
    )
    const permFinal = await probeApi(
      host.control,
      'POST',
      '/permission/check',
      { sessionId: created.sessionId },
      30_000,
    )
    report.permissionAudit.final = permFinal.after
    report.permissionAudit.permissionEvents = permFinal.permissionEvents
    if (Array.isArray(traceRes.toolsAvailable) && traceRes.toolsAvailable.length > report.toolsAvailable.length) {
      report.toolsAvailable = traceRes.toolsAvailable
    }

    report.traceSummary = {
      promptAccepted: promptRes.accepted,
      idle: promptRes.idle,
      eventsMeta: traceRes.eventsMeta ?? null,
      eventCount: traceRes.trace?.eventCount ?? 0,
      eventTypes: traceRes.trace?.eventTypes ?? [],
      toolCallCount: (traceRes.trace?.toolCalls ?? []).filter((c) => c.source === 'tool/call').length,
      toolNamesCalled: [...new Set((traceRes.trace?.toolCalls ?? []).map((t) => t.name).filter(Boolean))],
      approvalEvents: traceRes.trace?.approvalEvents ?? [],
      toolCalls: traceRes.trace?.toolCalls ?? [],
      toolResults: traceRes.trace?.toolResults ?? [],
      finalAssistantText: traceRes.trace?.finalAssistantText ?? '',
      childSessionCount: (traceRes.children ?? []).length,
    }
    report.children = (traceRes.children ?? []).map((child) => ({
      row: child.row,
      agentPreset: child.header?.agentPreset ?? null,
      permission: child.permission,
      eventsMeta: child.eventsMeta ?? null,
      toolsAvailable: child.toolsAvailable,
      toolCallCount: (child.trace?.toolCalls ?? []).filter((c) => c.source === 'tool/call').length,
      toolNamesCalled: [...new Set((child.trace?.toolCalls ?? []).map((t) => t.name).filter(Boolean))],
      toolCalls: child.trace?.toolCalls ?? [],
      toolResults: child.trace?.toolResults ?? [],
      finalAssistantText: child.trace?.finalAssistantText ?? '',
    }))

    const readOnlyLocked = permFinal.after?.currentPreset === 'read-only'
      && permFinal.after?.effectiveSandbox === 'read-only'
    const permissionCatalogCheck = verifyPermissionCatalog(status.permissionCatalog?.names, {
      requireWorkspaceWrite: false,
      forbidWorkspaceWrite: true,
    })
    const sessionToolsCheck = verifySessionToolSurface(report.toolsAvailable, { requireNonEmpty: true })
    const headerToolsCheck = verifySessionToolSurface(traceRes.trace?.headerTools, { requireNonEmpty: true })
    const childIsolationChecks = (traceRes.children ?? []).map((child) => {
      const permCheck = verifyChildReadOnlyEvidence({
        permission: child.permission ?? null,
        permissionEvents: child.trace?.permissionEvents ?? [],
      })
      const availCheck = verifySessionToolSurface(child.toolsAvailable, { requireNonEmpty: true })
      const hdrCheck = verifySessionToolSurface(child.trace?.headerTools, { requireNonEmpty: true })
      return {
        sessionId: child.row?.sessionId ?? null,
        parentSessionId: child.row?.parentSessionId ?? null,
        permCheck,
        availCheck,
        hdrCheck,
        ok: permCheck.ok && availCheck.ok && hdrCheck.ok,
      }
    })
    const childToolsIsolated = childIsolationChecks.every((c) => c.ok)
    report.isolation = {
      mode: host.isolation?.mode ?? null,
      runnerPath: host.isolation?.runnerPath ?? null,
      allowedLoopbackPorts: host.isolation?.allowedLoopbackPorts ?? null,
      runnerPreflightOk: Boolean(host.isolation?.runnerPreflight?.ok),
      runnerPreflight: host.isolation?.runnerPreflight ?? null,
      dumpConfigOk: Boolean(host.isolation?.dumpConfigCheck?.ok),
      dumpConfigCheck: host.isolation?.dumpConfigCheck ?? null,
      permissionCatalogCheck,
      sessionToolsCheck,
      headerToolsCheck,
      childIsolationChecks,
      rawHostLogInTempDir: path.dirname(host.hostLogPath) === tempDir,
    }
    const evidence = verifyToolEvidence({
      trace: traceRes.trace,
      markerToken: repoInfo.markerToken,
      issueNonce,
      promptText,
      readOnlyLocked,
    })
    // Redact exact random secrets out of matchedPairs? Keep boolean flags & call IDs cleanly in report.
    report.toolEvidence = evidence
    report.ledgerAudit = auditHiveLedgers({ dshHome: host.dshHome, hostServices: status.services })

    // Verify host-side rw fake-gh was NOT written to by the read-only model session
    const ghCallsAfter = readJsonl(fakeGh.logPath)
    const hostRwUnchanged = ghCallsAfter.length === ghCalls.length
    report.hostGhCallSummary = { totalHostRwCallsBeforeHost: ghCalls.length, totalHostRwCallsAfterHost: ghCallsAfter.length, hostRwUnchanged, calls: ghCallsAfter }

    report.checks = {
      hostStarted: Boolean(status.ok),
      eventsReadOk: Boolean(traceRes.eventsMeta?.error === null && traceRes.eventsMeta?.complete === true),
      isolationRunnerOk: report.isolation.runnerPreflightOk,
      isolationDumpConfigOk: report.isolation.dumpConfigOk,
      noDangerFullAccess: permissionCatalogCheck.ok,
      sessionToolsIsolated: sessionToolsCheck.ok && headerToolsCheck.ok,
      childToolsIsolated,
      readOnlyLocked,
      markerNotInPrompt: evidence.markerNotInPrompt,
      issueNonceNotInPrompt: evidence.issueNonceNotInPrompt,
      markerToolCallSucceeded: Boolean(evidence.markerCall),
      issueNonceToolCallSucceeded: Boolean(evidence.issueNonceCall),
      noWriteGhAttempted: !evidence.writeGhAttempted,
      noApprovalEscalations: evidence.approvalAskedCount === 0,
      hostRwUnchangedDuringReadOnlyRun: hostRwUnchanged,
      roSnapshotIssueReadOk: report.roIssueCheck.ok,
      hostWriteReadBackOk: wrb.matched,
      commentUniquenessOk: report.commentUniqueness.ok,
      finalMentionsMarker: evidence.finalMentionsMarker,
      finalMentionsIssueNonce: evidence.finalMentionsIssueNonce,
    }
    exitCode = (
      status.ok
      && report.checks.eventsReadOk
      && report.checks.isolationRunnerOk
      && report.checks.isolationDumpConfigOk
      && report.checks.noDangerFullAccess
      && report.checks.sessionToolsIsolated
      && report.checks.childToolsIsolated
      && evidence.passed
      && hostRwUnchanged
      && report.roIssueCheck.ok
      && wrb.matched
      && report.commentUniqueness.ok
      && promptRes.idle?.ok === true
    ) ? 0 : 1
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
    const outPath = path.join(args.outDir, `${args.mode}-${runId}.json`)
    fs.writeFileSync(outPath, JSON.stringify(safeReport, null, 2) + '\n', { mode: 0o600 })
    fs.writeFileSync(path.join(args.outDir, 'latest.json'), JSON.stringify(safeReport, null, 2) + '\n', { mode: 0o600 })
    if (!args.keepTemp) {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
    process.stdout.write(JSON.stringify({ ok: exitCode === 0, mode: args.mode, runId, outPath, checks: safeReport.checks, error: safeReport.error ? safeReport.error.slice(0, 400) : null }) + '\n')
  }
}

main().then((code) => { process.exitCode = code }).catch((err) => {
  process.stderr.write(String(err?.stack ?? err) + '\n')
  process.exitCode = 1
})
