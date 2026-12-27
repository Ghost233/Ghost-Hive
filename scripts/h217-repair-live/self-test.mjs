// Pure offline synthetic self-test for scripts/h217-repair-live.
// Zero network, zero model calls, zero Host spawns, cleans up temp directories.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { analyzeUserInstruction } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { TAKEOVER_TEXT, branchExists, createRepairLiveFixture, DEFECT_REPRO_EXPR, sha256File, verifyCandidateSeed, verifyInitialCandidateDefect } from './fixture.mjs'
import { verifyRepairLiveEvidence } from './evidence.mjs'
import { buildFixInstruction, testCommandDigest } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { inspectRepository, validateDevBranch } from '../../plugin/dsh-ghost-hive/lib/inspect.js'
import { prepareIssueWorktree } from '../../plugin/dsh-ghost-hive/lib/worktree.js'
import { inspectWorktree } from '../../plugin/dsh-ghost-hive/lib/reuse/executor-reuse.js'

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hive217-repair-selftest-'))
const trialDir = path.join(tempRoot, 'trial')

function buildSyntheticBundle(manifest, { mode = 'pass' } = {}) {
  const sid = 'sess-exec-1'
  const altSid = 'sess-exec-2'
  const revSidA = 'sess-review-a'
  const revSidB = 'sess-review-b'
  const mgrSid = 'sess-mgr-1'
  const spaceId = 'space-1'
  const cmdA = '# [HIVE-TEST]\nnode --test'
  const cmdB = '# [HIVE-TEST]\nnode --test'
  const digestA = testCommandDigest(cmdA)
  const digestB = testCommandDigest(cmdB)
  const aCand1 = '1'.repeat(40)
  const aCand2 = '2'.repeat(40)
  const bCand1 = '3'.repeat(40)
  const bSession = mode === 'different-b-session' ? altSid : sid
  const repairSession = mode === 'fallback' ? altSid : sid
  const deliveryFix = 'hive-review-fix-rev-a-1'
  const t0 = Date.parse('2026-12-28T00:00:00.000Z')
  const iso = offsetSec => new Date(t0 + offsetSec * 1000).toISOString()
  const wtA = manifest.taskA.expectedWorktreePath
  const wtB = path.join(path.dirname(wtA), 'issue-2')
  const branchA = manifest.taskA.branch
  const branchB = manifest.taskB.branch
  const boundary = '复用会话上下文边界：\n- 本单按原单重新核对。'

  const execA = {
    id: 'exec-a',
    dispatchId: 'disp-a',
    spaceId,
    issueKey: manifest.taskA.issueKey,
    repoKey: 'github.com/fixture-org/repo-a',
    number: 1,
    branch: branchA,
    worktreePath: wtA,
    baseCommit: manifest.taskA.baseCommit,
    sessionId: repairSession,
    originalSessionId: sid,
    sessions: repairSession === sid
      ? [{ sessionId: sid, reason: 'initial', openedAt: iso(1) }]
      : [{ sessionId: sid, reason: 'initial', openedAt: iso(1) }, { sessionId: altSid, reason: 'fallback', replaces: sid, openedAt: iso(55) }],
    status: 'settled',
    seats: [
      { id: 'seat-a1', slotId: 'slot-a1', status: 'released', releaseCount: 1, deliveryId: 'hive-dispatch-a-1', acquiredAt: iso(1), releasedAt: iso(10), releaseReason: 'settled:ok' },
      { id: 'seat-a2', slotId: 'slot-a2', status: 'released', releaseCount: 1, deliveryId: deliveryFix, acquiredAt: iso(60), releasedAt: iso(80), releaseReason: 'settled:ok' },
    ],
    deliveries: [
      { id: 'hive-dispatch-a-1', sessionId: sid, userSeq: 1, endSeq: 5, endKind: 'completed', status: 'accepted' },
      { id: deliveryFix, sessionId: repairSession, userSeq: 20, endSeq: 25, endKind: 'completed', status: 'accepted' },
    ],
    testRuns: [
      { sessionId: repairSession, rootCallId: 'call-a-fix', callSeq: 21, commandDigest: digestA, cwd: wtA, head: aCand2, branch: branchA, exitCode: 0 },
    ],
    lastReuse: mode === 'fallback' ? null : {
      at: iso(60),
      sessionId: sid,
      action: 'repair-switch',
      fromExecutionId: 'exec-b',
      fromIssueKey: manifest.taskB.issueKey,
    },
    lastReuseFallback: mode === 'fallback' ? { at: iso(55), reason: 'parked-worktree-dirty', fromSessionId: sid, toSessionId: altSid } : null,
  }
  const execB = {
    id: 'exec-b',
    dispatchId: 'disp-b',
    spaceId,
    issueKey: manifest.taskB.issueKey,
    repoKey: 'github.com/fixture-org/repo-a',
    number: 2,
    branch: branchB,
    worktreePath: wtB,
    baseCommit: manifest.taskA.baseCommit,
    sessionId: bSession,
    originalSessionId: bSession,
    sessions: [{ sessionId: bSession, reason: bSession === sid ? 'reused' : 'initial', openedAt: iso(20) }],
    status: 'settled',
    seats: [
      { id: 'seat-b1', slotId: 'slot-b1', status: 'released', releaseCount: 1, deliveryId: 'hive-dispatch-b-1', acquiredAt: iso(20), releasedAt: iso(40), releaseReason: 'settled:ok' },
    ],
    deliveries: [
      { id: 'hive-dispatch-b-1', sessionId: bSession, userSeq: 10, endSeq: 15, endKind: 'completed', status: 'accepted' },
    ],
    testRuns: [
      { sessionId: bSession, rootCallId: 'call-b-1', callSeq: 11, commandDigest: digestB, cwd: wtB, head: bCand1, branch: branchB, exitCode: 0 },
    ],
    lastReuse: bSession === sid ? { at: iso(20), sessionId: sid, fromExecutionId: 'exec-a', fromIssueKey: manifest.taskA.issueKey } : null,
  }

  const round1 = mode === 'round1-pass'
    ? {
        round: 1,
        candidateCommit: aCand1,
        executorSessionId: sid,
        reviewerSessionId: revSidA,
        reviewedAt: iso(30),
        verdict: 'pass',
        findings: [],
        tests: [{ command: cmdA, commandDigest: digestA, exitCode: 0, native: { sessionId: sid, seq: 3, head: aCand1, cwd: wtA } }],
        autoFix: null,
      }
    : {
        round: 1,
        candidateCommit: aCand1,
        executorSessionId: sid,
        reviewerSessionId: revSidA,
        reviewedAt: iso(30),
        verdict: 'fail',
        findings: [{ id: 'f1', category: 'spec', severity: 'blocking', summary: 'even backslash parity bug', location: 'normalize.mjs:11', evidence: 'checks only text[i - 1]' }],
        tests: [],
        fixRequest: { sessionId: sid, deliveryId: deliveryFix },
        autoFix: { status: 'started', deliveryId: deliveryFix, targetSessionId: repairSession },
      }
  const roundsA = mode === 'round1-pass'
    ? [round1]
    : [
        round1,
        {
          round: 2,
          candidateCommit: aCand2,
          executorSessionId: repairSession,
          reviewerSessionId: revSidA,
          reviewedAt: iso(90),
          verdict: 'pass',
          findings: [],
          tests: [{ command: cmdA, commandDigest: digestA, exitCode: 0, native: { sessionId: repairSession, seq: 22, head: aCand2, cwd: wtA } }],
        },
      ]
  const reviewA = {
    id: 'rev-a',
    spaceId,
    issueKey: manifest.taskA.issueKey,
    repoKey: 'github.com/fixture-org/repo-a',
    number: 1,
    executionId: 'exec-a',
    executorSessionId: sid,
    activeExecutorSessionId: repairSession,
    worktreePath: wtA,
    branch: branchA,
    status: 'passed',
    reviewer: { sessionId: revSidA },
    currentCandidate: { commit: mode === 'round1-pass' ? aCand1 : aCand2, round: roundsA.length, ownerSessionId: repairSession },
    rounds: roundsA,
    executorTransfers: mode === 'fallback' ? [{ toSessionId: altSid, reason: 'unsafe-switch-fallback' }] : [],
  }
  const reviewB = {
    id: 'rev-b',
    spaceId,
    issueKey: manifest.taskB.issueKey,
    repoKey: 'github.com/fixture-org/repo-a',
    number: 2,
    executionId: 'exec-b',
    executorSessionId: bSession,
    worktreePath: wtB,
    branch: branchB,
    status: 'passed',
    reviewer: { sessionId: revSidB },
    currentCandidate: { commit: bCand1, round: 1, ownerSessionId: bSession },
    rounds: [{ round: 1, candidateCommit: bCand1, verdict: 'pass', executorSessionId: bSession, reviewerSessionId: revSidB, tests: [] }],
  }

  const headerA = `[HIVE-DISPATCH issue=${execA.issueKey} dispatch=${execA.dispatchId} delivery=hive-dispatch-a-1 worktree=${wtA} branch=${branchA}]`
  const headerB = `[HIVE-DISPATCH issue=${execB.issueKey} dispatch=${execB.dispatchId} delivery=hive-dispatch-b-1 worktree=${wtB} branch=${branchB}]`
  const fixText = mode === 'round1-pass' ? 'unused' : buildFixInstruction(reviewA, round1, { execution: execA })
  const makeMsg = (id, rpcId, text) => ({ id, source: { kind: 'user', rpcId }, content: [{ type: 'text', text }] })
  const msgA = makeMsg('msg-a-1', 'hive-dispatch-a-1', headerA + '\ntask A')
  const msgB = makeMsg('msg-b-1', 'hive-dispatch-b-1', headerB + '\n' + boundary + '\ntask B')
  const msgFix = makeMsg('msg-a-fix', deliveryFix, fixText)
  const nativeEvents = [
    { sessionId: mgrSid, seq: 1, type: 'user/message', data: makeMsg('msg-mgr-1', 'initial-1', 'handoff') },
    { sessionId: sid, seq: 0, type: 'agent/inbox/spliced', data: { inserted: [msgA] } },
    { sessionId: sid, seq: 1, type: 'user/message', data: msgA },
    { sessionId: sid, seq: 5, type: 'turn/end', data: { reason: { kind: 'completed' } } },
    { sessionId: bSession, seq: 9, type: 'agent/inbox/spliced', data: { inserted: [msgB] } },
    { sessionId: bSession, seq: 10, type: 'user/message', data: msgB },
    { sessionId: bSession, seq: 11, type: 'tool/call', data: { name: 'bash', callId: 'call-b-1', turn: 2, step: 1, arguments: { command: cmdB } } },
    { sessionId: bSession, seq: 12, type: 'tool/result', data: { turn: 2, step: 1, message: { toolCallId: 'call-b-1', isError: false, source: { kind: 'tool', callId: 'call-b-1' } } } },
    { sessionId: bSession, seq: 15, type: 'turn/end', data: { reason: { kind: 'completed' } } },
    { sessionId: repairSession, seq: 19, type: 'agent/inbox/spliced', data: { inserted: [msgFix] } },
    { sessionId: repairSession, seq: 20, type: 'user/message', data: msgFix },
    { sessionId: repairSession, seq: 21, type: 'tool/call', data: { name: 'bash', callId: 'call-a-fix', turn: 3, step: 1, arguments: { command: cmdA } } },
    { sessionId: repairSession, seq: 22, type: 'tool/result', data: { turn: 3, step: 1, message: { toolCallId: 'call-a-fix', isError: false, source: { kind: 'tool', callId: 'call-a-fix' } } } },
    { sessionId: repairSession, seq: 25, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]

  return {
    manifest: { ...manifest, spaceId, managerSessionId: mgrSid },
    persisted: {
      spaces: { spaces: [{ id: spaceId, managerSessionId: mgrSid }] },
      capacity: { defaultCapacity: mode === 'two-slots' ? 2 : 1 },
      intakes: {
        intakes: [
          { spaceId, repoKey: 'github.com/fixture-org/repo-a', number: 1 },
          { spaceId, repoKey: 'github.com/fixture-org/repo-a', number: 2 },
          ...(mode === 'repo-b-leak' ? [{ spaceId, repoKey: 'github.com/fixture-org/repo-b', number: 3 }] : []),
        ],
      },
      executions: { version: 1, executions: [execA, execB] },
      reviews: { version: 1, reviews: [reviewA, reviewB] },
    },
    nativeEvents,
    storeErrors: [],
  }
}

try {
  const manifest = await createRepairLiveFixture({ outDir: trialDir })
  assert.equal(manifest.worktreeFlow, 'formal-create-and-seed-import')
  assert.equal(manifest.taskA.branch, 'issue/1-task-a-normalize-whitespace')
  assert.equal(manifest.taskB.branch, 'issue/2-task-b-count-unicode-code-points')
  assert.equal(manifest.defaultCapacity, 1)
  assert.deepEqual(manifest.boundRepos, ['fixture-org/coord', 'fixture-org/repo-a'])
  assert.equal(manifest.taskA.initialCandidateCommit, null)
  assert.equal(fs.existsSync(manifest.taskA.expectedWorktreePath), false)
  assert.equal(branchExists(manifest.checkouts['fixture-org/repo-a'], manifest.taskA.branch), false)
  const seedCheck = verifyCandidateSeed(manifest.taskA.seedDir)
  assert.equal(seedCheck.ok, true)
  assert.equal(manifest.taskA.defectCheck.baselineTestsPassed, true)
  assert.equal(manifest.taskA.defectCheck.defectReproduced, true)

  const ghStore = JSON.parse(fs.readFileSync(manifest.ghStorePath, 'utf8'))
  assert.equal(ghStore.issues['fixture-org/repo-b#3'], undefined)
  assert.equal(ghStore.prs['fixture-org/repo-b#3'], undefined)

  // Verify a real parity fix (in a temp copy, leaving candidate seed untouched) passes both suites.
  const fixedDir = path.join(tempRoot, 'fixed-check')
  fs.mkdirSync(fixedDir)
  const seedNormalize = fs.readFileSync(path.join(manifest.taskA.seedDir, 'normalize.mjs'), 'utf8')
  const fixedSource = seedNormalize.replace(
    "const escaped = i > 0 && text[i - 1] === '\\\\'",
    "let bs = 0; for (let j = i - 1; j >= 0 && text[j] === '\\\\'; j -= 1) bs += 1; const escaped = bs % 2 === 1",
  )
  assert.notEqual(fixedSource, seedNormalize)
  fs.writeFileSync(path.join(fixedDir, 'normalize.mjs'), fixedSource)
  fs.copyFileSync(path.join(manifest.taskA.seedDir, 'normalize.test.mjs'), path.join(fixedDir, 'normalize.test.mjs'))
  execFileSync(process.execPath, ['--test'], { cwd: fixedDir, stdio: 'pipe' })
  execFileSync(process.execPath, ['--input-type=module', '-e', DEFECT_REPRO_EXPR], { cwd: fixedDir, stdio: 'pipe' })

  // Verify real formal prepareIssueWorktree flow (create -> import seed commit -> reuse -> HEAD check).
  const formalFixture = await createRepairLiveFixture({ outDir: path.join(tempRoot, 'formal-trial') })
  const fEnv = {
    ...process.env,
    PATH: formalFixture.binDir + ':' + process.env.PATH,
    GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Hive Fixture', GIT_AUTHOR_EMAIL: 'fixture@local.invalid',
    GIT_COMMITTER_NAME: 'Hive Fixture', GIT_COMMITTER_EMAIL: 'fixture@local.invalid',
    HIVE_H217_CHECKS: 'source', HIVE_H217_GH_STORE: formalFixture.ghStorePath,
    HIVE_H217_GH_LOG: formalFixture.ghLogPath, HIVE_H217_GIT_LOG: formalFixture.gitLogPath,
    HIVE_H217_BARE_MAP: JSON.stringify(formalFixture.bareRepos), HIVE_H217_GH_PROFILES: JSON.stringify(formalFixture.ghProfiles),
  }
  const hiveStore = openHiveStore(path.join(formalFixture.stateDir, 'spaces.json'))
  const intakeStore = openIntakeStore(path.join(formalFixture.stateDir, 'intakes.json'))
  const worktreeStore = openWorktreeStore(path.join(formalFixture.stateDir, 'worktrees.json'))
  const spaceInit = hiveStore.createSpace({ name: 'SelfTest', multiRepoMode: true })
  const coordDir = formalFixture.checkouts['fixture-org/coord']
  const repoADir = formalFixture.checkouts['fixture-org/repo-a']
  const coordFacts = { ...(await inspectRepository(coordDir, { env: fEnv })), devBranch: await validateDevBranch(coordDir, 'dev') }
  const repoAFacts = { ...(await inspectRepository(repoADir, { env: fEnv })), devBranch: await validateDevBranch(repoADir, 'dev') }
  hiveStore.enableMultiRepo({ spaceId: spaceInit.id, workspace: { id: 'ws-coord', path: coordDir, title: 'coord' }, repoFacts: coordFacts })
  const spaceObj = hiveStore.bindWorkspace({ spaceId: spaceInit.id, workspace: { id: 'ws-repo-a', path: repoADir, title: 'repo-a' }, repoFacts: repoAFacts })
  const formalGh = JSON.parse(fs.readFileSync(formalFixture.ghStorePath, 'utf8'))
  const issueRaw = formalGh.issues['fixture-org/repo-a#1']
  const refA = { repoKey: 'github.com/fixture-org/repo-a', host: 'github.com', owner: 'fixture-org', repo: 'repo-a', number: 1 }
  const takenA = intakeStore.takeOver({
    space: spaceObj, ref: refA, sessionId: 'sess-selftest-mgr', startRequested: true, claimMainSession: false,
    issue: { url: issueRaw.html_url, title: issueRaw.title, body: issueRaw.body, bodyExcerpt: issueRaw.body.slice(0, 500), bodyTruncated: issueRaw.body.length > 500, state: 'OPEN', labels: [], updatedAt: new Date().toISOString() },
  })
  const slotA = { status: 'granted', slotId: 'selftest-slot-a', issueKey: formalFixture.taskA.issueKey, spaceId: spaceObj.id }
  const createdWt = await prepareIssueWorktree({ space: spaceObj, intake: takenA.record, slot: slotA, store: worktreeStore, intakeStore, env: fEnv })
  assert.equal(createdWt.created, true)
  assert.equal(createdWt.prepared, true)
  assert.equal(createdWt.record.spaceId, spaceObj.id)
  assert.equal(createdWt.record.repoKey, refA.repoKey)
  assert.equal(createdWt.record.repoIdentity, fs.realpathSync(path.join(repoADir, '.git')))
  assert.equal(createdWt.record.branch, formalFixture.taskA.branch)
  assert.equal(createdWt.record.baseCommit, formalFixture.taskA.baseCommit)
  assert.equal(fs.realpathSync(createdWt.record.path), fs.realpathSync(formalFixture.taskA.expectedWorktreePath))
  for (const name of ['normalize.mjs', 'normalize.test.mjs']) {
    const dst = path.join(createdWt.record.path, name)
    fs.copyFileSync(path.join(formalFixture.taskA.seedDir, name), dst)
    assert.equal(sha256File(dst), formalFixture.taskA.seedDigests[name])
  }
  execFileSync('git', ['-C', createdWt.record.path, 'add', 'normalize.mjs', 'normalize.test.mjs'], { env: fEnv, stdio: 'pipe' })
  execFileSync('git', ['-C', createdWt.record.path, 'commit', '-m', 'chore(selftest): import seed'], { env: fEnv, stdio: 'pipe' })
  const formalCand = execFileSync('git', ['-C', createdWt.record.path, 'rev-parse', 'HEAD'], { env: fEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  assert.notEqual(formalCand, formalFixture.taskA.baseCommit)
  const formalDefect = verifyInitialCandidateDefect(createdWt.record.path)
  assert.equal(formalDefect.baselineTestsPassed, true)
  assert.equal(formalDefect.defectReproduced, true)
  const reusedWt = await prepareIssueWorktree({ space: spaceObj, intake: takenA.record, slot: slotA, store: worktreeStore, intakeStore, env: fEnv })
  assert.equal(reusedWt.created, false)
  assert.equal(reusedWt.prepared, true)
  assert.equal(reusedWt.record.id, createdWt.record.id)
  const headCheck = await inspectWorktree({ worktreePath: reusedWt.record.path, branch: reusedWt.record.branch, candidate: formalCand })
  assert.equal(headCheck.ok, true)
  assert.equal(headCheck.head, formalCand)

  // Confirm unregistered pre-created directory is still rejected by production WORKTREE_PATH_EXISTS.
  const blockedFixture = await createRepairLiveFixture({ outDir: path.join(tempRoot, 'blocked-trial') })
  fs.mkdirSync(blockedFixture.taskA.expectedWorktreePath, { recursive: true })
  const bHive = openHiveStore(path.join(blockedFixture.stateDir, 'spaces.json'))
  const bIntake = openIntakeStore(path.join(blockedFixture.stateDir, 'intakes.json'))
  const bWt = openWorktreeStore(path.join(blockedFixture.stateDir, 'worktrees.json'))
  const bSpaceInit = bHive.createSpace({ name: 'Blocked', multiRepoMode: true })
  const bCoord = blockedFixture.checkouts['fixture-org/coord']
  const bRepoA = blockedFixture.checkouts['fixture-org/repo-a']
  const bEnv = { ...fEnv, HIVE_H217_GH_STORE: blockedFixture.ghStorePath, HIVE_H217_GH_LOG: blockedFixture.ghLogPath, HIVE_H217_GIT_LOG: blockedFixture.gitLogPath, HIVE_H217_BARE_MAP: JSON.stringify(blockedFixture.bareRepos), HIVE_H217_GH_PROFILES: JSON.stringify(blockedFixture.ghProfiles) }
  bHive.enableMultiRepo({ spaceId: bSpaceInit.id, workspace: { id: 'ws-b-coord', path: bCoord, title: 'coord' }, repoFacts: { ...(await inspectRepository(bCoord, { env: bEnv })), devBranch: await validateDevBranch(bCoord, 'dev') } })
  const bSpace = bHive.bindWorkspace({ spaceId: bSpaceInit.id, workspace: { id: 'ws-b-repo-a', path: bRepoA, title: 'repo-a' }, repoFacts: { ...(await inspectRepository(bRepoA, { env: bEnv })), devBranch: await validateDevBranch(bRepoA, 'dev') } })
  const bIssue = JSON.parse(fs.readFileSync(blockedFixture.ghStorePath, 'utf8')).issues['fixture-org/repo-a#1']
  const bTaken = bIntake.takeOver({
    space: bSpace, ref: refA, sessionId: 'sess-blocked-mgr', startRequested: true, claimMainSession: false,
    issue: { url: bIssue.html_url, title: bIssue.title, body: bIssue.body, bodyExcerpt: bIssue.body.slice(0, 500), bodyTruncated: bIssue.body.length > 500, state: 'OPEN', labels: [], updatedAt: new Date().toISOString() },
  })
  await assert.rejects(
    () => prepareIssueWorktree({ space: bSpace, intake: bTaken.record, slot: { status: 'granted', slotId: 'blocked-slot-a', issueKey: blockedFixture.taskA.issueKey, spaceId: bSpace.id }, store: bWt, intakeStore: bIntake, env: bEnv }),
    error => error?.code === 'WORKTREE_PATH_EXISTS',
  )

  // Verifier matrix: only genuine A -> B -> A same-session repair passes.
  const pass = verifyRepairLiveEvidence(buildSyntheticBundle(manifest, { mode: 'pass' }))
  assert.equal(pass.ok, true, JSON.stringify(pass))
  const instruction = analyzeUserInstruction(TAKEOVER_TEXT)
  assert.equal(instruction.kind, 'takeover')
  assert.equal(instruction.startRequested, true)
  assert.equal(instruction.scope.mode, 'only')
  assert.deepEqual(instruction.scope.references.map(r => r.key), ['github.com/fixture-org/repo-a#1', 'github.com/fixture-org/repo-a#2'])
  assert.equal(pass.outcome, 'same-session-aba-verified')
  assert.equal(pass.unsafeSwitchFallbackObserved, false)
  const unverifiedReply = buildSyntheticBundle(manifest, { mode: 'pass' })
  const extra = structuredClone(unverifiedReply.nativeEvents[0])
  extra.seq = 99
  extra.data.source.rpcId = 'hive:reply:unverified'
  unverifiedReply.nativeEvents.push(extra)
  assert.equal(verifyRepairLiveEvidence(unverifiedReply).checks.singleInitialHandoff, false)

  const fallback = verifyRepairLiveEvidence(buildSyntheticBundle(manifest, { mode: 'fallback' }))
  assert.equal(fallback.ok, false)
  assert.equal(fallback.outcome, 'fallback-observed-not-same-session')
  assert.equal(fallback.unsafeSwitchFallbackObserved, true)
  assert.equal(fallback.checks.sameSessionABARepair, false)

  const round1Pass = verifyRepairLiveEvidence(buildSyntheticBundle(manifest, { mode: 'round1-pass' }))
  assert.equal(round1Pass.ok, false)
  assert.equal(round1Pass.outcome, 'round1-passed-without-repair')

  const diffB = verifyRepairLiveEvidence(buildSyntheticBundle(manifest, { mode: 'different-b-session' }))
  assert.equal(diffB.ok, false)
  assert.equal(diffB.checks.sameSessionABARepair, false)

  const twoSlots = verifyRepairLiveEvidence(buildSyntheticBundle(manifest, { mode: 'two-slots' }))
  assert.equal(twoSlots.ok, false)
  assert.equal(twoSlots.checks.capacitySingleSlot, false)

  const leak = verifyRepairLiveEvidence(buildSyntheticBundle(manifest, { mode: 'repo-b-leak' }))
  assert.equal(leak.ok, false)
  assert.equal(leak.checks.scopeIsolated, false)

  console.log(JSON.stringify({
    ok: true,
    worktreeFlow: manifest.worktreeFlow,
    seedDigests: manifest.taskA.seedDigests,
    formalWorktree: { created: createdWt.created, reused: !reusedWt.created, candidate: formalCand, headCheck },
    unregisteredRejectedWith: 'WORKTREE_PATH_EXISTS',
    defectCheck: manifest.taskA.defectCheck,
    verifierMatrix: {
      pass: pass.outcome,
      fallback: fallback.outcome,
      round1Pass: round1Pass.outcome,
      diffBSession: diffB.checks.sameSessionABARepair,
      twoSlots: twoSlots.checks.capacitySingleSlot,
      repoBLeak: leak.checks.scopeIsolated,
    },
  }, null, 2))
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
