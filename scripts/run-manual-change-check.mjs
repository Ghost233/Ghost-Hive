#!/usr/bin/env node
// Isolated end-to-end check for Ghost Hive T55b (manual changes in the execution
// branch/worktree are recognized, preserved and re-scoped before re-review).
//
// Uses a throwaway HOME, one real Git repository with real issue worktrees, one
// throwaway bare remote standing in for the saved remote state, the real
// persisted review/execution stores and real `node --test` evidence. Manual
// changes are committed with the SAME Git author as the executor fixture on
// purpose: authorship must never attribute a change. No DSH Host, no model,
// no fetch, no reset, no merge, no push from the checked scenes.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { startIndependentReview, submitReviewRound, requestExecutorFix, resubmitForReview, reviewMergeGate, acknowledgeManualChanges, reviewEvidenceGate } from '../plugin/dsh-ghost-hive/lib/review.js'
import { inspectSceneDrift } from '../plugin/dsh-ghost-hive/lib/manual-change.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/manual-change'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return result
}

async function git(cwd, args, env) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024, env })
  return stdout.trim()
}

async function runTests(worktree, env) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ['--test', 'tests/feature.test.mjs'], { cwd: worktree, env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
    return { exitCode: 0, output: `${stdout}${stderr}` }
  } catch (error) {
    return { exitCode: typeof error.code === 'number' ? error.code : 1, output: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: `${key}: 对照原工单与候选提交逐项核对。` }]))
}

async function writeAndCommit(worktree, files, message, env) {
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(worktree, name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
  await git(worktree, ['add', '.'], env)
  await git(worktree, ['commit', '-m', message], env)
  return git(worktree, ['rev-parse', 'HEAD'], env)
}

const PASSING_TEST = "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('feature', () => { assert.equal(1, 1) })\n"
const FAILING_TEST = "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('feature', () => { assert.equal(1, 2) })\n"

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-manual-change-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  fs.rmSync(args.out, { recursive: true, force: true })
  fs.mkdirSync(args.out, { recursive: true })
  const rawDir = path.join(args.out, 'raw')
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-manual-check-${runId}`
  if (!temp.startsWith('/tmp/ghost-hive-manual-check-')) throw new Error(`unexpected temp path ${temp}`)
  const userHome = path.join(temp, 'user-home')
  const stateDir = path.join(temp, 'state')
  const repo = path.join(temp, 'workspace', 'checkout')
  for (const dir of [userHome, stateDir, repo]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const env = { ...process.env, HOME: userHome, DSH_HOME: path.join(temp, 'dsh-home'), GIT_CONFIG_NOSYSTEM: '1' }

  const checks = []
  const check = (id, description, expected, actual, pass) => checks.push({ id, description, expected, actual, pass: Boolean(pass) })
  const record = (name, value) => fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  const mark = step => process.stdout.write(`${step}\n`)
  const codeOf = promise => promise.then(() => null).catch(error => error?.code ?? 'ERROR')

  let exitCode = 1
  try {
    mark('init real git workspace + bare remote')
    await git(repo, ['init', '-b', 'main'], env)
    await git(repo, ['config', 'user.email', 'hive@example.test'], env)
    await git(repo, ['config', 'user.name', 'Hive Test'], env)
    fs.writeFileSync(path.join(repo, '.gitignore'), '.worktree/\n')
    await writeAndCommit(repo, { 'README.md': '# manual-change fixture\n' }, 'initial', env)
    await git(repo, ['checkout', '-b', 'dev'], env)
    await writeAndCommit(repo, { 'dev.txt': 'dev base\n' }, 'dev base', env)
    const remote = path.join(temp, 'remote.git')
    await execFileAsync('git', ['init', '--bare', remote], { maxBuffer: 8 * 1024 * 1024 })
    // The origin URL carries the registered identity (matching the record
    // repoKey). Production code really verifies the effective read address;
    // the fixtures inject an exec that only replaces the final actual git
    // query (ls-remote to origin) with a read against the local bare remote.
    await git(repo, ['remote', 'add', 'origin', 'git://github.com/acme-org/service.git'], env)
    const boundRemote = { host: 'github.com', owner: 'acme-org', repo: 'service' }
    const mainBefore = { head: await git(repo, ['rev-parse', 'HEAD'], env), status: await git(repo, ['status', '--porcelain=v1'], env) }
    const base = await git(repo, ['rev-parse', 'HEAD'], env)

    check('M01', '隔离 HOME、状态目录、测试仓与裸远端都在 /tmp 一次性目录', 'all under the run temp directory',
      { userHome, stateDir, repo, remote },
      [userHome, stateDir, repo, remote].every(item => item.startsWith(temp + path.sep)))

    const space = {
      id: 'space-1', name: 'Alpha 单仓空间', multiRepoMode: false,
      repo: {
        workspaceId: 'ws-1', workspacePath: fs.realpathSync(repo),
        remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
        devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
        owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
      },
    }
    const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
    const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
    const reviewer = { sessionId: 'session-reviewer' }
    const sessionController = {
      async list() {
        return { items: [
          { sessionId: 'session-executor-36', parentSessionId: undefined },
          { sessionId: 'session-executor-37', parentSessionId: undefined },
          { sessionId: 'session-executor-38', parentSessionId: undefined },
          { sessionId: 'session-executor-39', parentSessionId: undefined },
          { sessionId: 'session-executor-40', parentSessionId: undefined },
          { sessionId: 'session-executor-41', parentSessionId: undefined },
          { sessionId: 'session-executor-42', parentSessionId: undefined },
          { sessionId: 'session-executor-43', parentSessionId: undefined },
          { sessionId: 'session-executor-44', parentSessionId: undefined },
          { sessionId: 'session-executor-45', parentSessionId: undefined },
          { sessionId: 'session-executor-46', parentSessionId: undefined },
          { sessionId: 'session-executor-47', parentSessionId: undefined },
          { sessionId: 'session-reviewer', parentSessionId: undefined },
        ] }
      },
    }
    const deliver = async ({ sessionId }) => ({ sessionId, outcome: 'accepted' })

    function makeIntake(number, title) {
      return {
        id: `intake-${number}`, spaceId: space.id, spaceName: space.name, mainSessionId: 'session-main-1',
        repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', number,
        url: `https://github.com/acme-org/service/issues/${number}`, title, issueState: 'OPEN',
        takeover: { state: 'taken-over', takenOverAt: '2026-12-21T10:00:00.000Z', sessionId: 'session-main-1', model: null },
        startIntent: { requested: true, requestedAt: '2026-12-21T10:00:01.000Z', sessionId: 'session-main-1', model: null },
        activity: [], createdAt: '2026-12-21T10:00:00.000Z', updatedAt: '2026-12-21T10:00:01.000Z',
      }
    }

    async function setupIssue(number, title) {
      const branch = `issue/${number}-review`
      const worktree = path.join(temp, 'workspace', `issue-${number}`)
      const executorSession = `session-executor-${number}`
      await git(repo, ['worktree', 'add', '-b', branch, worktree, 'dev'], env)
      const intake = makeIntake(number, title)
      const acquired = executionStore.acquireSeat({ space, intake, slot: { slotId: `slot-${number}`, status: 'granted', spaceId: space.id, issueKey: `${intake.repoKey}#${number}` } })
      executionStore.update(acquired.record.id, next => {
        next.worktreeId = `worktree-${number}`
        next.worktreePath = worktree
        next.branch = branch
        next.baseCommit = base
        next.status = 'settled'
        next.sessionId = executorSession
        next.originalSessionId = executorSession
        next.sessions = [{ sessionId: executorSession, openedAt: '2026-12-21T10:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-21T10:01:01.000Z', workspaceId: 'ws-1' }]
      })
      executionStore.releaseSeat(acquired.record.id, { reason: 'settled:latest-root-turn-ended' })
      const requirements = { source: `https://github.com/acme-org/service/issues/${number}`, title, body: '隔离演示：识别并保留执行分支/工作树内的人工修改，按影响重评成果；冲突或意图不明时暂停相关操作并通知。' }
      return { intake, requirements, worktree, branch, executionId: acquired.record.id, executorSession }
    }

    async function start(scene) {
      return startIndependentReview({ space, intake: scene.intake, executionStore, reviewStore, sessionController, executionId: scene.executionId, reviewer, requirements: scene.requirements })
    }

    // Push through the local bare path and register the origin identity as the
    // upstream, without any network or url-rewriting in the happy path.
    async function bindUpstream(s) {
      await git(s.worktree, ['push', remote, s.branch], env)
      const head = await git(s.worktree, ['rev-parse', 'HEAD'], env)
      await git(s.worktree, ['config', `branch.${s.branch}.remote`, 'origin'], env)
      await git(s.worktree, ['config', `branch.${s.branch}.merge`, `refs/heads/${s.branch}`], env)
      await git(s.worktree, ['update-ref', `refs/remotes/origin/${s.branch}`, head], env)
    }

    // Injected exec: only the final actual git query (ls-remote to origin) is
    // replaced with a read against the local bare remote; everything else,
    // including the effective-URL verification, runs the real commands.
    function makeTranslatingExec(counter) {
      return async (file, args, options) => {
        if (file === 'git' && args.includes('ls-remote')) {
          const index = args.indexOf('ls-remote')
          if (args[index + 1] === 'origin') {
            counter.calls += 1
            return execFileAsync('git', [...args.slice(0, index + 1), remote, ...args.slice(index + 2)], options)
          }
        }
        return execFileAsync(file, args, options)
      }
    }

    async function judge(worktree, reviewId, { findings = [], seq = 900, session = 'session-executor' } = {}) {
      const head = await git(worktree, ['rev-parse', 'HEAD'], env)
      const run = await runTests(worktree, env)
      return submitReviewRound({
        reviewStore, reviewId, reviewerSessionId: reviewer.sessionId, axes: completedAxes(), findings,
        tests: [{ command: 'node --test tests/feature.test.mjs' }],
        nativeTestRuns: [{ sessionId: session, seq, command: 'node --test tests/feature.test.mjs', exitCode: run.exitCode, cwd: fs.realpathSync(worktree), head, headBefore: head, statusBefore: '' }],
      })
    }

    mark('M02 committed manual advance during repair (issue 36)')
    const s36 = await setupIssue(36, 'Committed manual advance')
    const first36 = await writeAndCommit(s36.worktree, { 'feature.js': 'export const value = 0\n', 'tests/feature.test.mjs': FAILING_TEST }, 'feat: candidate', env)
    const st36 = await start(s36)
    const failed36 = await judge(s36.worktree, st36.record.id, { seq: 101, session: s36.executorSession, findings: [{ category: 'requirement-omission', summary: '缺少失败路径', evidence: '验收项要求失败时保留现场。', location: 'feature.js:1' }] })
    check('M02a', '首轮真实测试失败，审查进入修复轮', 'fix-requested, round 1 fail',
      { status: failed36.record.status, verdict: failed36.round.verdict, exitCode: failed36.round.tests[0].exitCode },
      failed36.record.status === 'fix-requested' && failed36.round.verdict === 'fail' && failed36.round.tests[0].exitCode !== 0)
    // 用户在执行分支上人工提交（与执行者同作者，不按作者推定来源），并顺手修好测试。
    const manual36 = await writeAndCommit(s36.worktree, { 'feature.js': 'export const value = 1\nexport function onFailure() { return null }\n', 'tests/feature.test.mjs': PASSING_TEST }, 'manual tweak while fixing', env)
    const blocked36 = await codeOf(judge(s36.worktree, st36.record.id, { seq: 102, session: s36.executorSession }))
    check('M02b', '修复轮期间审查停止判级；人工前进只能经 acknowledge 登记后由修复复验接管', 'REVIEW_NOT_IN_REVIEW before acknowledgement', blocked36, blocked36 === 'REVIEW_NOT_IN_REVIEW')
    const ack36 = await acknowledgeManualChanges({ reviewStore, reviewId: st36.record.id })
    const entry36 = ack36.record.manualChanges.at(-1)
    check('M02c', '人工前进被识别、保留并记录复验范围（失效测试与被触及结论）', 'preserved-pending entry, stale round-1 test, touched finding',
      { kind: entry36.kind, effect: entry36.effect, stale: entry36.scope.staleTests.length, touched: entry36.scope.touchedFindings.length, files: entry36.files },
      entry36.kind === 'committed' && entry36.effect === 'preserved-pending' && entry36.scope.staleTests.length === 1 && entry36.scope.staleTests[0].head === first36 && entry36.scope.touchedFindings.length === 1 && entry36.files.includes('feature.js'))
    record('issue-36-manual-entry.json', entry36)
    await requestExecutorFix({ reviewStore, reviewId: st36.record.id, deliveryId: 'fix-36-1', deliver })
    const resub36 = await resubmitForReview({ reviewStore, reviewId: st36.record.id })
    const advance36 = reviewStore.getById(st36.record.id).manualChanges.at(-1)
    check('M02d', '修复复验以人工提交后的新候选进行，轮次前进留痕', 'resubmit at manual commit + round-advance entry',
      { candidate: resub36.candidateCommit, effect: advance36.effect, toCommit: advance36.toCommit },
      resub36.candidateCommit === manual36 && advance36.effect === 'round-advance' && advance36.toCommit === manual36)
    const passed36 = await judge(s36.worktree, st36.record.id, { seq: 103, session: s36.executorSession })
    check('M02e', '新候选真实测试通过即放行；人工内容原样保留', 'pass at manual commit, onFailure present',
      { verdict: passed36.round.verdict, status: passed36.record.status, onFailure: fs.readFileSync(path.join(s36.worktree, 'feature.js'), 'utf8').includes('onFailure') },
      passed36.round.verdict === 'pass' && passed36.record.status === 'passed' && fs.readFileSync(path.join(s36.worktree, 'feature.js'), 'utf8').includes('onFailure'))

    mark('M03 uncommitted manual edits (issue 37)')
    const s37 = await setupIssue(37, 'Uncommitted manual edits')
    await writeAndCommit(s37.worktree, { 'feature.js': 'export const value = 1\n', 'tests/feature.test.mjs': PASSING_TEST }, 'feat: candidate', env)
    const st37 = await start(s37)
    fs.writeFileSync(path.join(s37.worktree, 'notes.md'), 'user scratch\n')
    fs.writeFileSync(path.join(s37.worktree, 'feature.js'), 'export const value = 2\n')
    const blocked37 = await codeOf(judge(s37.worktree, st37.record.id, { seq: 111, session: s37.executorSession }))
    const ack37 = await acknowledgeManualChanges({ reviewStore, reviewId: st37.record.id })
    const entry37 = ack37.record.manualChanges.at(-1)
    const status37 = await git(s37.worktree, ['status', '--porcelain=v1', '--untracked-files=all'], env)
    check('M03', '未提交改动原样保留（不重置、不代提交）、拒判、登记为待落定', 'WORKTREE_DIRTY + preserved-pending, content intact',
      { blocked: blocked37, kind: entry37.kind, effect: entry37.effect, files: entry37.files, notes: fs.readFileSync(path.join(s37.worktree, 'notes.md'), 'utf8'), status: status37.split('\n').filter(Boolean) },
      blocked37 === 'WORKTREE_DIRTY' && ack37.preserved === true && entry37.kind === 'uncommitted' && entry37.effect === 'preserved-pending' && entry37.files.sort().join(',') === 'feature.js,notes.md' && fs.readFileSync(path.join(s37.worktree, 'notes.md'), 'utf8') === 'user scratch\n' && status37 !== '')

    mark('M04 conflicting manual change pauses only this review, then resumes (issue 38)')
    const s38 = await setupIssue(38, 'Conflict pause and resume')
    const first38 = await writeAndCommit(s38.worktree, { 'feature.js': 'export const value = 1\n', 'tests/feature.test.mjs': FAILING_TEST }, 'feat: candidate', env)
    const st38 = await start(s38)
    await judge(s38.worktree, st38.record.id, { seq: 121, session: s38.executorSession, findings: [{ category: 'requirement-omission', summary: '缺少失败路径', evidence: '验收项要求失败时保留现场。', location: 'feature.js:1' }] })
    await requestExecutorFix({ reviewStore, reviewId: st38.record.id, deliveryId: 'fix-38-1', deliver })
    await git(s38.worktree, ['checkout', '-b', 'side-experiment'], env)
    const ack38 = await acknowledgeManualChanges({ reviewStore, reviewId: st38.record.id, notify: async () => ({ delivered: true, detail: 'loopback 送达回执' }) })
    const blockedSubmit38 = await codeOf(judge(s38.worktree, st38.record.id, { seq: 122, session: s38.executorSession }))
    const blockedResubmit38 = await codeOf(resubmitForReview({ reviewStore, reviewId: st38.record.id }))
    check('M04a', '分支被人工切换：提交复审与修复复验均被暂停；有送达回执才记为已通知', 'MANUAL_CHANGE_BLOCKED for submit + resubmit, paused entry, delivered receipt',
      { blockedSubmit: blockedSubmit38, blockedResubmit: blockedResubmit38, paused: ack38.paused, effect: ack38.record.manualChanges.at(-1).effect, notified: ack38.notified, notification: ack38.record.manualChanges.at(-1).notification.state },
      blockedSubmit38 === 'MANUAL_CHANGE_BLOCKED' && blockedResubmit38 === 'MANUAL_CHANGE_BLOCKED' && ack38.paused === true && ack38.record.manualChanges.at(-1).effect === 'paused' && ack38.notified === true && ack38.record.manualChanges.at(-1).notification.state === 'delivered')
    await git(s38.worktree, ['checkout', s38.branch], env)
    const resumed38 = await acknowledgeManualChanges({ reviewStore, reviewId: st38.record.id })
    check('M04b', '现场恢复后暂停解除并留痕，修复可继续', 'resolved entry, resubmit+pass',
      { resumed: resumed38.resumed, kind: resumed38.record.manualChanges.at(-1).kind },
      resumed38.resumed === true && resumed38.record.manualChanges.at(-1).kind === 'resolved')
    await writeAndCommit(s38.worktree, { 'feature.js': 'export const value = 1\nexport function onFailure() { return null }\n', 'tests/feature.test.mjs': PASSING_TEST }, 'fix: add failure path', env)
    await resubmitForReview({ reviewStore, reviewId: st38.record.id })
    const passed38 = await judge(s38.worktree, st38.record.id, { seq: 123, session: s38.executorSession })
    check('M04c', '修复复验通过', 'pass', passed38.round.verdict, passed38.round.verdict === 'pass')

    mark('M05 rewound candidate pauses instead of trusting stale evidence (issue 39)')
    const s39 = await setupIssue(39, 'Rewound candidate')
    await writeAndCommit(s39.worktree, { 'feature.js': 'export const value = 1\n', 'tests/feature.test.mjs': PASSING_TEST }, 'feat: candidate', env)
    const st39 = await start(s39)
    await git(s39.worktree, ['reset', '--hard', base], env)
    await writeAndCommit(s39.worktree, { 'other.js': 'export const other = 1\n' }, 'experiment', env)
    const conflict39 = await codeOf(judge(s39.worktree, st39.record.id, { seq: 131, session: s39.executorSession }))
    const ack39 = await acknowledgeManualChanges({ reviewStore, reviewId: st39.record.id })
    check('M05', '候选被回退/改写：拒用失效证据、暂停并保留用户实验现场；无送达入口时通知保持待送达', 'MANUAL_CHANGE_CONFLICT + paused + pending notification, other.js intact',
      { conflict: conflict39, paused: ack39.paused, notified: ack39.notified, notification: ack39.notification.state, entryKind: ack39.record.manualChanges.at(-1).kind, otherJs: fs.existsSync(path.join(s39.worktree, 'other.js')), clean: (await git(s39.worktree, ['status', '--porcelain=v1'], env)) === '' },
      conflict39 === 'MANUAL_CHANGE_CONFLICT' && ack39.paused === true && ack39.notified === false && ack39.notification.state === 'pending' && ack39.record.manualChanges.at(-1).kind === 'conflict' && fs.existsSync(path.join(s39.worktree, 'other.js')))

    mark('M06 remote-saved manual change observed read-only (issue 40)')
    const s40 = await setupIssue(40, 'Remote-saved manual change')
    await writeAndCommit(s40.worktree, { 'feature.js': 'export const value = 1\n', 'tests/feature.test.mjs': PASSING_TEST }, 'feat: candidate', env)
    await bindUpstream(s40)
    const counter40 = { calls: 0 }
    const translate40 = makeTranslatingExec(counter40)
    const tracking40 = await git(s40.worktree, ['rev-parse', `refs/remotes/origin/${s40.branch}`], env)
    const elsewhere40 = path.join(temp, 'elsewhere-40')
    await execFileAsync('git', ['clone', remote, elsewhere40], { maxBuffer: 8 * 1024 * 1024 })
    await git(elsewhere40, ['config', 'user.email', 'someone-else@example.test'], env)
    await git(elsewhere40, ['config', 'user.name', 'Someone Else'], env)
    await git(elsewhere40, ['checkout', '-b', s40.branch, `origin/${s40.branch}`], env)
    fs.writeFileSync(path.join(elsewhere40, 'remote-note.md'), 'saved remotely\n')
    await writeAndCommit(elsewhere40, { 'remote-note.md': 'saved remotely\n' }, 'manual: remote note', env)
    await git(elsewhere40, ['push', 'origin', s40.branch], env)
    const remoteHead40 = await git(elsewhere40, ['rev-parse', 'HEAD'], env)
    const drift40 = await inspectSceneDrift({ worktreePath: s40.worktree, scene: { branch: s40.branch, baseCommit: base, currentCandidateCommit: await git(s40.worktree, ['rev-parse', 'HEAD'], env) }, boundRemote, exec: translate40 })
    const trackingAfter40 = await git(s40.worktree, ['rev-parse', `refs/remotes/origin/${s40.branch}`], env)
    const st40 = await start(s40)
    const ack40 = await acknowledgeManualChanges({ reviewStore, reviewId: st40.record.id, exec: translate40 })
    const entry40 = ack40.record.manualChanges.at(-1)
    const passed40 = await judge(s40.worktree, st40.record.id, { seq: 141, session: s40.executorSession })
    check('M06', '远端身份核实后只读观察到已保存变化，本地跟踪引用不被动，本地现场干净可续审', 'remoteVerified + remoteMoved, tracking untouched, review passes',
      { remoteVerified: drift40.upstream.remoteVerified, remoteMoved: drift40.upstream.remoteMoved, remoteHead: drift40.upstream.remoteHead, remoteHeadExpected: remoteHead40, lsRemoteCalls: counter40.calls, trackingUntouched: tracking40 === trackingAfter40, entryEffect: entry40.effect, entryRemoteMoved: entry40.upstream.remoteMoved, verdict: passed40.round.verdict },
      drift40.upstream.remoteVerified === true && drift40.upstream.remoteMoved === true && drift40.upstream.remoteHead === remoteHead40 && counter40.calls === 2 && tracking40 === trackingAfter40 && entry40.effect === 'preserved-pending' && entry40.upstream.remoteMoved === true && passed40.round.verdict === 'pass')
    record('issue-40-remote-entry.json', entry40)

    mark('M07 unaffected normal review still passes and never grants merge (issue 41)')
    const s41 = await setupIssue(41, 'Unaffected normal path')
    await writeAndCommit(s41.worktree, { 'feature.js': 'export const value = 1\n', 'tests/feature.test.mjs': PASSING_TEST }, 'feat: candidate', env)
    const st41 = await start(s41)
    const passed41 = await judge(s41.worktree, st41.record.id, { seq: 151, session: s41.executorSession })
    const gate41 = reviewMergeGate(passed41.record)
    check('M07', '无人工修改的正常审查路径不受影响：通过放行但不授合入', 'pass + merge gate denied',
      { verdict: passed41.round.verdict, allowed: gate41.allowed, mergeAuthorized: gate41.mergeAuthorized },
      passed41.round.verdict === 'pass' && gate41.allowed === false && gate41.mergeAuthorized === false)

    mark('M07b manual advance during the initial review rebinds the candidate (issue 42)')
    const s42 = await setupIssue(42, 'Manual advance during initial review')
    await writeAndCommit(s42.worktree, { 'feature.js': 'export const value = 0\n', 'tests/feature.test.mjs': PASSING_TEST }, 'feat: candidate', env)
    const st42 = await start(s42)
    // 用户在初审期间直接在工作树提交（同作者），候选随之前进。
    const manual42 = await writeAndCommit(s42.worktree, { 'feature.js': 'export const value = 1\n' }, 'manual polish', env)
    const blocked42 = await codeOf(judge(s42.worktree, st42.record.id, { seq: 161, session: s42.executorSession }))
    check('M07b-a', '初审期间候选被人工前进：拒判并提示先登记人工变更，不沿用失效证据', 'MANUAL_CHANGE_UNACKNOWLEDGED', blocked42, blocked42 === 'MANUAL_CHANGE_UNACKNOWLEDGED')
    const ack42 = await acknowledgeManualChanges({ reviewStore, reviewId: st42.record.id })
    const entry42 = ack42.record.manualChanges.at(-1)
    check('M07b-b', '确认后候选重绑定到人工提交并记录复验范围', 'rebound entry, candidate=manual',
      { effect: entry42.effect, candidate: ack42.record.currentCandidate.commit, stale: entry42.scope.staleTests.length, toCommit: entry42.toCommit },
      ack42.rebound === true && entry42.effect === 'rebound' && ack42.record.currentCandidate.commit === manual42 && entry42.toCommit === manual42)
    record('issue-42-rebound-entry.json', entry42)
    const passed42 = await judge(s42.worktree, st42.record.id, { seq: 162, session: s42.executorSession })
    check('M07b-c', '新候选真实测试通过即放行，人工内容保留', 'pass at manual commit',
      { verdict: passed42.round.verdict },
      passed42.round.verdict === 'pass' && passed42.round.candidateCommit === manual42)

    mark('M07c after a pass, uncommitted edits mark the passed candidate pending reverification (issue 43)')
    const s43 = await setupIssue(43, 'Post-pass uncommitted edits')
    await writeAndCommit(s43.worktree, { 'feature.js': 'export const value = 1\n', 'tests/feature.test.mjs': PASSING_TEST }, 'feat: candidate', env)
    const st43 = await start(s43)
    await judge(s43.worktree, st43.record.id, { seq: 171, session: s43.executorSession })
    fs.writeFileSync(path.join(s43.worktree, 'post-pass.md'), 'user scratch\n')
    const ack43 = await acknowledgeManualChanges({ reviewStore, reviewId: st43.record.id })
    const gate43 = reviewMergeGate(ack43.record)
    check('M07c-a', '通过后再出现未提交改动：候选结论标记待复验，门禁阻止旧证据继续用；内容原样保留', 'reverification kind=uncommitted, gate blocked, no new round',
      { status: ack43.record.status, rounds: ack43.record.rounds.length, kind: ack43.record.reverification?.kind, gate: gate43.reason, content: fs.readFileSync(path.join(s43.worktree, 'post-pass.md'), 'utf8') },
      ack43.reverification === true && ack43.record.status === 'passed' && ack43.record.rounds.length === 1 && ack43.record.reverification.kind === 'uncommitted' && gate43.allowed === false && /待复验/.test(gate43.reason) && fs.readFileSync(path.join(s43.worktree, 'post-pass.md'), 'utf8') === 'user scratch\n')
    fs.rmSync(path.join(s43.worktree, 'post-pass.md'))
    const cleared43 = await acknowledgeManualChanges({ reviewStore, reviewId: st43.record.id })
    check('M07c-b', '现场恢复后待复验标记解除且历史完整', 'cleared + resolved entry',
      { cleared: cleared43.cleared, reverification: cleared43.record.reverification, rounds: cleared43.record.rounds.length, lastKind: cleared43.record.manualChanges.at(-1).kind },
      cleared43.cleared === true && cleared43.record.reverification === null && cleared43.record.rounds.length === 1 && cleared43.record.manualChanges.at(-1).kind === 'resolved')

    mark('M07d after a pass, a committed manual advance blocks reuse without new rounds (issue 44)')
    const s44 = await setupIssue(44, 'Post-pass committed advance')
    const first44 = await writeAndCommit(s44.worktree, { 'feature.js': 'export const value = 1\n', 'tests/feature.test.mjs': PASSING_TEST }, 'feat: candidate', env)
    const st44 = await start(s44)
    await judge(s44.worktree, st44.record.id, { seq: 181, session: s44.executorSession })
    const manual44 = await writeAndCommit(s44.worktree, { 'feature.js': 'export const value = 2\n' }, 'manual follow-up', env)
    const ack44 = await acknowledgeManualChanges({ reviewStore, reviewId: st44.record.id })
    const gate44 = reviewMergeGate(ack44.record)
    check('M07d', '通过后再出现登记外提交：旧通过结论待复验，候选不重绑定、不开新轮、不假称重新通过', 'kind=committed, candidate unchanged, gate blocked',
      { kind: ack44.record.reverification?.kind, candidate: ack44.record.currentCandidate.commit, head: await git(s44.worktree, ['rev-parse', 'HEAD'], env), rounds: ack44.record.rounds.length, status: ack44.record.status, gate: gate44.reason },
      ack44.reverification === true && ack44.record.reverification.kind === 'committed' && ack44.record.currentCandidate.commit === first44 && (await git(s44.worktree, ['rev-parse', 'HEAD'], env)) === manual44 && ack44.record.rounds.length === 1 && ack44.record.status === 'passed' && gate44.allowed === false && /旧通过结论不得继续使用/.test(gate44.reason))

    mark('M07e after a pass, a remote-only change pauses remote delivery only (issue 45)')
    const s45 = await setupIssue(45, 'Post-pass remote-only change')
    await writeAndCommit(s45.worktree, { 'feature.js': 'export const value = 1\n', 'tests/feature.test.mjs': PASSING_TEST }, 'feat: candidate', env)
    await bindUpstream(s45)
    const counter45 = { calls: 0 }
    const translate45 = makeTranslatingExec(counter45)
    const st45 = await start(s45)
    await judge(s45.worktree, st45.record.id, { seq: 191, session: s45.executorSession })
    const elsewhere45 = path.join(temp, 'elsewhere-45')
    await execFileAsync('git', ['clone', remote, elsewhere45], { maxBuffer: 8 * 1024 * 1024 })
    await git(elsewhere45, ['config', 'user.email', 'someone-else@example.test'], env)
    await git(elsewhere45, ['config', 'user.name', 'Someone Else'], env)
    await git(elsewhere45, ['checkout', '-b', s45.branch, `origin/${s45.branch}`], env)
    await writeAndCommit(elsewhere45, { 'remote-note.md': 'saved remotely\n' }, 'manual: remote note', env)
    await git(elsewhere45, ['push', 'origin', s45.branch], env)
    const ack45 = await acknowledgeManualChanges({ reviewStore, reviewId: st45.record.id, exec: translate45 })
    const gate45 = reviewMergeGate(ack45.record)
    // 同仓另一张未受影响工单照常推进：只暂停受影响远端递交。
    const s47 = await setupIssue(47, 'Unaffected sibling issue')
    await writeAndCommit(s47.worktree, { 'feature.js': 'export const value = 1\n', 'tests/feature.test.mjs': PASSING_TEST }, 'feat: candidate', env)
    const st47 = await start(s47)
    const passed47 = await judge(s47.worktree, st47.record.id, { seq: 211, session: s47.executorSession })
    check('M07e', '通过后的远端-only 变化：只暂停受影响远端递交，本地现场与未受影响工单照常', 'kind=remote, scoped gate reason, sibling passes',
      { kind: ack45.record.reverification?.kind, gate: gate45.reason, localClean: (await git(s45.worktree, ['status', '--porcelain=v1'], env)) === '', lsRemoteCalls: counter45.calls, sibling: passed47.round.verdict },
      ack45.reverification === true && ack45.record.reverification.kind === 'remote' && gate45.allowed === false && /远端递交保持暂停/.test(gate45.reason) && /本地只读复验不受影响/.test(gate45.reason) && (await git(s45.worktree, ['status', '--porcelain=v1'], env)) === '' && counter45.calls === 1 && passed47.round.verdict === 'pass')
    record('issue-45-remote-reverification.json', ack45.record.reverification)

    mark('M07f a correct raw URL with the effective read address rewritten to a wrong repo (issue 46)')
    const s46 = await setupIssue(46, 'Effective address rewritten')
    await writeAndCommit(s46.worktree, { 'feature.js': 'export const value = 1\n', 'tests/feature.test.mjs': PASSING_TEST }, 'feat: candidate', env)
    await bindUpstream(s46)
    const st46 = await start(s46)
    await judge(s46.worktree, st46.record.id, { seq: 201, session: s46.executorSession })
    // 原始地址保持登记身份，但 url 重写把实际读取改到错误仓，且错误仓预置同名分支（活诱捕）。
    const otherRemote = path.join(temp, 'other-remote.git')
    await execFileAsync('git', ['init', '--bare', otherRemote], { maxBuffer: 8 * 1024 * 1024 })
    await git(repo, ['push', otherRemote, `refs/heads/${s46.branch}:refs/heads/${s46.branch}`], env)
    fs.appendFileSync(path.join(repo, '.git', 'config'), `[url "${otherRemote}"]\n\tinsteadOf = git://github.com/\n`)
    // 真实 exec：生产代码核验生效读取地址，拒绝后零 ls-remote。
    const drift46 = await inspectSceneDrift({ worktreePath: s46.worktree, scene: { branch: s46.branch, baseCommit: base, currentCandidateCommit: await git(s46.worktree, ['rev-parse', 'HEAD'], env) }, boundRemote })
    const ack46 = await acknowledgeManualChanges({ reviewStore, reviewId: st46.record.id })
    const entry46 = ack46.record.manualChanges.at(-1)
    const trapHead = await git(temp, ['ls-remote', otherRemote, `refs/heads/${s46.branch}`], env)
    check('M07f', '原始URL正确但生效地址被重写到错误仓：生产代码照样真实核对、零 ls-remote、结果待核实并只暂停远端递交', 'remoteVerified=false, remoteHead=null, live trap, kind=remote',
      { remoteVerified: drift46.upstream.remoteVerified, remoteChecked: drift46.upstream.remoteChecked, remoteHead: drift46.upstream.remoteHead, trapHead: trapHead.split(/\s+/)[0] ?? null, kind: ack46.record.reverification?.kind, note: entry46.note },
      drift46.upstream.remoteVerified === false && drift46.upstream.remoteChecked === false && drift46.upstream.remoteHead === null && /^[0-9a-f]{40}/.test(trapHead) && ack46.reverification === true && ack46.record.reverification.kind === 'remote' && /待核实/.test(entry46.note))

    mark('M07g evidence usability gate for downstream delivery consumers (joint fixture)')
    // 最小联合夹具：模拟 #40 递交消费者经证据可用性入口核对独立审查证据并记录原因。
    const consumeAttempts = []
    const consume = (label, record, candidate) => {
      const gate = reviewEvidenceGate(record, { candidate })
      consumeAttempts.push({ label, usable: gate.usable, reason: gate.reason, localReadOnlyAllowed: gate.localReadOnlyAllowed ?? false })
      return gate
    }
    const rec45 = reviewStore.getById(st45.record.id)
    consume('remote-pending@passed-candidate', rec45, rec45.currentCandidate.commit)
    // The manual advance has different content. Identical fixture commits in
    // two worktrees can share an object ID, so a separate path is insufficient.
    consume('remote-pending@other-candidate', rec45, manual44)
    const rec43 = reviewStore.getById(st43.record.id)
    consume('cleared@passed-candidate', rec43, rec43.currentCandidate.commit)
    consume('cleared@foreign-candidate', rec43, manual44)
    check('M07g', '递交消费者在证据可用性入口被正确阻住并记录原因；远端-pending 允许本地只读复验', 'blocked with reasons, local read-only allowed for remote kind',
      consumeAttempts,
      consumeAttempts[0].usable === false && consumeAttempts[0].localReadOnlyAllowed === true
      && consumeAttempts[1].usable === false && /不一致/.test(consumeAttempts[1].reason)
      && consumeAttempts[2].usable === true
      && consumeAttempts[3].usable === false && /不一致/.test(consumeAttempts[3].reason))
    record('evidence-gate-consumers.json', consumeAttempts)

    mark('M08 persisted manual-change evidence reloads')
    const persisted = openReviewStore(path.join(stateDir, 'reviews.json'))
    const reloaded = persisted.list()
    const withManual = reloaded.filter(item => (item.manualChanges ?? []).length > 0)
    check('M08', '持久化登记重载后人工变更流水完整、状态一致、合入授权恒为 false', 'reload ok',
      reloaded.map(item => ({ issueKey: item.issueKey, status: item.status, manualChanges: (item.manualChanges ?? []).length, mergeAuthorized: item.mergeAuthorized })),
      reloaded.length === 12 && withManual.length >= 8 && reloaded.every(item => item.mergeAuthorized === false) && reloaded.some(item => item.status === 'passed') && reloaded.some(item => (item.manualChanges ?? []).some(e => e.effect === 'paused' && e.kind === 'conflict'))) && reloaded.some(item => (item.manualChanges ?? []).some(e => e.effect === 'rebound')) && reloaded.some(item => item.reverification?.kind === 'remote') && reloaded.some(item => item.reverification === null && (item.manualChanges ?? []).some(e => e.kind === 'resolved' && e.effect === 'reverification-pending')) && reloaded.some(item => item.reverification === null && (item.manualChanges ?? []).some(e => e.kind === 'resolved') && item.status === 'passed')
    record('reviews-final.json', reloaded)

    const mainAfter = { head: await git(repo, ['rev-parse', 'HEAD'], env), status: await git(repo, ['status', '--porcelain=v1'], env) }
    check('M09', '主检出 HEAD 与工作区状态未被本流程改动', 'HEAD and status unchanged',
      { before: mainBefore, after: mainAfter },
      mainBefore.head === mainAfter.head && mainBefore.status === mainAfter.status)
    record('git-log.txt', await git(repo, ['log', '--all', '--oneline', '--decorate', '--graph'], env))

    exitCode = checks.every(item => item.pass) ? 0 : 1
  } finally {
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    const cleaned = args.keepTemp || !fs.existsSync(temp)
    check('M10', '临时工作区与环境回收', 'temp directory removed', { temp, kept: args.keepTemp, cleaned }, cleaned)
  }

  const evidence = {
    runId,
    at: new Date().toISOString(),
    node: process.version,
    command: 'node scripts/run-manual-change-check.mjs',
    exitCode,
    checks,
    summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: checks.filter(item => !item.pass).map(item => item.id) },
    boundaries: [
      'Git 工作树、提交、测试命令、裸远端与持久化存储是真实的；修复投递使用注入的回环执行者 stub。',
      '人工提交与执行者 fixture 使用同一 Git 作者，证明不按作者推定来源。',
      '远端变化只用 ls-remote 只读观察；未 fetch、未重置、未合并、未推送被检查场景。',
      '本检查不启动 DSH Host；真实 Host 链路见 scripts/run-review-host-check.mjs。',
    ],
  }
  fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  process.stdout.write(`checks ${evidence.summary.passed}/${evidence.summary.total}\n`)
  if (evidence.summary.failed.length > 0) process.stdout.write(`failed: ${evidence.summary.failed.join(', ')}\n`)
  return exitCode
}

main().then(code => { process.exitCode = code }).catch(error => { process.stderr.write(`${error?.stack ?? error}\n`); process.exitCode = 1 })
