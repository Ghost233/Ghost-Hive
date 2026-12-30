#!/usr/bin/env node
// Isolated end-to-end check for Ghost Hive T31 (independent adjudication).
//
// Uses a throwaway HOME/DSH_HOME/Documents, a real Git repository with real
// issue worktrees, real `node --test` evidence, the real persisted review and
// adjudication stores. Every conclusion runs on its own isolated
// execution/candidate fixture; reopening a stopped scene or bypassing an
// undecided adjudication must fail. The fix/return/handoff deliveries are
// injected loopback stubs: no DSH Host is started and no remote or merge
// action happens.
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES, MAX_REVIEW_ROUNDS } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openAdjudicationStore } from '../plugin/dsh-ghost-hive/lib/adjudicate-store.js'
import { startIndependentReview, submitReviewRound, requestExecutorFix, resubmitForReview, reviewMergeGate } from '../plugin/dsh-ghost-hive/lib/review.js'
import { startAdjudication, submitAdjudication } from '../plugin/dsh-ghost-hive/lib/adjudicate.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TEST_COMMAND = 'node --test tests/feature.test.mjs'

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/adjudication'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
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

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-adjudication-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-adjudication-check-${runId}`
  if (!temp.startsWith('/tmp/ghost-hive-adjudication-check-')) throw new Error(`unexpected temp path ${temp}`)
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
    fs.writeFileSync(path.join(repo, 'README.md'), '# adjudication fixture\n')
    await git(repo, ['add', '.'], env)
    await git(repo, ['commit', '-m', 'initial'], env)
    await git(repo, ['checkout', '-b', 'dev'], env)
    fs.writeFileSync(path.join(repo, 'dev.txt'), 'dev base\n')
    await git(repo, ['add', '.'], env)
    await git(repo, ['commit', '-m', 'dev base'], env)
    await git(repo, ['remote', 'add', 'origin', 'https://github.com/acme-org/service.git'], env)
    const mainBefore = { head: await git(repo, ['rev-parse', 'HEAD'], env), status: await git(repo, ['status', '--porcelain=v1'], env) }

    check('A01', '隔离 HOME/DSH_HOME/Documents/测试仓都在临时目录', 'all under /tmp run directory',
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
    const adjudicationStore = openAdjudicationStore(path.join(stateDir, 'adjudications.json'))
    function makeIntake(number) {
      return {
        id: `intake-${number}`, spaceId: space.id, spaceName: space.name, mainSessionId: `session-main-${number}`,
        repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', number,
        url: `https://github.com/acme-org/service/issues/${number}`, title: `T31 independent adjudication ${number}`, issueState: 'OPEN',
        takeover: { state: 'taken-over', takenOverAt: '2026-12-21T10:00:00.000Z', sessionId: `session-main-${number}`, model: null },
        startIntent: { requested: true, requestedAt: '2026-12-21T10:00:01.000Z', sessionId: `session-main-${number}`, model: null },
        activity: [], createdAt: '2026-12-21T10:00:00.000Z', updatedAt: '2026-12-21T10:00:01.000Z',
      }
    }
    // Static native-session list stands in for the Host rows here; the real
    // Host lineage is exercised by scripts/run-adjudication-host-check.mjs.
    const sessionRows = [
      { sessionId: 'session-adjudicator', parentSessionId: undefined },
      { sessionId: 'session-exec-fork-37', parentSessionId: 'session-executor-37' },
      { sessionId: 'session-reviewer-fork', parentSessionId: 'session-reviewer-37' },
    ]
    const sessionController = { async list() { return { items: sessionRows.map(row => ({ ...row })) } } }
    const adjudicator = { sessionId: 'session-adjudicator' }
    const requirementsFor = intake => ({
      source: intake.url, title: intake.title,
      body: '不得添加需求未要求的上限；失败时必须保留现场；必须覆盖既有导出；测试必须真实断言。',
    })

    // Every conclusion gets its own isolated execution/candidate fixture.
    const fixtures = []
    let fixRound = 0
    async function commitBroken(worktree, label) {
      fixRound += 1
      fs.mkdirSync(path.join(worktree, 'tests'), { recursive: true })
      fs.writeFileSync(path.join(worktree, 'feature.js'), `export const value = ${fixRound}\nexport const limit = 10\nexport function onFailure() { throw new Error("lost scene") }\n`)
      fs.writeFileSync(path.join(worktree, 'tests/feature.test.mjs'), [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { value, onFailure } from '../feature.js'",
        "test('value exists', () => { value })",
        "test('failure keeps scene', () => { assert.equal(onFailure(), null) })",
        '',
      ].join('\n'))
      await git(worktree, ['add', '.'], env)
      await git(worktree, ['commit', '-m', label], env)
      return git(worktree, ['rev-parse', 'HEAD'], env)
    }
    mark('prepare six isolated execution/candidate fixtures')
    for (const number of [37, 38, 39, 40, 41, 42]) {
      const worktree = path.join(temp, 'worktrees', `issue-${number}`)
      fs.mkdirSync(path.dirname(worktree), { recursive: true })
      const branch = `issue/${number}-adjudication`
      await git(repo, ['worktree', 'add', '-b', branch, worktree, 'dev'], env)
      const base = await git(worktree, ['rev-parse', 'HEAD'], env)
      const intake = makeIntake(number)
      const slot = { slotId: `slot-${number}`, status: 'granted', spaceId: space.id, issueKey: `${intake.repoKey}#${number}` }
      const acquired = executionStore.acquireSeat({ space, intake, slot })
      const executorSession = `session-executor-${number}`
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
      const candidate = await commitBroken(worktree, `feat: broken candidate for issue ${number}`)
      sessionRows.push({ sessionId: executorSession, parentSessionId: undefined })
      const reviewer = { sessionId: `session-reviewer-${number}` }
      sessionRows.push(reviewer)
      fixtures.push({ number, worktree, branch, base, intake, executionId: acquired.record.id, executorSession, reviewer, candidate })
    }
    check('A02', '六个夹具各自隔离：独立工作树、分支、执行登记与候选提交', '6 fixtures, distinct heads on registered branches',
      fixtures.map(item => ({ number: item.number, branch: item.branch, head: item.candidate.slice(0, 9) })),
      fixtures.length === 6 && new Set(fixtures.map(item => item.candidate)).size === 6 && fixtures.every(item => item.branch === `issue/${item.number}-adjudication` && item.candidate !== item.base))
    record('fixtures.json', fixtures.map(item => ({ number: item.number, branch: item.branch, base: item.base, candidate: item.candidate })))
    const test1 = await runTests(fixtures[0].worktree, env)
    record('test-round-1.txt', `$ ${TEST_COMMAND}\nexit=${test1.exitCode}\n\n${test1.output}`)
    check('A03', '真实 Git 工作树在登记分支，真实测试失败', 'branch, base ancestor, tests exit 1',
      { branch: await git(fixtures[0].worktree, ['symbolic-ref', '--short', 'HEAD'], env), base: fixtures[0].base, head: fixtures[0].candidate, testExit: test1.exitCode },
      (await git(fixtures[0].worktree, ['symbolic-ref', '--short', 'HEAD'], env)) === fixtures[0].branch && test1.exitCode !== 0)

    // Injected loopback stubs: executor deliveries and formal handoffs.
    const deliveries = []
    const seenReturns = new Set()
    const handoffs = []
    server = http.createServer((request, response) => {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        const parsed = JSON.parse(body || '{}')
        if (parsed.kind === 'handoff') {
          handoffs.push({ ...parsed, at: new Date().toISOString() })
          fs.writeFileSync(path.join(rawDir, `handoff-${parsed.role}-${parsed.adjudicationId.slice(0, 13)}.md`), parsed.instruction ?? '')
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ sessionId: parsed.sessionId, outcome: parsed.outcome ?? 'accepted' }))
          return
        }
        deliveries.push({ ...parsed, at: new Date().toISOString() })
        fs.writeFileSync(path.join(rawDir, `return-delivery-${parsed.deliveryId}.md`), parsed.instruction ?? '')
        const outcome = String(parsed.deliveryId ?? '').startsWith('return-') && !seenReturns.has(parsed.deliveryId) ? 'unknown' : 'accepted'
        seenReturns.add(parsed.deliveryId)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ sessionId: parsed.sessionId, outcome }))
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const post = async payload => {
      const response = await fetch(`http://127.0.0.1:${port}/return`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
      return response.json()
    }
    const deliver = async payload => post({ ...payload, kind: 'return' })
    const handoffDeliver = async payload => post({ ...payload, kind: 'handoff', outcome: 'accepted' })

    let nativeSeq = 200
    async function nativeRun(fixture, command, head) {
      nativeSeq += 1
      const test = await runTests(fixture.worktree, env)
      return { sessionId: fixture.executorSession, seq: nativeSeq, command, exitCode: test.exitCode, cwd: fs.realpathSync(fixture.worktree), head, headBefore: head, statusBefore: '' }
    }
    /** Run one stopped review on one fixture: initial review plus two failed repair re-reviews. */
    async function runStoppedReview(fixture) {
      const { reviewer } = fixture
      const started = await startIndependentReview({ space, intake: fixture.intake, executionStore, reviewStore, adjudicationStore, sessionController, executionId: fixture.executionId, reviewer, requirements: requirementsFor(fixture.intake) })
      let result = null
      for (let round = 1; round <= MAX_REVIEW_ROUNDS; round += 1) {
        const head = await git(fixture.worktree, ['rev-parse', 'HEAD'], env)
        const run = await nativeRun(fixture, TEST_COMMAND, head)
        result = await submitReviewRound({
          reviewStore, reviewId: started.record.id, reviewerSessionId: reviewer.sessionId, axes: completedAxes(),
          findings: [{ id: `f${fixture.number}-finding-r${round}-f1`, category: 'requirement-omission', summary: `第 ${round} 轮仍未实现失败现场保留`, evidence: 'onFailure 直接抛错，验收项未覆盖。', location: 'feature.js:3' }],
          tests: [{ command: TEST_COMMAND, summary: '真实测试失败' }],
          nativeTestRuns: [run],
        })
        if (round < MAX_REVIEW_ROUNDS) {
          await requestExecutorFix({ reviewStore, reviewId: started.record.id, deliveryId: `fix-${fixture.number}-${round}`, deliver })
          await commitBroken(fixture.worktree, `fix: incomplete round ${round} of issue ${fixture.number}`)
          await resubmitForReview({ reviewStore, reviewId: started.record.id })
        }
      }
      return { reviewId: started.record.id, result }
    }
    async function startAdj(fixture) {
      return startAdjudication({ space, intake: fixture.intake, executionStore, reviewStore, adjudicationStore, sessionController, reviewId: fixture.reviewId, adjudicator })
    }
    async function tryStartReview(fixture) {
      return startIndependentReview({ space, intake: fixture.intake, executionStore, reviewStore, adjudicationStore, sessionController, executionId: fixture.executionId, reviewer: fixture.reviewer, requirements: requirementsFor(fixture.intake) }).then(() => 'accepted').catch(error => error.code)
    }

    mark('fixture 37: stopped loop, reopen guards, misjudgment')
    const f37 = fixtures[0]
    const review37 = await runStoppedReview(f37)
    f37.reviewId = review37.reviewId
    const last37 = review37.result
    check('A04', '初审与两轮修复复审均未通过即停止，证据为真实测试退出码，不自动放行', 'adjudication-required, 3 rounds, exit 1, no release',
      { status: last37.record.status, rounds: last37.record.rounds.length, loopStopped: last37.loopStopped, release: last37.release, testExit: last37.round.tests[0].exitCode },
      last37.record.status === 'adjudication-required' && last37.record.rounds.length === 3 && last37.loopStopped === true && last37.release === false && last37.round.tests[0].exitCode !== 0)
    const blockedSame = await tryStartReview(f37)
    check('A05', '同一现场（相同候选）不得换会话重新开审', 'REVIEW_SCENE_REOPEN_BLOCKED', blockedSame, blockedSame === 'REVIEW_SCENE_REOPEN_BLOCKED')
    const opened37 = await startAdj(f37)
    const negatives = {}
    for (const who of ['session-executor-37', 'session-reviewer-37', 'session-exec-fork-37', 'session-reviewer-fork']) {
      try { await startAdjudication({ space, intake: f37.intake, executionStore, reviewStore, adjudicationStore, sessionController, reviewId: f37.reviewId, adjudicator: { sessionId: who } }); negatives[who] = 'accepted' } catch (error) { negatives[who] = error.code }
    }
    check('A06', '裁定者独立于原双方：执行者、审查者及其分支均被宿主血缘拒绝', 'four ADJUDICATOR_NOT_INDEPENDENT',
      negatives, Object.values(negatives).every(code => code === 'ADJUDICATOR_NOT_INDEPENDENT'))
    // 换候选但裁定未决（in-progress）同样堵住重新开审。
    await commitBroken(f37.worktree, 'chore: move the candidate on')
    const blockedPending = await tryStartReview(f37)
    check('A07', '未决裁定（in-progress）+ 新候选仍堵住重新开审；既有轮次保留', 'REVIEW_ADJUDICATION_PENDING, rounds kept',
      { blockedPending, rounds: reviewStore.getById(f37.reviewId).rounds.length },
      blockedPending === 'REVIEW_ADJUDICATION_PENDING' && reviewStore.getById(f37.reviewId).rounds.length === 3)
    const misjudged = await submitAdjudication({
      space, adjudicationStore, reviewStore, adjudicationId: opened37.record.id, adjudicatorSessionId: adjudicator.sessionId,
      conclusion: 'misjudged',
      items: [
        { round: 1, findingId: 'f37-finding-r1-f1', summary: '第 1 轮「需求遗漏」拦截不成立', basis: '工单正文只要求失败现场保留；审查者把未要求的验收项当成遗漏（对照工单正文原文）。' },
        { round: 3, findingId: 'f37-finding-r3-f1', summary: '第 3 轮同一拦截仍不成立', basis: '三轮拦截描述相同，均超出工单正文；候选未实现需求另行处理，不在误审裁定放行范围。' },
      ],
      evidence: '对照工单正文与三轮审查台账：被拦截项均要求工单未写的内容，属误审；只记录纠正依据，不放行、不改需求、不重置轮次。',
    })
    check('A08', '误审只记录纠正依据；审查保持停止、轮次不变、无放行无合入授权', 'concluded, review untouched, merge false',
      { status: misjudged.record.status, items: misjudged.record.items.length, reviewStatus: misjudged.review.status, rounds: misjudged.review.rounds.length, release: misjudged.releaseAuthorized, merge: misjudged.mergeAuthorized, gate: reviewMergeGate(misjudged.review).allowed },
      misjudged.record.status === 'concluded' && misjudged.record.conclusion === 'misjudged' && misjudged.review.status === 'adjudication-required' && misjudged.review.rounds.length === 3 && misjudged.releaseAuthorized === false && misjudged.mergeAuthorized === false && reviewMergeGate(misjudged.review).allowed === false)
    const redecide = await startAdj(f37).then(() => 'accepted').catch(error => error.code)
    check('A09', '已终局裁定的审查不得重复裁定（不重置、不重审）', 'ADJUDICATION_ALREADY_CONCLUDED', redecide, redecide === 'ADJUDICATION_ALREADY_CONCLUDED')

    mark('fixture 38: missed-fix return with stable-key discipline')
    const f38 = fixtures[1]
    const review38 = await runStoppedReview(f38)
    f38.reviewId = review38.reviewId
    const opened38 = await startAdj(f38)
    const returnItems = [
      { round: 3, findingId: 'f38-finding-r3-f1', established: true, requiredInIssue: true, blocking: true, summary: '失败现场保留缺失属实且三轮未修复', basis: '对照工单正文验收项、三轮候选与真实测试输出：onFailure 持续抛错，属漏修。' },
    ]
    const deliveriesBefore = deliveries.length
    const returnFirst = await submitAdjudication({
      space, adjudicationStore, reviewStore, adjudicationId: opened38.record.id, adjudicatorSessionId: adjudicator.sessionId,
      conclusion: 'missed-fix', items: returnItems, evidence: '三轮台账与原生测试证据一致，问题属实且未修复。', deliveryId: 'return-38', deliver,
    }).then(value => ({ ok: true, value })).catch(error => ({ ok: false, code: error.code }))
    const record38 = () => adjudicationStore.getById(opened38.record.id)
    check('A10', '稳定键与待核实先于外部效果持久化；未知回执不落定', 'attempts [pending, unknown], RETURN_NOT_ACCEPTED',
      { returnFirst: returnFirst.ok ? 'accepted' : returnFirst.code, attempts: record38().returnAttempts.map(item => `${item.outcome}:${item.deliveryId}`), sent: deliveries.length - deliveriesBefore },
      returnFirst.ok === false && returnFirst.code === 'RETURN_NOT_ACCEPTED'
        && JSON.stringify(record38().returnAttempts.map(item => item.outcome)) === JSON.stringify(['pending', 'unknown'])
        && record38().returnAttempts.every(item => item.deliveryId === 'return-38')
        && deliveries.length - deliveriesBefore === 1)
    const deliverCallsBefore = deliveries.length
    const wrongKey = await submitAdjudication({
      space, adjudicationStore, reviewStore, adjudicationId: opened38.record.id, adjudicatorSessionId: adjudicator.sessionId,
      conclusion: 'missed-fix', items: returnItems, evidence: '三轮台账与原生测试证据一致，问题属实且未修复。', deliveryId: 'return-38-other', deliver,
    }).then(() => 'accepted').catch(error => error.code)
    check('A11', '异键在任何外部效果之前拒绝（发送计数不变）', 'RETURN_DELIVERY_KEY_MISMATCH, no new send',
      { wrongKey, sent: deliveries.length - deliverCallsBefore },
      wrongKey === 'RETURN_DELIVERY_KEY_MISMATCH' && deliveries.length === deliverCallsBefore)
    const missed = await submitAdjudication({
      space, adjudicationStore, reviewStore, adjudicationId: opened38.record.id, adjudicatorSessionId: adjudicator.sessionId,
      conclusion: 'missed-fix', items: returnItems, evidence: '三轮台账与原生测试证据一致，问题属实且未修复。', deliveryId: 'return-38', deliver,
    })
    const returnDeliveries = deliveries.slice(deliveriesBefore)
    check('A12', '同键未知只经原生回执路径重入；accepted 落定 returned，轮次不重置', 'returned, accepted receipt, rounds still 3',
      { status: missed.record.status, delivery: missed.record.delivery, sent: returnDeliveries.length, rounds: missed.review.rounds.length, attempts: missed.record.returnAttempts.map(item => item.outcome) },
      missed.record.status === 'returned' && missed.record.delivery.outcome === 'accepted' && missed.record.delivery.sessionId === 'session-executor-38'
        && returnDeliveries.length === 2 && returnDeliveries.every(item => item.sessionId === 'session-executor-38')
        && fs.existsSync(path.join(rawDir, 'return-delivery-return-38.md')) && /HIVE-ADJUDICATION-RETURN/.test(fs.readFileSync(path.join(rawDir, 'return-delivery-return-38.md'), 'utf8'))
        && missed.review.rounds.length === 3 && missed.mergeAuthorized === false)
    const blockedSameAfterDecision = await tryStartReview(f38)
    check('A13', '终局裁定后回到同一候选重开仍以同一现场拒绝', 'REVIEW_SCENE_REOPEN_BLOCKED', blockedSameAfterDecision, blockedSameAfterDecision === 'REVIEW_SCENE_REOPEN_BLOCKED')

    mark('fixture 39: infeasible handoff delivered to the repository owner')
    const f39 = fixtures[2]
    const review39 = await runStoppedReview(f39)
    f39.reviewId = review39.reviewId
    space.repo.owner = { ...space.repo.owner, sessionId: 'session-owner-39' }
    sessionRows.push({ sessionId: 'session-owner-39', parentSessionId: undefined })
    const opened39 = await startAdj(f39)
    const handoffsBefore = handoffs.length
    const infeasible = await submitAdjudication({
      space, adjudicationStore, reviewStore, adjudicationId: opened39.record.id, adjudicatorSessionId: adjudicator.sessionId,
      conclusion: 'infeasible',
      items: [{ round: 3, findingId: null, summary: '按现有依赖无法满足「失败现场保留」验收项', basis: '三轮实现均受同一运行时约束阻断；工单正文要求与该约束冲突，需要仓库负责人调整方案或需求。' }],
      evidence: '对照工单正文、三轮候选与真实测试输出：方案在当前仓库约束下不可行，交对应仓库负责人。',
      handoffDeliver,
    })
    const ownerHandoffs = handoffs.slice(handoffsBefore)
    check('A14', '方案不可行经正式内部交接送达已登记负责人会话并留回执', 'escalated, handoff delivered to session-owner-39',
      { status: infeasible.record.status, routedTo: infeasible.record.routedTo, handoff: infeasible.record.handoff, sent: ownerHandoffs.map(item => ({ sessionId: item.sessionId, role: item.role })) },
      infeasible.record.status === 'escalated' && infeasible.record.routedTo.role === 'repo-owner' && infeasible.record.routedTo.id === 'owner-1'
        && infeasible.record.handoff.status === 'delivered' && infeasible.record.handoff.sessionId === 'session-owner-39'
        && ownerHandoffs.length === 1 && ownerHandoffs[0].sessionId === 'session-owner-39' && ownerHandoffs[0].role === 'repo-owner'
        && /HIVE-ADJUDICATION-HANDOFF/.test(ownerHandoffs[0].instruction) && /不放行结果、不授权合入、不修改需求/.test(ownerHandoffs[0].instruction))

    mark('fixture 40: ambiguous handoff delivered to the coordinator main session')
    const f40 = fixtures[3]
    const review40 = await runStoppedReview(f40)
    f40.reviewId = review40.reviewId
    const opened40 = await startAdj(f40)
    const ambiguous = await submitAdjudication({
      space, intake: f40.intake, adjudicationStore, reviewStore, adjudicationId: opened40.record.id, adjudicatorSessionId: adjudicator.sessionId,
      conclusion: 'ambiguous',
      items: [{ round: 1, findingId: null, summary: '工单正文两种读法互相冲突', basis: '「失败时必须保留现场」既可读作返回 null 也可读作抛出带现场信息的错误；执行者与审查者按不同读法实现与拦截。' }],
      evidence: '工单正文内部矛盾，按哪种读法验收都会改变需求；交总管请用户澄清需求原文。',
      handoffDeliver,
    })
    check('A15', '需求歧义经正式内部交接送达总管主会话并留回执', 'escalated, handoff delivered to session-main-40',
      { status: ambiguous.record.status, routedTo: ambiguous.record.routedTo, handoff: ambiguous.record.handoff },
      ambiguous.record.status === 'escalated' && ambiguous.record.routedTo.role === 'coordinator'
        && ambiguous.record.handoff.status === 'delivered' && ambiguous.record.handoff.sessionId === 'session-main-40')

    mark('fixture 41: undecidable hands the stopped review to the user')
    const f41 = fixtures[4]
    const review41 = await runStoppedReview(f41)
    f41.reviewId = review41.reviewId
    const opened41 = await startAdj(f41)
    const undecidable = await submitAdjudication({
      space, adjudicationStore, reviewStore, adjudicationId: opened41.record.id, adjudicatorSessionId: adjudicator.sessionId,
      conclusion: 'undecidable',
      items: [{ round: 3, findingId: null, summary: '证据不足以区分漏修与需求歧义', basis: '原生测试输出与工单正文读法互相矛盾且均不可核实，无法在四类结论间取舍。' }],
      evidence: '已核对三轮台账与全部原生测试事件；证据不足以裁定，交用户决定，审查保持停止。',
    })
    check('A16', '无法裁定时交用户，审查继续停止', 'undecidable, review stays stopped',
      { status: undecidable.record.status, reviewStatus: undecidable.review.status, rounds: undecidable.review.rounds.length },
      undecidable.record.status === 'undecidable' && undecidable.review.status === 'adjudication-required' && undecidable.review.rounds.length === 3)
    const retry = await startAdj(f41)
    check('A17', '无法裁定是唯一可再次裁定的结论', 'second in-progress adjudication on fixture 41',
      { retryStatus: retry.record.status, total: adjudicationStore.list().length },
      retry.record.status === 'in-progress' && adjudicationStore.list().length === 6)
    // 同一候选先以同一现场拒绝；移动候选后，未决裁定仍堵住重新开审。
    const blockedSameUndecided = await tryStartReview(f41)
    await commitBroken(f41.worktree, 'chore: move the candidate on for fixture 41')
    const blockedUndecided = await tryStartReview(f41)
    check('A18', '未决（undecidable/in-progress）裁定堵住重新开审（新候选同样拒绝）', 'REVIEW_SCENE_REOPEN_BLOCKED then REVIEW_ADJUDICATION_PENDING',
      { blockedSameUndecided, blockedUndecided },
      blockedSameUndecided === 'REVIEW_SCENE_REOPEN_BLOCKED' && blockedUndecided === 'REVIEW_ADJUDICATION_PENDING')

    mark('fixture 42: infeasible without a locatable owner stays pending')
    const f42 = fixtures[5]
    const review42 = await runStoppedReview(f42)
    f42.reviewId = review42.reviewId
    space.repo.owner = { ...space.repo.owner, sessionId: null }
    const opened42 = await startAdj(f42)
    const handoffsBefore42 = handoffs.length
    const pendingOwner = await submitAdjudication({
      space, adjudicationStore, reviewStore, adjudicationId: opened42.record.id, adjudicatorSessionId: adjudicator.sessionId,
      conclusion: 'infeasible',
      items: [{ round: 3, findingId: null, summary: '按现有依赖无法满足验收项', basis: '三轮实现均受同一约束阻断。' }],
      evidence: '方案在当前仓库约束下不可行，但尚未登记负责人会话，保留待交。',
      handoffDeliver,
    })
    check('A19', '无法定位目标时保留待交、不虚报已通知、不调用交接入口', 'handoff pending with reason, no send',
      { status: pendingOwner.record.status, handoff: pendingOwner.record.handoff, sent: handoffs.length - handoffsBefore42 },
      pendingOwner.record.status === 'escalated' && pendingOwner.record.handoff.status === 'pending' && pendingOwner.record.handoff.sessionId === null
        && /未登记目标会话/.test(pendingOwner.record.handoff.reason) && handoffs.length === handoffsBefore42)

    const reviewsFinal = openReviewStore(path.join(stateDir, 'reviews.json')).list()
    const adjudicationsFinal = openAdjudicationStore(path.join(stateDir, 'adjudications.json')).list()
    record('reviews-final.json', reviewsFinal)
    record('adjudications-final.json', adjudicationsFinal)
    check('A20', '裁定台账与审查台账持久化后重新加载，全部无放行无合入授权', '6 reviews stopped + 7 adjudications, no merge/release',
      {
        reviews: reviewsFinal.map(item => ({ status: item.status, rounds: item.rounds.length, mergeAuthorized: item.mergeAuthorized })),
        adjudications: adjudicationsFinal.map(item => ({ status: item.status, conclusion: item.conclusion, handoff: item.handoff?.status ?? null, mergeAuthorized: item.mergeAuthorized, releaseAuthorized: item.releaseAuthorized })),
      },
      reviewsFinal.length === 6 && reviewsFinal.every(item => item.status === 'adjudication-required' && item.rounds.length === 3 && item.mergeAuthorized === false)
        && adjudicationsFinal.length === 7 && adjudicationsFinal.every(item => item.mergeAuthorized === false && item.releaseAuthorized === false)
        && adjudicationsFinal.some(item => item.status === 'concluded') && adjudicationsFinal.some(item => item.status === 'returned')
        && adjudicationsFinal.filter(item => item.status === 'escalated').length === 3 && adjudicationsFinal.some(item => item.status === 'undecidable')
        && adjudicationsFinal.some(item => item.status === 'in-progress')
        && adjudicationsFinal.filter(item => item.handoff?.status === 'delivered').length === 2 && adjudicationsFinal.filter(item => item.handoff?.status === 'pending').length === 1)

    const mainAfter = { head: await git(repo, ['rev-parse', 'HEAD'], env), status: await git(repo, ['status', '--porcelain=v1'], env) }
    check('A21', '主检出的 HEAD 与工作区状态未被裁定流程改动', 'HEAD and status unchanged',
      { before: mainBefore, after: mainAfter },
      mainBefore.head === mainAfter.head && mainBefore.status === mainAfter.status)
    record('git-log.txt', await git(repo, ['log', '--all', '--oneline', '--decorate', '--graph'], env))

    exitCode = checks.every(item => item.pass) ? 0 : 1
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    const cleaned = args.keepTemp || !fs.existsSync(temp)
    check('A22', '临时工作区与环境回收', 'temp directory removed', { temp, kept: args.keepTemp, cleaned }, cleaned)
  }

  const evidence = {
    runId,
    at: new Date().toISOString(),
    node: process.version,
    command: 'node scripts/run-adjudication-check.mjs',
    exitCode,
    checks,
    summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: checks.filter(item => !item.pass).map(item => item.id) },
    boundaries: [
      'Git 工作树、提交、测试命令、审查台账与裁定台账是真实的；每个裁定结论使用各自隔离的执行/候选夹具。',
      '退回投递与内部交接使用注入的回环 stub；回执按调用顺序先 unknown 后 accepted。',
      '本检查不启动 DSH Host；真实 Host、原生会话血缘与 Agent 工具链由 scripts/run-adjudication-host-check.mjs 覆盖。',
      '未访问远端 GitHub，未合并、推送、评论或关单；审查轮次从未被重置，需求与验收标准未被修改。',
    ],
  }
  fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  process.stdout.write(`checks ${evidence.summary.passed}/${evidence.summary.total}\n`)
  if (evidence.summary.failed.length > 0) process.stdout.write(`failed: ${evidence.summary.failed.join(',')}\n`)
  return exitCode
}

main().then(code => { process.exitCode = code }).catch(error => { process.stderr.write(`${error?.stack ?? error}\n`); process.exitCode = 1 })
