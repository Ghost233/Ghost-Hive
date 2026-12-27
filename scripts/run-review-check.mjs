#!/usr/bin/env node
// Isolated end-to-end check for Ghost Hive T30 (independent review and fix re-review).
//
// Uses a throwaway HOME/DSH_HOME/Documents, a real Git repository with real issue
// worktrees, the real persisted review/execution stores and real `node --test`
// evidence. The fix delivery is an injected loopback executor stub: this check does
// not start a DSH Host or a model, and makes no remote or merge action.
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { startIndependentReview, submitReviewRound, requestExecutorFix, resubmitForReview, reviewMergeGate } from '../plugin/dsh-ghost-hive/lib/review.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/review'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return result
}

function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex') }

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

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-review-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-review-check-${runId}`
  if (!temp.startsWith('/tmp/ghost-hive-review-check-')) throw new Error(`unexpected temp path ${temp}`)
  const userHome = path.join(temp, 'user-home')
  const dshHome = path.join(temp, 'dsh-home')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'state')
  const repo = path.join(temp, 'workspace', 'checkout')
  for (const dir of [userHome, dshHome, documents, stateDir, repo]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const env = { ...process.env, HOME: userHome, DSH_HOME: dshHome, GIT_CONFIG_NOSYSTEM: '1' }

  const checks = []
  const check = (id, description, expected, actual, pass) => checks.push({ id, description, expected, actual, pass: Boolean(pass) })
  const record = (name, value) => fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  const mark = step => process.stdout.write(`${step}\n`)

  let server = null
  let exitCode = 1
  try {
    mark('init real git workspace')
    await git(repo, ['init', '-b', 'main'], env)
    await git(repo, ['config', 'user.email', 'hive@example.test'], env)
    await git(repo, ['config', 'user.name', 'Hive Test'], env)
    fs.writeFileSync(path.join(repo, '.gitignore'), '.worktree/\n')
    fs.writeFileSync(path.join(repo, 'README.md'), '# review fixture\n')
    await git(repo, ['add', '.'], env)
    await git(repo, ['commit', '-m', 'initial'], env)
    await git(repo, ['checkout', '-b', 'dev'], env)
    fs.writeFileSync(path.join(repo, 'dev.txt'), 'dev base\n')
    await git(repo, ['add', '.'], env)
    await git(repo, ['commit', '-m', 'dev base'], env)
    await git(repo, ['remote', 'add', 'origin', 'https://github.com/acme-org/service.git'], env)
    const mainBefore = { head: await git(repo, ['rev-parse', 'HEAD'], env), status: await git(repo, ['status', '--porcelain=v1'], env) }

    check('R01', '隔离 HOME/DSH_HOME/Documents/测试仓都在临时目录', 'all under /tmp run directory',
      [userHome, dshHome, documents, repo].map(item => path.relative(temp, item)),
      [userHome, dshHome, documents, repo].every(item => item.startsWith(temp + path.sep)))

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
    // Module-level check: a static native-session list stands in for the Host rows.
    // The real Host lineage is exercised by scripts/run-review-host-check.mjs.
    const sessionController = {
      async list() {
        return { items: [
          { sessionId: 'session-executor-36', parentSessionId: undefined },
          { sessionId: 'session-executor-99', parentSessionId: undefined },
          { sessionId: 'session-reviewer', parentSessionId: undefined },
        ] }
      },
    }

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

    function setupExecution({ number, title, worktree, branch, executorSession }) {
      const intake = makeIntake(number, title)
      const slot = { slotId: `slot-${number}`, status: 'granted', spaceId: space.id, issueKey: `${intake.repoKey}#${number}` }
      const acquired = executionStore.acquireSeat({ space, intake, slot })
      executionStore.update(acquired.record.id, next => {
        next.worktreeId = `worktree-${number}`
        next.worktreePath = worktree
        next.branch = branch
        next.baseCommit = baseOf[number]
        next.sessionId = executorSession
        next.originalSessionId = executorSession
        next.sessions = [{ sessionId: executorSession, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: 'ws-1' }]
        next.status = 'settled'
      })
      executionStore.releaseSeat(acquired.record.id, { reason: 'settled:latest-root-turn-ended+no-background-activity' })
      return { intake, executionId: acquired.record.id }
    }

    mark('prepare issue 36 worktree and candidate')
    const worktree36 = path.join(temp, 'worktrees', 'issue-36')
    fs.mkdirSync(path.dirname(worktree36), { recursive: true })
    await git(repo, ['worktree', 'add', '-b', 'issue/36-review', worktree36, 'dev'], env)
    const baseOf = { 36: await git(worktree36, ['rev-parse', 'HEAD'], env) }
    fs.mkdirSync(path.join(worktree36, 'tests'))
    fs.writeFileSync(path.join(worktree36, 'feature.js'), 'export const value = 1\nexport const limit = 10\nexport function onFailure() { throw new Error("lost scene") }\n')
    fs.writeFileSync(path.join(worktree36, 'tests/feature.test.mjs'), [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { value, onFailure } from '../feature.js'",
      "test('value exists', () => { value })",
      "test('failure keeps scene', () => { assert.equal(onFailure(), null) })",
      '',
    ].join('\n'))
    await git(worktree36, ['add', '.'], env)
    await git(worktree36, ['commit', '-m', 'feat: first candidate with invented limit'], env)
    const candidate1 = await git(worktree36, ['rev-parse', 'HEAD'], env)
    const test1 = await runTests(worktree36, env)
    record('test-round-1.txt', `$ node --test tests/feature.test.mjs\nexit=${test1.exitCode}\n\n${test1.output}`)
    record('candidate-1.diff', await git(worktree36, ['show', '--stat', '--patch', candidate1], env))
    check('R02', '真实 Git 工作树在登记分支，候选从派发起点前进', 'branch issue/36-review, base ancestor, tests exit 1',
      { branch: await git(worktree36, ['symbolic-ref', '--short', 'HEAD'], env), base: baseOf[36], head: candidate1, testExit: test1.exitCode },
      (await git(worktree36, ['symbolic-ref', '--short', 'HEAD'], env)) === 'issue/36-review' && candidate1 !== baseOf[36] && test1.exitCode !== 0)

    const exec36 = setupExecution({ number: 36, title: 'T30 independent review and fix re-review', worktree: worktree36, branch: 'issue/36-review', executorSession: 'session-executor-36' })
    const requirements36 = {
      source: 'https://github.com/acme-org/service/issues/36',
      title: 'T30 independent review and fix re-review',
      body: '不得添加需求未要求的上限；失败时必须保留现场；必须覆盖既有导出；测试必须真实断言。',
    }
    const started = await startIndependentReview({ space, intake: exec36.intake, executionStore, reviewStore, sessionController, executionId: exec36.executionId, reviewer, requirements: requirements36 })

    const first = await submitReviewRound({
      reviewStore, reviewId: started.record.id, reviewerSessionId: reviewer.sessionId, axes: completedAxes(),
      findings: [
        { category: 'over-restriction', summary: '擅自把数量限制为 10', evidence: '需求没有数量上限。', location: 'feature.js:2' },
        { category: 'requirement-omission', summary: '失败时没有保留现场', evidence: 'onFailure 直接抛错。', location: 'feature.js:3' },
        { category: 'invalid-test', summary: '测试没有断言', evidence: "test('value exists') 只读取变量。", location: 'tests/feature.test.mjs:4' },
        { category: 'regression', summary: '既有失败路径行为改变', evidence: '原导出承诺返回 null。', location: 'feature.js:3' },
      ],
      tests: [{ command: 'node --test tests/feature.test.mjs', summary: '真实测试失败' }],
      nativeTestRuns: [{ sessionId: 'session-executor-36', seq: 10, command: 'node --test tests/feature.test.mjs', exitCode: test1.exitCode, cwd: fs.realpathSync(worktree36), head: candidate1, headBefore: candidate1, statusBefore: '' }],
      skills: ['code-review'],
    })
    check('R03', '首轮审查拦截擅加限制、需求遗漏、无效测试与回归，证据来自真实测试退出码', 'verdict fail, 4 categories, real exit 1',
      { verdict: first.round.verdict, categories: first.round.findings.map(item => item.category), testExit: first.round.tests[0].exitCode },
      first.round.verdict === 'fail' && first.round.findings.length === 4 && first.round.tests[0].exitCode === 1)

    // Injected loopback executor: receives the fix for the ORIGINAL session and acknowledges it.
    const deliveries = []
    server = http.createServer((request, response) => {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        const parsed = JSON.parse(body || '{}')
        deliveries.push({ ...parsed, at: new Date().toISOString() })
        fs.writeFileSync(path.join(rawDir, `fix-delivery-${parsed.deliveryId}.md`), parsed.instruction ?? '')
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ sessionId: parsed.sessionId, outcome: 'accepted' }))
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const deliver = async payload => {
      const response = await fetch(`http://127.0.0.1:${port}/fix`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
      return response.json()
    }
    const fix1 = await requestExecutorFix({ reviewStore, reviewId: started.record.id, deliveryId: 'fix-1', deliver })
    check('R04', '修复指令经回环投递到原执行会话并留下原生回执', 'session-executor-36, /fix, receipt accepted',
      { delivered: deliveries.map(item => ({ sessionId: item.sessionId, deliveryId: item.deliveryId })), receipt: fix1.fixRequest },
      deliveries.length === 1 && deliveries[0].sessionId === 'session-executor-36' && fix1.fixRequest.sessionId === 'session-executor-36' && fix1.fixRequest.status === 'accepted')

    fs.writeFileSync(path.join(worktree36, 'feature.js'), 'export const value = 1\nexport function onFailure() { return null }\n')
    fs.writeFileSync(path.join(worktree36, 'tests/feature.test.mjs'), [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import * as feature from '../feature.js'",
      "test('no invented limit', () => { assert.equal('limit' in feature, false) })",
      "test('failure keeps scene', () => { assert.equal(feature.onFailure(), null) })",
      '',
    ].join('\n'))
    await git(worktree36, ['add', '.'], env)
    await git(worktree36, ['commit', '-m', 'fix: remove invented limit and keep failure scene'], env)
    const candidate2 = await git(worktree36, ['rev-parse', 'HEAD'], env)
    const test2 = await runTests(worktree36, env)
    record('test-round-2.txt', `$ node --test tests/feature.test.mjs\nexit=${test2.exitCode}\n\n${test2.output}`)
    const resubmitted = await resubmitForReview({ reviewStore, reviewId: started.record.id })
    const second = await submitReviewRound({
      reviewStore, reviewId: started.record.id, reviewerSessionId: reviewer.sessionId, axes: completedAxes(),
      findings: [], tests: [{ command: 'node --test tests/feature.test.mjs', summary: '真实测试通过' }],
      nativeTestRuns: [{ sessionId: 'session-executor-36', seq: 11, command: 'node --test tests/feature.test.mjs', exitCode: test2.exitCode, cwd: fs.realpathSync(worktree36), head: candidate2, headBefore: candidate2, statusBefore: '' }],
    })
    check('R05', '原执行者修复为全新提交，第二轮复审通过并放行', 'round 2, pass, release true',
      { round: resubmitted.round, verdict: second.round.verdict, release: second.release, rounds: second.record.rounds.length },
      resubmitted.round === 2 && second.round.verdict === 'pass' && second.release === true && second.record.rounds.length === 2)
    check('R06', '审查通过不授予合入权限', 'mergeAuthorized false and merge gate closed',
      { mergeAuthorized: second.record.mergeAuthorized, gate: reviewMergeGate(second.record) },
      second.record.mergeAuthorized === false && reviewMergeGate(second.record).allowed === false)

    mark('prepare issue 99 worktree and three failing rounds')
    const worktree99 = path.join(temp, 'worktrees', 'issue-99')
    await git(repo, ['worktree', 'add', '-b', 'issue/99-review', worktree99, 'dev'], env)
    const baseOf99 = await git(worktree99, ['rev-parse', 'HEAD'], env)
    baseOf[99] = baseOf99
    fs.mkdirSync(path.join(worktree99, 'tests'))
    fs.writeFileSync(path.join(worktree99, 'feature.js'), 'export const value = 0\n')
    fs.writeFileSync(path.join(worktree99, 'tests/feature.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('unfixed', () => { assert.equal(1, 2) })\n")
    await git(worktree99, ['add', '.'], env)
    await git(worktree99, ['commit', '-m', 'feat: unfixed candidate'], env)
    const exec99 = setupExecution({ number: 99, title: 'Three-round review limit', worktree: worktree99, branch: 'issue/99-review', executorSession: 'session-executor-99' })
    const requirements99 = { source: 'https://github.com/acme-org/service/issues/99', title: 'Three-round review limit', body: '修复三轮仍未通过时停止循环，交独立裁定，不自动放行。' }
    const started99 = await startIndependentReview({ space, intake: exec99.intake, executionStore, reviewStore, sessionController, executionId: exec99.executionId, reviewer, requirements: requirements99 })
    let last99 = null
    // Initial review plus three repair re-reviews (Q54–Q56); the fourth verdict fails.
    for (let round = 1; round <= 4; round += 1) {
      const head99 = await git(worktree99, ['rev-parse', 'HEAD'], env)
      const test99 = await runTests(worktree99, env)
      last99 = await submitReviewRound({
        reviewStore, reviewId: started99.record.id, reviewerSessionId: reviewer.sessionId, axes: completedAxes(),
        findings: [{ category: 'requirement-omission', summary: `第 ${round} 次审查仍未修复`, evidence: '真实测试仍失败。', location: 'feature.js:1' }],
        tests: [{ command: 'node --test tests/feature.test.mjs', summary: '真实测试失败' }],
        nativeTestRuns: [{ sessionId: 'session-executor-99', seq: 100 + round, command: 'node --test tests/feature.test.mjs', exitCode: test99.exitCode, cwd: fs.realpathSync(worktree99), head: head99, headBefore: head99, statusBefore: '' }],
      })
      if (round < 4) {
        await requestExecutorFix({ reviewStore, reviewId: started99.record.id, deliveryId: `fix-99-${round}`, deliver })
        fs.writeFileSync(path.join(worktree99, 'feature.js'), `export const value = ${round}\n`)
        await git(worktree99, ['add', '.'], env)
        await git(worktree99, ['commit', '-m', `fix: incomplete round ${round}`], env)
        await resubmitForReview({ reviewStore, reviewId: started99.record.id })
      }
    }
    let fourth = null
    try { await resubmitForReview({ reviewStore, reviewId: started99.record.id }) } catch (error) { fourth = error.code }
    check('R07', '初审与三轮修复复审均未通过即停止循环，不自动放行，也不再接受新一轮', 'adjudication-required, loopStopped, no release, resubmit refused',
      { status: last99.record.status, loopStopped: last99.loopStopped, release: last99.release, fourth, rounds: last99.record.rounds.length },
      last99.record.status === 'adjudication-required' && last99.loopStopped === true && last99.release === false && fourth === 'REVIEW_NOT_AWAITING_FIX' && last99.record.rounds.length === 4)

    const persisted = openReviewStore(path.join(stateDir, 'reviews.json'))
    const reloaded = persisted.list()
    check('R08', '审查登记持久化后可重新加载，轮次与判定不变', '2 reviews, passed + adjudication-required',
      reloaded.map(item => ({ issueKey: item.issueKey, status: item.status, rounds: item.rounds.length, mergeAuthorized: item.mergeAuthorized })),
      reloaded.length === 2 && reloaded.some(item => item.status === 'passed' && item.rounds.length === 2) && reloaded.some(item => item.status === 'adjudication-required' && item.rounds.length === 4) && reloaded.every(item => item.mergeAuthorized === false))
    record('reviews-final.json', reloaded)

    const mainAfter = { head: await git(repo, ['rev-parse', 'HEAD'], env), status: await git(repo, ['status', '--porcelain=v1'], env) }
    check('R09', '主检出的 HEAD 与工作区状态未被审查流程改动', 'HEAD and status unchanged',
      { before: mainBefore, after: mainAfter },
      mainBefore.head === mainAfter.head && mainBefore.status === mainAfter.status)
    record('git-log.txt', await git(repo, ['log', '--all', '--oneline', '--decorate', '--graph'], env))

    exitCode = checks.every(item => item.pass) ? 0 : 1
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    const cleaned = args.keepTemp || !fs.existsSync(temp)
    check('R10', '临时工作区与环境回收', 'temp directory removed', { temp, kept: args.keepTemp, cleaned }, cleaned)
  }

  const evidence = {
    runId,
    at: new Date().toISOString(),
    node: process.version,
    command: 'node scripts/run-review-check.mjs',
    exitCode,
    checks,
    summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: checks.filter(item => !item.pass).map(item => item.id) },
    boundaries: [
      'Git 工作树、提交、测试命令与持久化存储是真实的；修复投递使用注入的回环执行者 stub。',
      '本检查不启动 DSH Host；真实 Host、原生会话血缘与 Agent 工具链由 scripts/run-review-host-check.mjs 覆盖。',
      '未访问远端 GitHub，未合并、推送、评论或关单。',
    ],
  }
  fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  process.stdout.write(`checks ${evidence.summary.passed}/${evidence.summary.total}\n`)
  if (evidence.summary.failed.length > 0) process.stdout.write(`failed: ${evidence.summary.failed.join(', ')}\n`)
  return exitCode
}

main().then(code => { process.exitCode = code }).catch(error => { process.stderr.write(`${error?.stack ?? error}\n`); process.exitCode = 1 })
