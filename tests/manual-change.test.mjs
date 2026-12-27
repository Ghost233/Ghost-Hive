import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { startIndependentReview, submitReviewRound, requestExecutorFix, resubmitForReview, acknowledgeManualChanges, reviewMergeGate, reviewEvidenceGate } from '../plugin/dsh-ghost-hive/lib/review.js'
import { inspectSceneDrift, planReverification, pausedManualChange } from '../plugin/dsh-ghost-hive/lib/manual-change.js'

const execFileAsync = promisify(execFile)
const BRANCH = 'issue/36-review'

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

function makeSpace(worktreePath) {
  return {
    id: 'space-1',
    name: 'Alpha 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1',
      workspacePath: worktreePath,
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
    },
  }
}

function makeIntake() {
  return {
    id: 'intake-1',
    spaceId: 'space-1',
    spaceName: 'Alpha 单仓空间',
    mainSessionId: 'session-main-1',
    repoKey: 'github.com/acme-org/service',
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number: 36,
    url: 'https://github.com/acme-org/service/issues/36',
    title: 'T30 independent review and fix re-review',
    issueState: 'OPEN',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T10:00:00.000Z', sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-21T10:00:01.000Z', sessionId: 'session-main-1', model: null },
    activity: [],
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:00:01.000Z',
  }
}

function makeSlot(intake) {
  return { slotId: 'slot-1', status: 'granted', spaceId: intake.spaceId, issueKey: intake.repoKey + '#' + intake.number }
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ' 已对照原需求与候选提交核对。' }]))
}

async function commitFile(worktree, name, content, message, options = {}) {
  const author = options.author ?? null
  fs.writeFileSync(path.join(worktree, name), content)
  await git(worktree, ['add', name])
  if (author) {
    await execFileAsync('git', ['-C', worktree, '-c', 'user.name=' + author.name, '-c', 'user.email=' + author.email, 'commit', '-m', message], { maxBuffer: 8 * 1024 * 1024 })
  } else {
    await git(worktree, ['commit', '-m', message])
  }
  return git(worktree, ['rev-parse', 'HEAD'])
}

function makeSessionController() {
  return {
    async list() {
      return { items: [
        { sessionId: 'session-executor', parentSessionId: undefined },
        { sessionId: 'session-reviewer', parentSessionId: undefined },
      ] }
    },
  }
}

const BOUND_REMOTE = { host: 'github.com', owner: 'acme-org', repo: 'service' }
const IDENTITY_URL = 'git://github.com/acme-org/service.git'

// 生产代码真实核对生效地址；夹具只注入最终实际 Git 查询：把发往 origin 的
// ls-remote 转到本地裸仓并计数，其余命令原样执行。
async function bindOriginWithInjectedRead(scene, remoteBare) {
  const counter = { lsRemoteToOrigin: 0 }
  const exec = async (file, args, options) => {
    if (file === 'git' && args.includes('ls-remote')) {
      const index = args.indexOf('ls-remote')
      if (args[index + 1] === 'origin') {
        counter.lsRemoteToOrigin += 1
        return execFileAsync('git', [...args.slice(0, index + 1), remoteBare, ...args.slice(index + 2)], options)
      }
    }
    return execFileAsync(file, args, options)
  }
  await git(scene.repo, ['remote', 'add', 'origin', IDENTITY_URL])
  await git(scene.worktree, ['push', remoteBare, BRANCH])
  const head = await git(scene.worktree, ['rev-parse', 'HEAD'])
  await git(scene.worktree, ['config', `branch.${BRANCH}.remote`, 'origin'])
  await git(scene.worktree, ['config', `branch.${BRANCH}.merge`, `refs/heads/${BRANCH}`])
  await git(scene.worktree, ['update-ref', `refs/remotes/origin/${BRANCH}`, head])
  return { exec, counter }
}
async function makeScene(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-manual-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, 'checkout')
  fs.mkdirSync(repo)
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'hive@example.test'])
  await git(repo, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), '# manual-change fixture\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'initial'])
  await git(repo, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(repo, 'dev.txt'), 'dev base\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'dev base'])
  const worktree = path.join(root, 'worktree')
  await git(repo, ['worktree', 'add', '-b', BRANCH, worktree, 'dev'])
  const base = await git(worktree, ['rev-parse', 'HEAD'])

  const space = makeSpace(worktree)
  const intake = makeIntake()
  const executionStore = openExecutionStore(path.join(root, 'state', 'executions.json'))
  const acquired = executionStore.acquireSeat({ space, intake, slot: makeSlot(intake) })
  const executionId = acquired.record.id
  executionStore.update(executionId, next => {
    next.worktreeId = 'worktree-1'
    next.worktreePath = worktree
    next.branch = BRANCH
    next.baseCommit = base
    next.status = 'settled'
    next.sessionId = 'session-executor'
    next.originalSessionId = 'session-executor'
    next.sessions = [{ sessionId: 'session-executor', openedAt: '2026-12-21T10:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-21T10:01:01.000Z', workspaceId: 'ws-1' }]
  })
  executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })

  const reviewStore = openReviewStore(path.join(root, 'state', 'reviews.json'))
  const reviewer = { sessionId: 'session-reviewer' }
  const sessionController = makeSessionController()
  const requirements = {
    source: 'https://github.com/acme-org/service/issues/36',
    title: 'T30 independent review and fix re-review',
    body: '初审通过即放行；未通过不得合入；初审后最多三轮修复复审；外部技能可选；独立审查能定位擅加限制、需求遗漏、无效测试与回归。',
  }
  let seq = 100
  const scene = {
    root, repo, worktree, base, space, intake, executionId, executionStore, reviewStore, reviewer, requirements, sessionController,
    async head() { return git(worktree, ['rev-parse', 'HEAD']) },
    async nativeRun(extra = {}) {
      seq += 1
      const head = await this.head()
      return { sessionId: 'session-executor', seq, command: 'node --test', exitCode: 0, cwd: fs.realpathSync(worktree), head, headBefore: head, statusBefore: '', ...extra }
    },
    async start(extra = {}) {
      return startIndependentReview({
        space, intake, executionStore, reviewStore, sessionController, executionId,
        reviewer, requirements, ...extra,
      })
    },
    async submit(reviewId, extra = {}) {
      const tests = extra.tests ?? [{ command: 'node --test' }]
      const nativeTestRuns = 'nativeTestRuns' in extra ? extra.nativeTestRuns : (tests.length > 0 ? [await this.nativeRun({ command: tests[0].command })] : [])
      const rest = { ...extra }
      delete rest.tests
      delete rest.nativeTestRuns
      return submitReviewRound({
        reviewStore, reviewId, reviewerSessionId: reviewer.sessionId,
        axes: completedAxes(), findings: [], tests, nativeTestRuns, ...rest,
      })
    },
    async failingRound(reviewId, summary, extra = {}) {
      const tests = extra.tests ?? [{ command: 'node --test' }]
      const nativeTestRuns = extra.nativeTestRuns ?? (tests.length > 0 ? [await this.nativeRun({ command: tests[0].command, exitCode: 1 })] : [])
      const rest = { ...extra }
      delete rest.tests
      delete rest.nativeTestRuns
      return this.submit(reviewId, {
        findings: [{ category: 'requirement-omission', summary, evidence: '对照工单验收项，候选未覆盖。', location: 'feature.js:1' }],
        tests, nativeTestRuns, ...rest,
      })
    },
    async deliverFix(reviewId, extra = {}) {
      const deliveryId = extra.deliveryId ?? 'fix-delivery-1'
      const rest = { ...extra }
      delete rest.deliveryId
      return requestExecutorFix({
        reviewStore, reviewId, deliveryId,
        deliver: async ({ sessionId }) => ({ sessionId, outcome: 'accepted' }), ...rest,
      })
    },
    async acknowledge(reviewId, extra = {}) {
      return acknowledgeManualChanges({ reviewStore, reviewId, ...extra })
    },
    record(reviewId) { return reviewStore.getById(reviewId) },
  }
  return scene
}
test('a committed manual advance during review is preserved, rebound and re-scoped by impact', async (t) => {
  const scene = await makeScene(t)
  const first = await commitFile(scene.worktree, 'feature.js', 'export const value = 0\n', 'feat: candidate')
  const started = await scene.start()
  const failed = await scene.failingRound(started.record.id, '缺少失败路径')
  assert.equal(failed.record.status, 'fix-requested')
  assert.equal(failed.record.currentCandidate.commit, first)

  // User saves a manual commit on the execution branch while the fix is pending.
  // Same Git author as the fixture on purpose: authorship must not attribute the change.
  const manual = await commitFile(scene.worktree, 'feature.js', 'export const value = 1\nexport function onFailure() { return null }\n', 'manual tweak while fixing', { author: { name: 'Hive Test', email: 'hive@example.test' } })

  // The manual advance is observed and preserved with its re-verification scope;
  // the candidate itself moves only through the repair re-review.
  const rebound = await scene.acknowledge(started.record.id)
  assert.equal(rebound.preserved, true)
  assert.equal(rebound.record.currentCandidate.commit, first)
  assert.equal(rebound.record.status, 'fix-requested')
  const entry = rebound.record.manualChanges.at(-1)
  assert.equal(entry.kind, 'committed')
  assert.equal(entry.effect, 'preserved-pending')
  assert.equal(entry.fromCommit, first)
  assert.equal(entry.toCommit, null)
  assert.deepEqual(entry.files, ['feature.js'])
  assert.equal(entry.baseIntact, true)
  assert.equal(pausedManualChange(rebound.record), null)
  assert.equal(entry.scope.staleTests.length, 1)
  assert.equal(entry.scope.staleTests[0].head, first)
  assert.deepEqual(entry.scope.touchedFindings.map(item => item.findingId), ['finding-1-1'])

  // The manual work is untouched: same commit, same content.
  assert.equal(await scene.head(), manual)
  assert.match(fs.readFileSync(path.join(scene.worktree, 'feature.js'), 'utf8'), /onFailure/)

  // Deliver the fix for the failed round, resubmit and pass at the new candidate.
  await scene.deliverFix(started.record.id)
  const resubmitted = await resubmitForReview({ reviewStore: scene.reviewStore, reviewId: started.record.id })
  assert.equal(resubmitted.candidateCommit, manual)
  const advance = scene.record(started.record.id).manualChanges.at(-1)
  assert.equal(advance.kind, 'committed')
  assert.equal(advance.effect, 'round-advance')
  assert.equal(advance.toCommit, manual)
  const passed = await scene.submit(started.record.id)
  assert.equal(passed.round.verdict, 'pass')
  assert.equal(passed.round.candidateCommit, manual)
  assert.equal(passed.record.status, 'passed')
})

test('uncommitted manual edits are preserved as-is and never become candidate evidence', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  fs.writeFileSync(path.join(scene.worktree, 'notes.md'), 'user scratch\n')
  fs.writeFileSync(path.join(scene.worktree, 'feature.js'), 'export const value = 2\n')

  const ack = await scene.acknowledge(started.record.id)
  assert.equal(ack.preserved, true)
  assert.equal(ack.record.currentCandidate.commit, await git(scene.worktree, ['rev-parse', 'HEAD']))
  const entry = ack.record.manualChanges.at(-1)
  assert.equal(entry.kind, 'uncommitted')
  assert.equal(entry.effect, 'preserved-pending')
  assert.deepEqual(entry.files.sort(), ['feature.js', 'notes.md'])

  // Nothing was reset or committed; the files stay exactly as the user left them.
  assert.equal(fs.readFileSync(path.join(scene.worktree, 'notes.md'), 'utf8'), 'user scratch\n')
  assert.match(fs.readFileSync(path.join(scene.worktree, 'feature.js'), 'utf8'), /value = 2/)
  assert.notEqual(await git(scene.worktree, ['status', '--porcelain=v1', '--untracked-files=all']), '')

  // The review cannot judge while the tree is dirty (existing evidence rule).
  await assert.rejects(scene.submit(started.record.id), (error) => error.code === 'WORKTREE_DIRTY')
  assert.equal(scene.record(started.record.id).rounds.length, 0)
  // Once the user commits the edit, it is handled as an explainable manual advance.
  await git(scene.worktree, ['add', '.'])
  await git(scene.worktree, ['commit', '-m', 'manual: settle notes'])
  const settled = await scene.acknowledge(started.record.id)
  assert.equal(settled.rebound, true)
  assert.equal(settled.record.currentCandidate.commit, await scene.head())
})

test('a conflicting manual change pauses only this review and resumes after the scene is restored', async (t) => {
  const scene = await makeScene(t)
  const first = await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  await scene.failingRound(started.record.id, '缺少失败路径')

  // User checks out another branch in the execution worktree.
  await git(scene.worktree, ['checkout', '-b', 'side-branch'])
  const drift = await inspectSceneDrift({ worktreePath: scene.worktree, scene: { branch: BRANCH, baseCommit: scene.base, currentCandidateCommit: first } })
  assert.equal(drift.explainable, false)
  assert.ok(drift.conflicts.some(item => /side-branch/.test(item)))

  const ack = await scene.acknowledge(started.record.id, { notify: async () => ({ delivered: true, detail: 'loopback 送达回执' }) })
  assert.equal(ack.paused, true)
  assert.equal(ack.notified, true)
  assert.equal(ack.notification.state, 'delivered')
  const entry = ack.record.manualChanges.at(-1)
  assert.equal(entry.kind, 'conflict')
  assert.equal(entry.effect, 'paused')
  assert.equal(entry.notification.state, 'delivered')
  assert.ok(pausedManualChange(ack.record))

  // Only the affected review operation is paused; no round is judged or resubmitted.
  await assert.rejects(scene.submit(started.record.id), (error) => error.code === 'MANUAL_CHANGE_BLOCKED')
  await scene.deliverFix(started.record.id)
  await assert.rejects(resubmitForReview({ reviewStore: scene.reviewStore, reviewId: started.record.id }), (error) => error.code === 'MANUAL_CHANGE_BLOCKED')
  assert.equal(scene.record(started.record.id).rounds.length, 1)

  // Restore the scene: the pause resolves and the review continues normally.
  await git(scene.worktree, ['checkout', BRANCH])
  const resumed = await scene.acknowledge(started.record.id)
  assert.equal(resumed.resumed, true)
  assert.equal(resumed.record.manualChanges.at(-1).kind, 'resolved')
  assert.equal(pausedManualChange(resumed.record), null)
  // The existing invariant still holds: a repair round needs a new commit.
  const fix = await commitFile(scene.worktree, 'feature.js', 'export const value = 1\nexport function onFailure() { return null }\n', 'fix: add failure path')
  assert.notEqual(fix, first)
  const resubmitted = await resubmitForReview({ reviewStore: scene.reviewStore, reviewId: started.record.id })
  assert.equal(resubmitted.candidateCommit, fix)
  const passed = await scene.submit(started.record.id)
  assert.equal(passed.round.verdict, 'pass')
})

test('a rewritten or rewound candidate pauses the review instead of trusting stale evidence', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  // The branch is rewound to before the candidate (user experiment).
  await git(scene.worktree, ['reset', '--hard', scene.base])
  await commitFile(scene.worktree, 'other.js', 'export const other = 1\n', 'experiment')
  await assert.rejects(scene.submit(started.record.id), (error) => error.code === 'MANUAL_CHANGE_CONFLICT' && /不再是 HEAD 的祖先/.test(error.message))
  const ack = await scene.acknowledge(started.record.id)
  assert.equal(ack.paused, true)
  // 没有真实送达记录时不得声称已通知。
  assert.equal(ack.notified, false)
  assert.equal(ack.notification.state, 'pending')
  assert.ok(ack.record.manualChanges.at(-1).conflicts.length > 0)
  // Hive did not touch the user's experiment; the store keeps the pause as explainable evidence.
  assert.ok(fs.existsSync(path.join(scene.worktree, 'other.js')))
  assert.equal((await git(scene.worktree, ['status', '--porcelain=v1', '--untracked-files=all'])), '')
})
test('a repair round advance records its drift scope even when commits came from the user', async (t) => {
  const scene = await makeScene(t)
  const first = await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  await scene.failingRound(started.record.id, '缺少失败路径')
  await scene.deliverFix(started.record.id)
  // The fix landing on the branch is recorded as a round advance with its scope.
  const fix = await commitFile(scene.worktree, 'feature.js', 'export const value = 1\nexport function onFailure() { return null }\n', 'fix: add failure path')
  const resubmitted = await resubmitForReview({ reviewStore: scene.reviewStore, reviewId: started.record.id })
  assert.equal(resubmitted.candidateCommit, fix)
  assert.notEqual(fix, first)
  const entry = scene.record(started.record.id).manualChanges.at(-1)
  assert.equal(entry.kind, 'committed')
  assert.equal(entry.effect, 'round-advance')
  assert.equal(entry.fromCommit, first)
  assert.equal(entry.toCommit, fix)
  assert.deepEqual(entry.files, ['feature.js'])
  assert.equal(entry.scope.staleTests.length, 1)
  const passed = await scene.submit(started.record.id)
  assert.equal(passed.round.verdict, 'pass')
})

test('remote-saved manual changes are observed read-only and preserved without fetching', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  // One throwaway bare remote stands in for the saved remote state; the origin
  // URL carries the registered identity and the injected exec only replaces the
  // final actual git query (ls-remote to origin), never the verification.
  const remote = path.join(scene.root, 'remote.git')
  await execFileAsync('git', ['init', '--bare', remote], { maxBuffer: 8 * 1024 * 1024 })
  const { exec, counter } = await bindOriginWithInjectedRead(scene, remote)
  const trackingBefore = await git(scene.worktree, ['rev-parse', 'refs/remotes/origin/' + BRANCH])
  // Someone saves another commit on the remote branch from an independent clone.
  const elsewhere = path.join(scene.root, 'elsewhere')
  await execFileAsync('git', ['clone', remote, elsewhere], { maxBuffer: 8 * 1024 * 1024 })
  await git(elsewhere, ['config', 'user.email', 'someone@example.test'])
  await git(elsewhere, ['config', 'user.name', 'Someone Else'])
  await git(elsewhere, ['checkout', '-b', BRANCH, 'origin/' + BRANCH])
  fs.writeFileSync(path.join(elsewhere, 'remote-note.md'), 'saved remotely\n')
  await git(elsewhere, ['add', '.'])
  await git(elsewhere, ['commit', '-m', 'manual: remote note'])
  await git(elsewhere, ['push', 'origin', BRANCH])
  const remoteHead = await git(elsewhere, ['rev-parse', 'HEAD'])

  const drift = await inspectSceneDrift({ worktreePath: scene.worktree, scene: { branch: BRANCH, baseCommit: scene.base, currentCandidateCommit: await scene.head() }, boundRemote: BOUND_REMOTE, exec })
  assert.equal(drift.upstream.remoteVerified, true)
  assert.equal(drift.upstream.remoteChecked, true)
  assert.equal(drift.upstream.remoteMoved, true)
  assert.equal(drift.upstream.remoteHead, remoteHead)
  assert.equal(counter.lsRemoteToOrigin, 1)
  assert.equal(drift.uncommitted.length, 0)
  assert.equal(drift.conflicts.length, 0)

  // Hive neither fetches nor resets: the local tracking ref is untouched.
  assert.equal(await git(scene.worktree, ['rev-parse', 'refs/remotes/origin/' + BRANCH]), trackingBefore)

  const started = await scene.start()
  const ack = await scene.acknowledge(started.record.id, { exec })
  assert.equal(ack.preserved, true)
  assert.equal(counter.lsRemoteToOrigin, 2)
  const entry = ack.record.manualChanges.at(-1)
  assert.equal(entry.kind, 'uncommitted')
  assert.equal(entry.effect, 'preserved-pending')
  assert.equal(entry.upstream.remoteMoved, true)
  assert.equal(entry.upstream.remoteHead, remoteHead)
  assert.equal(entry.toCommit, null)
  assert.equal(ack.record.currentCandidate.commit, await scene.head())
  const passed = await scene.submit(started.record.id)
  assert.equal(passed.round.verdict, 'pass')

  // 替换远端身份后必须零误连、结果待核实：可达的错误远端也不连接。
  await git(scene.worktree, ['remote', 'set-url', 'origin', 'git://evil.example/other/repo.git'])
  const driftUnknown = await inspectSceneDrift({ worktreePath: scene.worktree, scene: { branch: BRANCH, baseCommit: scene.base, currentCandidateCommit: await scene.head() }, boundRemote: BOUND_REMOTE })
  assert.equal(driftUnknown.upstream.remoteVerified, false)
  assert.equal(driftUnknown.upstream.remoteMismatch, true)
  assert.equal(driftUnknown.upstream.remoteChecked, false)
  assert.equal(driftUnknown.upstream.remoteHead, null)
  assert.equal(driftUnknown.upstream.remoteMoved, false)
})

test('rebindCandidate refuses an unacknowledged candidate at the store level', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const manual = await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'manual advance')
  await assert.rejects(
    (async () => scene.reviewStore.rebindCandidate(started.record.id, { candidateCommit: manual }))(),
    (error) => error.code === 'MANUAL_CHANGE_UNACKNOWLEDGED',
  )
})

test('corrupt or unknown manual-change entries fail closed on load', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const file = path.join(scene.root, 'state', 'reviews.json')
  const document = JSON.parse(fs.readFileSync(file, 'utf8'))
  document.reviews[0].manualChanges = [{ id: 'manual-x', at: '2026-12-21T10:00:00.000Z', kind: 'bogus', effect: 'paused' }]
  fs.writeFileSync(file, JSON.stringify(document))
  assert.throws(() => openReviewStore(file), /invalid review store/)
})

test('planReverification splits findings by drifted files and marks foreign-head tests stale', async (t) => {
  const scene = await makeScene(t)
  const oldHead = await commitFile(scene.worktree, 'feature.js', 'export const value = 0\n', 'feat: candidate')
  const started = await scene.start()
  const failed = await scene.failingRound(started.record.id, '缺少失败路径')
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'manual advance')
  await commitFile(scene.worktree, 'other.js', 'export const other = 1\n', 'manual advance two')
  assert.notEqual(await scene.head(), oldHead)
  const drift = await inspectSceneDrift({ worktreePath: scene.worktree, scene: { branch: BRANCH, baseCommit: scene.base, currentCandidateCommit: oldHead } })
  assert.equal(drift.advanced, true)
  assert.equal(drift.manualCommits.length, 2)
  const scope = planReverification({ drift, rounds: failed.record.rounds })
  assert.equal(scope.staleTests.length, 1)
  assert.equal(scope.staleTests[0].head, oldHead)
  assert.deepEqual(scope.touchedFindings.map(item => item.file), ['feature.js'])
})

test('a correct raw URL with the effective read address rewritten to a wrong repo is refused with zero ls-remote', async (t) => {
  const scene = await makeScene(t)
  const head = await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const wrong = path.join(scene.root, 'wrong.git')
  await execFileAsync('git', ['init', '--bare', wrong], { maxBuffer: 8 * 1024 * 1024 })
  // 原始地址是登记身份，但 url 重写把实际读取改到错误仓，且错误仓预置同名分支（活诱捕）。
  await git(scene.repo, ['remote', 'add', 'origin', IDENTITY_URL])
  fs.appendFileSync(path.join(scene.repo, '.git', 'config'), '[url "' + wrong + '"]\n\tinsteadOf = git://github.com/\n')
  await git(scene.worktree, ['push', wrong, BRANCH])
  await git(scene.worktree, ['config', 'branch.' + BRANCH + '.remote', 'origin'])
  await git(scene.worktree, ['config', 'branch.' + BRANCH + '.merge', 'refs/heads/' + BRANCH])
  await git(scene.worktree, ['update-ref', 'refs/remotes/origin/' + BRANCH, head])
  // 真实 exec：生产代码先核生效地址，拒绝后零 ls-remote。
  const drift = await inspectSceneDrift({ worktreePath: scene.worktree, scene: { branch: BRANCH, baseCommit: scene.base, currentCandidateCommit: head }, boundRemote: BOUND_REMOTE })
  assert.equal(drift.upstream.remoteVerified, false)
  assert.equal(drift.upstream.remoteMismatch, true)
  assert.equal(drift.upstream.remoteChecked, false)
  assert.equal(drift.upstream.remoteHead, null)
  assert.equal(drift.upstream.remoteMoved, false)
  // 证明诱捕活着：直接读错误仓能拿到同名分支头。
  const wrongHead = await git(scene.root, ['ls-remote', wrong, 'refs/heads/' + BRANCH])
  assert.match(wrongHead, /^[0-9a-f]{40}\t/)
})

test('reviewEvidenceGate blocks paused, pending-reverification and foreign-candidate consumption with recorded reasons', async (t) => {
  const scene = await makeScene(t)
  const passedCommit = await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const passed = await scene.submit(started.record.id)
  const cleanGate = reviewEvidenceGate(passed.record)
  assert.equal(cleanGate.usable, true)
  // 消费者在另一个候选：候选不一致即阻住。
  const foreign = reviewEvidenceGate(passed.record, { candidate: scene.base })
  assert.equal(foreign.usable, false)
  assert.equal(foreign.candidateMismatch, true)
  assert.match(foreign.reason, /不一致/)

  // 通过后未提交改动：待复验，本地只读复验不放开。
  fs.writeFileSync(path.join(scene.worktree, 'a.md'), 'x\n')
  const ackA = await scene.acknowledge(started.record.id)
  const gateA = reviewEvidenceGate(ackA.record)
  assert.equal(gateA.usable, false)
  assert.match(gateA.reason, /待复验/)
  assert.equal(gateA.localReadOnlyAllowed, false)
  fs.rmSync(path.join(scene.worktree, 'a.md'))
  const clearedA = await scene.acknowledge(started.record.id)
  assert.equal(reviewEvidenceGate(clearedA.record).usable, true)
  assert.equal(passedCommit !== null, true)

  // 远端-only：待复验，只暂停远端递交，本地只读复验仍可进行。
  const sceneB = await makeScene(t)
  await commitFile(sceneB.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const remoteB = path.join(sceneB.root, 'remote.git')
  await execFileAsync('git', ['init', '--bare', remoteB], { maxBuffer: 8 * 1024 * 1024 })
  const injectedB = await bindOriginWithInjectedRead(sceneB, remoteB)
  const startedB = await sceneB.start()
  const passedB = await sceneB.submit(startedB.record.id)
  const elsewhereB = path.join(sceneB.root, 'elsewhere')
  await execFileAsync('git', ['clone', remoteB, elsewhereB], { maxBuffer: 8 * 1024 * 1024 })
  await git(elsewhereB, ['config', 'user.email', 'someone@example.test'])
  await git(elsewhereB, ['config', 'user.name', 'Someone Else'])
  await git(elsewhereB, ['checkout', '-b', BRANCH, 'origin/' + BRANCH])
  await commitFile(elsewhereB, 'remote-note.md', 'saved remotely\n', 'manual: remote note')
  await git(elsewhereB, ['push', 'origin', BRANCH])
  const ackB = await sceneB.acknowledge(startedB.record.id, { exec: injectedB.exec })
  const gateB = reviewEvidenceGate(ackB.record)
  assert.equal(gateB.usable, false)
  assert.equal(gateB.localReadOnlyAllowed, true)
  assert.match(gateB.reason, /本地只读复验仍可进行/)

  // 暂停的审查：证据不可用并注明暂停。
  const sceneC = await makeScene(t)
  await commitFile(sceneC.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const startedC = await sceneC.start()
  await git(sceneC.worktree, ['checkout', '-b', 'elsewhere-branch'])
  const ackC = await sceneC.acknowledge(startedC.record.id)
  const gateC = reviewEvidenceGate(ackC.record)
  assert.equal(gateC.usable, false)
  assert.equal(gateC.paused, true)
})
test('acknowledge is a no-op when the scene matches the record', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const ack = await scene.acknowledge(started.record.id)
  assert.equal(ack.unchanged, true)
  assert.equal((ack.record.manualChanges ?? []).length, 0)
  const passed = await scene.submit(started.record.id)
  assert.equal(passed.round.verdict, 'pass')
})

test('after a pass, uncommitted manual edits mark the passed candidate pending reverification and clear on restore', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const passed = await scene.submit(started.record.id)
  assert.equal(passed.record.status, 'passed')
  assert.doesNotMatch(reviewMergeGate(passed.record).reason, /待复验/)

  // 用户在该工作树里留下未提交改动；通过结论对相关使用场景标记待复验。
  fs.writeFileSync(path.join(scene.worktree, 'post-pass.md'), 'user scratch\n')
  const ack = await scene.acknowledge(started.record.id)
  assert.equal(ack.reverification, true)
  assert.equal(ack.kind, 'uncommitted')
  const record = ack.record
  assert.equal(record.status, 'passed')
  assert.equal(record.rounds.length, 1)
  assert.equal(record.reverification.kind, 'uncommitted')
  const entry = record.manualChanges.at(-1)
  assert.equal(entry.kind, 'uncommitted')
  assert.equal(entry.effect, 'reverification-pending')
  const gate = reviewMergeGate(record)
  assert.equal(gate.allowed, false)
  assert.match(gate.reason, /待复验/)
  // 不自动开新轮、不假称重新通过；旧轮次与 Git 历史原样。
  await assert.rejects(scene.submit(started.record.id), (error) => error.code === 'REVIEW_NOT_IN_REVIEW')
  assert.equal((await scene.head()), passed.round.candidateCommit)
  // 未提交内容原样保留。
  assert.equal(fs.readFileSync(path.join(scene.worktree, 'post-pass.md'), 'utf8'), 'user scratch\n')

  // 现场恢复后解除标记，历史流水完整。
  fs.rmSync(path.join(scene.worktree, 'post-pass.md'))
  const cleared = await scene.acknowledge(started.record.id)
  assert.equal(cleared.cleared, true)
  assert.equal(cleared.record.reverification, null)
  assert.equal(cleared.record.manualChanges.at(-1).kind, 'resolved')
  assert.equal(cleared.record.rounds.length, 1)
  assert.doesNotMatch(reviewMergeGate(cleared.record).reason, /待复验/)
})

test('after a pass, a committed manual advance blocks reuse of the passed conclusion without new rounds', async (t) => {
  const scene = await makeScene(t)
  const passedCommit = await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const passed = await scene.submit(started.record.id)
  assert.equal(passed.record.status, 'passed')
  // 用户在通过之后又提交了一笔。
  const manual = await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'manual follow-up')
  const ack = await scene.acknowledge(started.record.id)
  assert.equal(ack.reverification, true)
  assert.equal(ack.kind, 'committed')
  const record = ack.record
  assert.equal(record.status, 'passed')
  assert.equal(record.rounds.length, 1)
  assert.equal(record.reverification.kind, 'committed')
  // 候选不重绑定、历史不动。
  assert.equal(record.currentCandidate.commit, passedCommit)
  const gate = reviewMergeGate(record)
  assert.equal(gate.allowed, false)
  assert.match(gate.reason, /待复验/)
  assert.match(gate.reason, /旧通过结论不得继续使用/)
  // 人工提交保留。
  assert.equal(await scene.head(), manual)
})

test('after a pass, a remote-only change pauses remote delivery while local read-only re-verification stays open', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const remote = path.join(scene.root, 'remote.git')
  await execFileAsync('git', ['init', '--bare', remote], { maxBuffer: 8 * 1024 * 1024 })
  const { exec } = await bindOriginWithInjectedRead(scene, remote)
  const started = await scene.start()
  const passed = await scene.submit(started.record.id)
  assert.equal(passed.record.status, 'passed')
  // 远端被独立克隆保存了新提交，本地现场保持干净。
  const elsewhere = path.join(scene.root, 'elsewhere')
  await execFileAsync('git', ['clone', remote, elsewhere], { maxBuffer: 8 * 1024 * 1024 })
  await git(elsewhere, ['config', 'user.email', 'someone@example.test'])
  await git(elsewhere, ['config', 'user.name', 'Someone Else'])
  await git(elsewhere, ['checkout', '-b', BRANCH, 'origin/' + BRANCH])
  await commitFile(elsewhere, 'remote-note.md', 'saved remotely\n', 'manual: remote note')
  await git(elsewhere, ['push', 'origin', BRANCH])

  const ack = await scene.acknowledge(started.record.id, { exec })
  assert.equal(ack.reverification, true)
  assert.equal(ack.kind, 'remote')
  const record = ack.record
  assert.equal(record.status, 'passed')
  assert.equal(record.reverification.kind, 'remote')
  // 只暂停受影响远端递交：没有全局暂停，本地现场干净。
  assert.equal(pausedManualChange(record), null)
  assert.equal((await git(scene.worktree, ['status', '--porcelain=v1'], '')), '')
  const gate = reviewMergeGate(record)
  assert.equal(gate.allowed, false)
  assert.match(gate.reason, /远端递交保持暂停/)
  assert.match(gate.reason, /本地只读复验不受影响/)
  const entry = record.manualChanges.at(-1)
  assert.equal(entry.kind, 'remote')
  assert.equal(entry.effect, 'reverification-pending')
  assert.equal(entry.upstream.remoteMoved, true)
  assert.equal(entry.upstream.remoteVerified, true)
})
