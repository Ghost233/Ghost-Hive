import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openMergeConflictStore } from '../plugin/dsh-ghost-hive/lib/merge-conflict-store.js'
import { classifyMergeConflictRoute, recordMergeConflict, assertOrdinaryResolution, resubmissionGate, decideMergeConflict, resolveMergeConflict, deliverConflictNotices } from '../plugin/dsh-ghost-hive/lib/merge-conflict.js'

const execFileAsync = promisify(execFile)

const codeIs = code => error => error?.code === code

function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-merge-conflict-test-')) }

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

const git2 = git

function makeSpace({ withOwner = true } = {}) {
  return {
    id: 'space-1',
    name: '测试空间',
    multiRepoMode: true,
    coordinationRepo: {
      workspaceId: 'ws-main', workspacePath: '/tmp/ws-main', repoName: 'service', displayName: 'service',
      remote: { name: 'origin', url: 'https://github.com/acme/service.git', host: 'github.com', owner: 'acme', repo: 'service' },
      owner: withOwner ? { id: 'owner-1', displayName: 'service 负责人', sessionId: 'session-owner-1' } : { id: 'owner-1', displayName: 'service 负责人', sessionId: null },
    },
    businessRepos: [{
      workspaceId: 'ws-lib', workspacePath: '/tmp/ws-lib', repoName: 'lib', displayName: 'lib',
      remote: { name: 'origin', url: 'https://github.com/acme/lib.git', host: 'github.com', owner: 'acme', repo: 'lib' },
      owner: { id: 'owner-2', displayName: 'lib 负责人', sessionId: 'session-owner-2' },
    }],
  }
}

const intake = { repoKey: 'github.com/acme/service', issueKey: 'github.com/acme/service#22', number: 22 }
const execution = { id: 'exec-1', originalSessionId: 'session-executor-22', sessionId: 'session-executor-22', sessions: [{ sessionId: 'session-executor-22' }], worktreePath: '/tmp/wt-22', branch: 'issue/22-dev', baseCommit: 'f'.repeat(40) }
const iteration = { id: 'iter-1' }
const prRecord = { id: 'pr-1', candidateCommit: 'a'.repeat(40), pr: { number: 220, url: 'https://github.com/acme/service/pull/220' } }
const priorMerged = [{ id: 'm-21', issueKey: 'github.com/acme/service#21', repoKey: 'github.com/acme/service', merge: { commit: 'e'.repeat(40) }, checks: { affectedFiles: ['src/shared.js'] } }]

test('store registers one open conflict per refused attempt and fails closed on corrupt data', () => {
  const dir = tmpdir()
  const store = openMergeConflictStore(path.join(dir, 'conflicts.json'))
  const input = {
    spaceId: 'space-1', issueKey: intake.issueKey, repoKey: intake.repoKey, iterationId: 'iter-1',
    executionPrId: 'pr-1', executionId: 'exec-1', candidateCommit: prRecord.candidateCommit,
    status: 'routed',
    route: { kind: 'ordinary', targetSessionIds: ['session-executor-22'], targetRepoKeys: [intake.repoKey], decidedBy: null, reason: '普通冲突' },
    conflict: { files: ['src/shared.js'], overlap: [], source: 'trial', at: new Date().toISOString() },
    receipts: { pr: { number: 220, url: 'https://github.com/acme/service/pull/220' }, attempt: null },
    ownership: { repoOwner: { id: 'owner-1', displayName: 'service 负责人', sessionId: 'session-owner-1' }, associatedOwners: [] },
    resolution: null, decisions: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }
  const first = store.register(input)
  assert.equal(first.created, true)
  const again = store.register(input)
  assert.equal(again.created, false)
  assert.equal(again.record.id, first.record.id)
  assert.equal(store.findOpenByPrCandidate('pr-1', prRecord.candidateCommit).id, first.record.id)
  assert.equal(store.findOpenByExecutionPr('pr-1').id, first.record.id)
  store.update(first.record.id, next => { next.status = 'resolved' })
  assert.equal(store.findOpenByExecutionPr('pr-1'), undefined)
  fs.writeFileSync(path.join(dir, 'conflicts.json'), '{"version":1,"conflicts":[{"id":"x"}]}')
  assert.throws(() => openMergeConflictStore(path.join(dir, 'conflicts.json')), /invalid merge conflict store/)
})

test('route classification: ordinary goes to the later issue executor lineage', () => {
  const decision = classifyMergeConflictRoute({ space: makeSpace(), intake, execution, priorMerged, conflictedFiles: ['src/shared.js'], proposal: null })
  assert.equal(decision.status, 'routed')
  assert.equal(decision.route.kind, 'ordinary')
  assert.deepEqual(decision.route.targetSessionIds, ['session-executor-22'])
  assert.equal(decision.overlap.length, 1)
  assert.deepEqual(decision.overlap[0].files, ['src/shared.js'])
})

test('route classification: repo design goes to that repository owner', () => {
  const decision = classifyMergeConflictRoute({ space: makeSpace(), intake, execution, priorMerged, conflictedFiles: ['docs/DESIGN.md'], proposal: { kind: 'repo-design', reason: '模块契约面 DESIGN.md 争议' } })
  assert.equal(decision.status, 'awaiting-owner')
  assert.equal(decision.route.kind, 'repo-owner')
  assert.deepEqual(decision.route.targetSessionIds, ['session-owner-1'])
  assert.throws(() => classifyMergeConflictRoute({ space: makeSpace(), intake, execution, priorMerged, conflictedFiles: ['x'], proposal: { kind: 'repo-design' } }), /必须写明/)
})

test('route classification: cross-repo coordinates only trust-associated bound repo owners', () => {
  const decision = classifyMergeConflictRoute({
    space: makeSpace(), intake, execution, priorMerged, conflictedFiles: ['contracts/api.yaml'],
    proposal: { kind: 'cross-repo', reason: 'service/lib 共享接口契约 contracts/api.yaml 争议', associatedRepoKeys: ['github.com/acme/lib'] },
  })
  assert.equal(decision.status, 'awaiting-owner')
  assert.equal(decision.route.kind, 'cross-repo')
  assert.deepEqual(decision.route.targetSessionIds.sort(), ['session-owner-1', 'session-owner-2'])
  assert.equal(decision.associatedOwners.length, 1)
  assert.throws(() => classifyMergeConflictRoute({
    space: makeSpace(), intake, execution, priorMerged, conflictedFiles: ['contracts/api.yaml'],
    proposal: { kind: 'cross-repo', reason: 'x', associatedRepoKeys: ['github.com/evil/other'] },
  }), /未绑定在本空间内/)
})

test('route classification: product or beyond-authorization only marks pending-decision', () => {
  const decision = classifyMergeConflictRoute({ space: makeSpace(), intake, execution, priorMerged, conflictedFiles: ['PRODUCT.md'], proposal: { kind: 'product', reason: '涉及产品口径变化，超出现有授权' } })
  assert.equal(decision.status, 'pending-decision')
  assert.equal(decision.route.kind, 'user-decision')
  assert.deepEqual(decision.route.targetSessionIds, [])
  assert.throws(() => classifyMergeConflictRoute({ space: makeSpace(), intake, execution, priorMerged, conflictedFiles: ['PRODUCT.md'], proposal: { kind: 'product' } }), /必须写明/)
})

test('record keeps the original receipts and two-repo ownership', () => {
  const dir = tmpdir()
  const store = openMergeConflictStore(path.join(dir, 'conflicts.json'))
  const { record, created } = recordMergeConflict({
    conflictStore: store, space: makeSpace(), intake, execution, iteration, prRecord, priorMerged,
    conflictedFiles: ['src/shared.js'], source: 'trial',
    attemptError: { code: 'CONFLICT_REFUSED', message: '试合并冲突' }, proposal: null, actorSessionId: 'session-main-1',
  })
  assert.equal(created, true)
  assert.equal(record.receipts.pr.number, 220)
  assert.equal(record.receipts.attempt.code, 'CONFLICT_REFUSED')
  assert.equal(record.ownership.repoOwner.sessionId, 'session-owner-1')
  assert.equal(record.decisions[0].by, 'session-main-1')
})

async function seedScene() {
  const dir = tmpdir()
  const repo = path.join(dir, 'repo')
  fs.mkdirSync(repo)
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'hive@example.test'])
  await git(repo, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\n')
  fs.writeFileSync(path.join(repo, 'prior.txt'), 'base\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'base'])
  const base = await git(repo, ['rev-parse', 'HEAD'])
  // Prior issue 21 landed on the integration tip: shared.txt + prior.txt changed.
  fs.writeFileSync(path.join(repo, 'shared.txt'), 'prior work\n')
  fs.writeFileSync(path.join(repo, 'prior.txt'), 'prior only\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'issue 21 merged'])
  const tip = await git(repo, ['rev-parse', 'HEAD'])
  // Later issue 22 candidate conflicts on shared.txt.
  await git(repo, ['checkout', '-b', 'issue/22-dev', base])
  fs.writeFileSync(path.join(repo, 'shared.txt'), 'mine\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'issue 22 candidate'])
  const candidate = await git(repo, ['rev-parse', 'HEAD'])
  return { repo, base, tip, candidate }
}

test('ordinary resolution validates scene, ancestry and prior preservation on real git', async () => {
  const scene = await seedScene()
  const run = (file, args, opts) => execFileAsync(file, args, opts)
  const conflict = {
    id: 'mc-1', candidateCommit: scene.candidate,
    conflict: { files: ['shared.txt'], overlap: [], source: 'trial', at: new Date().toISOString() },
  }
  const executionScene = { worktreePath: scene.repo, branch: 'issue/22-dev', baseCommit: scene.base, id: 'exec-1' }
  const priors = [{ id: 'm-21', issueKey: 'github.com/acme/service#21', merge: { commit: scene.tip }, checks: { affectedFiles: ['shared.txt', 'prior.txt'] } }]
  // Not resolved yet: candidate HEAD still conflicts with the tip.
  await assert.rejects(() => assertOrdinaryResolution({ exec: run, execution: executionScene, conflictRecord: conflict, priorMerged: priors, newCandidateCommit: scene.candidate, tipSha: scene.tip }), /仍冲突/)
  // The executor of issue 22 pulls the integration tip into its own scene and resolves:
  // shared.txt ends up carrying both sides, prior.txt comes from the tip unchanged.
  await assert.rejects(() => git(scene.repo, ['merge', '--no-edit', scene.tip]))
  fs.writeFileSync(path.join(scene.repo, 'shared.txt'), 'prior work\nmine\n')
  await git(scene.repo, ['add', '.'])
  await execFileAsync('git', ['-C', scene.repo, 'commit', '--no-edit', '-m', 'resolve integration conflict'], { maxBuffer: 8 * 1024 * 1024 })
  const resolution = await git(scene.repo, ['rev-parse', 'HEAD'])
  const changedFilesOf = async commit => git2(scene.repo, ['diff', '--name-only', scene.base, commit]).then(out => out === '' ? [] : out.split('\n'))
  const verdict = await assertOrdinaryResolution({ exec: run, execution: executionScene, conflictRecord: conflict, priorMerged: priors, newCandidateCommit: resolution, tipSha: scene.tip, changedFilesOf })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.preservedPrior.length, 1)
  // A resolution not at worktree HEAD is refused.
  await assert.rejects(() => assertOrdinaryResolution({ exec: run, execution: executionScene, conflictRecord: conflict, priorMerged: priors, newCandidateCommit: scene.candidate, tipSha: scene.tip }), /与声明的解决提交/)
  // Affected re-verification of prior work: a failing recorded prior test refuses the resolution.
  await assert.rejects(() => assertOrdinaryResolution({
    exec: run, execution: executionScene, conflictRecord: conflict, priorMerged: priors,
    newCandidateCommit: resolution, tipSha: scene.tip, changedFilesOf,
    priorTests: [{ issueKey: 'github.com/acme/service#21', command: 'grep -q "sentinel-never-present" shared.txt' }],
  }), /PRIOR_RERUN_FAILED|前序成果复验失败/)
  // ...and passes once the prior content is actually present.
  const withRerun = await assertOrdinaryResolution({
    exec: run, execution: executionScene, conflictRecord: conflict, priorMerged: priors,
    newCandidateCommit: resolution, tipSha: scene.tip, changedFilesOf,
    priorTests: [{ issueKey: 'github.com/acme/service#21', command: 'grep -q "prior work" shared.txt' }],
  })
  assert.equal(withRerun.priorRerun.length, 1)
  assert.equal(withRerun.priorRerun[0].exitCode, 0)
  // Failing plaintext rerun does not leak command or stderr and never invokes host exec('/bin/sh').
  let shellCalls = 0
  const noShellExec = async (file, args, opts) => {
    if (file === '/bin/sh') shellCalls += 1
    return execFileAsync(file, args, opts)
  }
  await assert.rejects(
    () => assertOrdinaryResolution({
      exec: noShellExec, execution: executionScene, conflictRecord: conflict, priorMerged: priors,
      newCandidateCommit: resolution, tipSha: scene.tip, changedFilesOf,
      priorTests: [{ issueKey: 'github.com/acme/service#21', command: 'echo SECRET_MC_STDERR_92 >&2; exit 7 # SECRET_MC_CMD_92' }],
    }),
    error => error?.code === 'PRIOR_RERUN_FAILED'
      && String(error.message).includes('退出码 7')
      && !String(error.message).includes('SECRET_MC_STDERR_92')
      && !String(error.message).includes('SECRET_MC_CMD_92'),
  )
  assert.equal(shellCalls, 0)
  // Untrimmed raw command keeps trailing space after backslash (exit 0 vs syntax error exit 2 if trimmed).
  const untrimmed = await assertOrdinaryResolution({
    exec: noShellExec, execution: executionScene, conflictRecord: conflict, priorMerged: priors,
    newCandidateCommit: resolution, tipSha: scene.tip, changedFilesOf,
    priorTests: [{ issueKey: 'github.com/acme/service#21', command: 'test " " = \\ ' }],
  })
  assert.equal(untrimmed.priorRerun.length, 1)
  assert.equal(untrimmed.priorRerun[0].exitCode, 0)
  assert.equal(shellCalls, 0)
  // Aborted signal cancels isolated rerun cleanly.
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => assertOrdinaryResolution({
      exec: noShellExec, execution: executionScene, conflictRecord: conflict, priorMerged: priors,
      newCandidateCommit: resolution, tipSha: scene.tip, changedFilesOf,
      signal: controller.signal,
      priorTests: [{ issueKey: 'github.com/acme/service#21', command: 'grep -q "prior work" shared.txt' }],
    }),
    error => error?.code === 'PRIOR_RERUN_FAILED'
      && String(error.message).includes('TEST_RERUN_ABORTED'),
  )
  assert.equal(shellCalls, 0)
})

test('resubmission gate: old failures, SHA mismatch and missing evidence never queue', () => {
  const dir = tmpdir()
  const store = openMergeConflictStore(path.join(dir, 'conflicts.json'))
  const reviewPass = candidate => ({ status: 'passed', reverification: null, rounds: [{ verdict: 'pass', candidateCommit: candidate }] })
  const resolutionCommit = 'b'.repeat(40)
  // No conflict recorded but review missing: not queued.
  assert.equal(resubmissionGate({ conflictStore: store, review: null, executionPrId: 'pr-1', candidateCommit: resolutionCommit }).queued, false)
  // Open conflict without resolution: not queued.
  recordMergeConflict({ conflictStore: store, space: makeSpace(), intake, execution, iteration, prRecord, priorMerged, conflictedFiles: ['src/shared.js'], source: 'trial' })
  assert.equal(resubmissionGate({ conflictStore: store, review: reviewPass(resolutionCommit), executionPrId: 'pr-1', candidateCommit: resolutionCommit }).queued, false)
  // Resolve the conflict; review on a different SHA: still not queued.
  const open = store.findOpenByExecutionPr('pr-1')
  store.update(open.id, next => {
    next.status = 'resolved'
    next.resolution = { commit: resolutionCommit, worktreePath: '/tmp/wt-22', bySessionId: 'session-executor-22', preservedPrior: [], trialMerge: { ok: true, tip: 'e'.repeat(40) }, at: new Date().toISOString(), note: '' }
  })
  assert.equal(resubmissionGate({ conflictStore: store, review: reviewPass('c'.repeat(40)), executionPrId: 'pr-1', candidateCommit: resolutionCommit }).queued, false)
  // Same SHA + pass: queued.
  assert.equal(resubmissionGate({ conflictStore: store, review: reviewPass(resolutionCommit), executionPrId: 'pr-1', candidateCommit: resolutionCommit }).queued, true)
  // Pending-decision (product) blocks even with matching evidence.
  const dir2 = tmpdir()
  const store2 = openMergeConflictStore(path.join(dir2, 'conflicts.json'))
  recordMergeConflict({ conflictStore: store2, space: makeSpace(), intake, execution, iteration, prRecord, priorMerged, conflictedFiles: ['PRODUCT.md'], source: 'trial', proposal: { kind: 'product', reason: '产品口径变化' } })
  const gate = resubmissionGate({ conflictStore: store2, review: reviewPass(prRecord.candidateCommit), executionPrId: 'pr-1', candidateCommit: prRecord.candidateCommit })
  assert.equal(gate.queued, false)
  assert.match(gate.reason, /待决/)
})

test('cross-repo without an explicit association is pending verification with the own owner only, never a broadcast', () => {
  const decision = classifyMergeConflictRoute({
    space: makeSpace(), intake, execution, priorMerged, conflictedFiles: ['contracts/api.yaml'],
    proposal: { kind: 'cross-repo', reason: '接口契约争议' },
  })
  assert.equal(decision.status, 'awaiting-owner')
  assert.deepEqual(decision.route.targetSessionIds, ['session-owner-1'])
  assert.match(decision.route.reason, /待核实/)
  assert.equal(decision.associatedOwners.length, 0)
  const store = openMergeConflictStore(path.join(tmpdir(), 'conflicts.json'))
  const { record } = recordMergeConflict({
    conflictStore: store, space: makeSpace(), intake: { ...intake, mainSessionId: 'session-main-1' },
    execution, iteration, prRecord, priorMerged, conflictedFiles: ['contracts/api.yaml'], source: 'trial',
    proposal: { kind: 'cross-repo', reason: '接口契约争议' },
  })
  assert.throws(() => resolveMergeConflict({
    conflictStore: store, conflictId: record.id, bySessionId: record.mainSessionId,
    verification: { ok: true, commit: 'b'.repeat(40) },
  }), /先核实关联仓库/)
})

test('executor lineage without sessions cannot take the ordinary route', () => {
  assert.throws(() => classifyMergeConflictRoute({ space: makeSpace(), intake, execution: { id: 'x' }, priorMerged, conflictedFiles: ['a'], proposal: null }), /没有登记当前执行会话/)
})

test('decisions and resolutions only accept registered actors; delivery is idempotent and honest', async () => {
  const dir = tmpdir()
  const store = openMergeConflictStore(path.join(dir, 'conflicts.json'))
  const { record } = recordMergeConflict({
    conflictStore: store, space: makeSpace(), intake, execution, iteration, prRecord, priorMerged,
    conflictedFiles: ['src/shared.js'], source: 'trial', actorSessionId: 'session-main-1',
  })
  // ordinary route: only the current executor may record the resolution, and only with real verification
  assert.throws(() => resolveMergeConflict({ conflictStore: store, conflictId: record.id, bySessionId: 'session-main-1', verification: { ok: true, commit: 'b'.repeat(40) } }), codeIs('RESOLUTION_ACTOR_INVALID'))
  assert.throws(() => resolveMergeConflict({
    conflictStore: store, conflictId: record.id, bySessionId: 'session-executor-22',
    verification: { ok: false },
  }), codeIs('VERIFICATION_REQUIRED'))
  await resolveMergeConflict({
    conflictStore: store, conflictId: record.id, bySessionId: 'session-executor-22',
    verification: { ok: true, commit: 'b'.repeat(40), worktreePath: '/tmp/wt-22', preservedPrior: [], priorRerun: [], trialMerge: { ok: true, tip: 'e'.repeat(40) } },
  })
  assert.equal(store.findById(record.id).status, 'resolved')
  // a different commit C cannot re-resolve or pass with stale actors
  const sends = []
  const accept = (sessionId, notice) => { sends.push({ sessionId, notice }); return { accepted: true, at: new Date().toISOString() } }
  const first = await deliverConflictNotices({ conflictStore: store, conflictId: record.id, dispatch: accept })
  assert.equal(first.results.length, 1)
  assert.equal(first.results[0].status, 'sent')
  assert.equal(first.results[0].receipt.accepted, true)
  const second = await deliverConflictNotices({ conflictStore: store, conflictId: record.id, dispatch: accept })
  assert.equal(second.results[0].deduplicated, true)
  assert.equal(sends.length, 1)
  // a truthy but unstructured return value is NOT a receipt: stays pending
  const store3Dir = tmpdir()
  const store3 = openMergeConflictStore(path.join(store3Dir, 'conflicts.json'))
  const rec3 = recordMergeConflict({ conflictStore: store3, space: makeSpace(), intake, execution, iteration, prRecord, priorMerged, conflictedFiles: ['src/shared.js'], source: 'trial' })
  const unstructured = await deliverConflictNotices({ conflictStore: store3, conflictId: rec3.record.id, dispatch: () => 'truthy-string' })
  assert.equal(unstructured.results[0].status, 'pending')
  assert.equal(unstructured.results[0].receipt, null)
  // After an uncertain send, a matching read-only receipt can settle it without any second send.
  let repeatSends = 0
  const mismatched = await deliverConflictNotices({
    conflictStore: store3, conflictId: rec3.record.id,
    dispatch: () => { repeatSends += 1 },
    probe: () => ({ accepted: true, requestId: 'unrelated-message' }),
  })
  assert.equal(mismatched.results[0].status, 'pending')
  let probed = false
  const recovered = await deliverConflictNotices({
    conflictStore: openMergeConflictStore(path.join(store3Dir, 'conflicts.json')), conflictId: rec3.record.id,
    dispatch: () => { repeatSends += 1 },
    probe: (_sessionId, { requestId }) => { probed = true; return { accepted: true, requestId } },
  })
  assert.equal(probed, true)
  assert.equal(repeatSends, 0)
  assert.equal(recovered.results[0].status, 'sent')
  assert.equal(recovered.results[0].receipt.confirmedByProbe, true)
  // concurrency: the same (conflict, target) sends exactly once
  const store4 = openMergeConflictStore(path.join(tmpdir(), 'conflicts.json'))
  const rec4 = recordMergeConflict({ conflictStore: store4, space: makeSpace(), intake, execution, iteration, prRecord, priorMerged, conflictedFiles: ['src/shared.js'], source: 'trial' })
  let sends4 = 0
  const [ra, rb] = await Promise.all([
    deliverConflictNotices({ conflictStore: store4, conflictId: rec4.record.id, dispatch: async () => { sends4 += 1; await new Promise(resolve => setTimeout(resolve, 20)); return { accepted: true } } }),
    deliverConflictNotices({ conflictStore: store4, conflictId: rec4.record.id, dispatch: async () => { sends4 += 1; return { accepted: true } } }),
  ])
  assert.equal(sends4, 1)
  assert.ok(ra.results[0].status === 'sent' || rb.results[0].status === 'sent')
  // without a dispatch nothing is claimed as sent
  const dir2 = tmpdir()
  const store2 = openMergeConflictStore(path.join(dir2, 'conflicts.json'))
  const rec2 = recordMergeConflict({ conflictStore: store2, space: makeSpace(), intake, execution, iteration, prRecord, priorMerged, conflictedFiles: ['src/shared.js'], source: 'trial' })
  const pendingOnly = await deliverConflictNotices({ conflictStore: store2, conflictId: rec2.record.id })
  assert.equal(pendingOnly.results[0].status, 'pending')
})

test('resubmissionGate: resolved blocks independent C; stale target blocks; closed releases', () => {
  const dir = tmpdir()
  const store = openMergeConflictStore(path.join(dir, 'conflicts.json'))
  const reviewPass = candidate => ({ status: 'passed', reverification: null, rounds: [{ verdict: 'pass', candidateCommit: candidate }] })
  const resolutionCommit = 'b'.repeat(40)
  recordMergeConflict({ conflictStore: store, space: makeSpace(), intake, execution, iteration, prRecord, priorMerged, conflictedFiles: ['src/shared.js'], source: 'trial' })
  const open = store.findLatestByExecution('exec-1')
  resolveMergeConflict({
    conflictStore: store, conflictId: open.id, bySessionId: 'session-executor-22',
    verification: { ok: true, commit: resolutionCommit, worktreePath: '/tmp/wt-22', preservedPrior: [], priorRerun: [], trialMerge: { ok: true, tip: 'e'.repeat(40) } },
  })
  // independent C with its own passing review: blocked
  const cGate = resubmissionGate({ conflictStore: store, review: reviewPass('c'.repeat(40)), executionPrId: 'pr-1', executionId: 'exec-1', candidateCommit: 'c'.repeat(40), currentTip: 'e'.repeat(40) })
  assert.equal(cGate.queued, false)
  assert.match(cGate.reason, /没有对应的已核验解决证据/)
  // resolution SHA with stale recorded tip: blocked
  const staleGate = resubmissionGate({ conflictStore: store, review: reviewPass(resolutionCommit), executionPrId: 'pr-1', executionId: 'exec-1', candidateCommit: resolutionCommit, currentTip: 'f'.repeat(40) })
  assert.equal(staleGate.queued, false)
  assert.match(staleGate.reason, /目标 tip 已前进/)
  // matching SHA + tip + review: queued
  const okGate = resubmissionGate({ conflictStore: store, review: reviewPass(resolutionCommit), executionPrId: 'pr-1', executionId: 'exec-1', candidateCommit: resolutionCommit, currentTip: 'e'.repeat(40) })
  assert.equal(okGate.queued, true)
  // archived (closed) releases the chain for later candidates
  store.update(open.id, next => { next.status = 'closed'; next.archived = { mergeId: 'm-x', mergeCommit: 'd'.repeat(40), at: new Date().toISOString() } })
  const afterClose = resubmissionGate({ conflictStore: store, review: reviewPass('c'.repeat(40)), executionPrId: 'pr-1', executionId: 'exec-1', candidateCommit: 'c'.repeat(40), currentTip: 'e'.repeat(40) })
  assert.equal(afterClose.queued, true)
})

test('assertOrdinaryResolution refuses sha256 digest refs in priorTests without invoking shell', async () => {
  const scene = await seedScene()
  await assert.rejects(() => git(scene.repo, ['merge', '--no-edit', scene.tip]))
  fs.writeFileSync(path.join(scene.repo, 'shared.txt'), 'prior work\nmine\n')
  await git(scene.repo, ['add', '.'])
  await execFileAsync('git', ['-C', scene.repo, 'commit', '--no-edit', '-m', 'resolve integration conflict'], { maxBuffer: 8 * 1024 * 1024 })
  const resolution = await git(scene.repo, ['rev-parse', 'HEAD'])
  const changedFilesOf = async commit => git2(scene.repo, ['diff', '--name-only', scene.base, commit]).then(out => out === '' ? [] : out.split('\n'))
  const conflict = {
    id: 'mc-digest', candidateCommit: scene.candidate,
    conflict: { files: ['shared.txt'], overlap: [], source: 'trial', at: new Date().toISOString() },
  }
  const executionScene = { worktreePath: scene.repo, branch: 'issue/22-dev', baseCommit: scene.base, id: 'exec-1' }
  const priors = [{ id: 'm-21', issueKey: 'github.com/acme/service#21', merge: { commit: scene.tip }, checks: { affectedFiles: ['shared.txt', 'prior.txt'] } }]
  const validRef = `sha256:${'a'.repeat(64)}`
  const malformedRef = 'sha256:bad-SECRET_MC_90'
  const upperPrefixRef = `SHA256:${'a'.repeat(64)}`
  const mixedCaseMalformedRef = 'Sha256:bad-SECRET_MC_MIXED'
  const upperHexRef = `sha256:${'A'.repeat(64)}`

  for (const priorTests of [
    [{ issueKey: 'github.com/acme/service#21', command: validRef }],
    [{ issueKey: 'github.com/acme/service#21', command: malformedRef }],
    [{ issueKey: 'github.com/acme/service#21', command: upperPrefixRef }],
    [{ issueKey: 'github.com/acme/service#21', command: mixedCaseMalformedRef }],
    [{ issueKey: 'github.com/acme/service#21', command: upperHexRef }],
    [
      { issueKey: 'github.com/acme/service#20', command: 'grep -q "prior work" shared.txt' },
      { issueKey: 'github.com/acme/service#21', command: validRef },
    ],
  ]) {
    let shellCalls = 0
    const run = async (file, args, opts) => {
      if (file === '/bin/sh') shellCalls += 1
      return execFileAsync(file, args, opts)
    }
    await assert.rejects(
      () => assertOrdinaryResolution({
        exec: run, execution: executionScene, conflictRecord: conflict, priorMerged: priors,
        newCandidateCommit: resolution, tipSha: scene.tip, changedFilesOf, priorTests,
      }),
      error => error?.code === 'PRIOR_TEST_UNRESOLVED'
        && !String(error.message).includes('SECRET_MC_90')
        && !String(error.message).includes('SECRET_MC_MIXED')
        && !String(error.message).includes('SHA256:')
        && !String(error.message).includes('A'.repeat(16)),
    )
    assert.equal(shellCalls, 0)
  }
})
