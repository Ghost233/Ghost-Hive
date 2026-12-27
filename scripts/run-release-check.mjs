#!/usr/bin/env node
// Isolated end-to-end check for Ghost Hive T32a (single-repo final PR).
//
// Uses a throwaway /tmp run directory, a real Git repository with a real bare
// "remote" standing in for GitHub (identity-facing origin URL is https while
// an exec interceptor routes fetch to the bare fixture), the real persisted
// intake/execution/review/release stores, and a one-shot local fixture adapter
// implementing the trusted execution-PR adapter contract (push the exact
// reviewed SHA, paginated GET recovery, verifyPrReadback-shaped snapshots,
// same-PR head update). No DSH Host, no model, no real GitHub write, no merge
// and no issue close happen here.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openReleaseStore } from '../plugin/dsh-ghost-hive/lib/release-store.js'
import { startIndependentReview, submitReviewRound } from '../plugin/dsh-ghost-hive/lib/review.js'
import { requestFinalPr, releaseMergeGate } from '../plugin/dsh-ghost-hive/lib/release.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BRANCH = 'issue/38-final-pr'
const TARGET = 'main'
const ORIGIN_URL = 'https://github.com/acme-org/service.git'

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/release'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
  }
  return result
}

function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex') }

async function git(cwd, args, env) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024, env })
  return stdout.trim()
}

/** Route Git fetch to the fixture's local bare remote while preserving FETCH_HEAD and the tracking ref. */
function localFetchExec(localRemote, env) {
  return async (file, args, options) => {
    if (file !== 'git' || !args.includes('fetch')) return execFileAsync(file, args, { ...options, env })
    const fetchIndex = args.indexOf('fetch')
    const remote = args[fetchIndex + 2]
    const refspec = args[fetchIndex + 3]
    const cwd = args[args.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...args.slice(0, fetchIndex), 'fetch', '--no-tags', localRemote, refspec], { ...options, env })
    const branch = refspec.startsWith('refs/heads/') ? refspec.slice('refs/heads/'.length).split(':')[0] : refspec
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'], { env })).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', 'refs/remotes/' + remote + '/' + branch, head], { env })
    return result
  }
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ': 对照原工单、候选提交与运行证据逐项核对。' }]))
}

function snapshotOf(entry) {
  return {
    number: entry.number,
    url: entry.url,
    state: entry.state,
    base: { owner: 'acme-org', repo: 'service' },
    baseRefName: entry.baseRefName,
    head: { owner: 'acme-org', repo: 'service' },
    headRefName: entry.headRefName,
    headSha: entry.headSha,
  }
}

/** One-shot fixture adapter following the trusted contract (verifyPrReadback-shaped snapshots). */
function createFixtureAdapter({ remote, registry, log, mode = null, shared = null } = {}) {
  const calls = []
  const logCall = entry => { calls.push(entry); if (shared) shared.push(entry); fs.appendFileSync(log, JSON.stringify(entry) + '\n') }
  return {
    calls,
    async create(request) {
      logCall({ kind: 'create', candidateCommit: request.candidateCommit, base: request.base, head: request.head, owner: request.owner, repo: request.repo, title: request.title, body: request.body, at: new Date().toISOString() })
      await git(request.worktreePath, ['push', remote, request.candidateCommit + ':refs/heads/' + request.head])
      const number = 100 + registry.length + 1
      const entry = { number, url: 'https://github.com/acme-org/service/pull/' + number, headRefName: request.head, headSha: request.candidateCommit, baseRefName: request.base, state: 'open' }
      registry.push(entry)
      if (mode === 'lag-read' && calls.filter(item => item.kind === 'create').length === 1) return { number, url: entry.url }
      return { number, url: entry.url }
    },
    async read(request) {
      logCall({ kind: 'read', number: request.number, at: new Date().toISOString() })
      if (mode === 'lag-read' && calls.filter(item => item.kind === 'read').length === 1) {
        return { ...snapshotOf({ number: request.number, url: 'https://github.com/acme-org/service/pull/' + request.number, baseRefName: TARGET, headRefName: BRANCH, headSha: '0'.repeat(40), state: 'open' }) }
      }
      const found = registry.find(item => item.number === request.number) ?? null
      return found ? snapshotOf(found) : null
    },
    async find(request) {
      logCall({ kind: 'find', head: request.head, base: request.base, at: new Date().toISOString() })
      return registry
        .filter(item => item.headRefName === request.head && item.baseRefName === request.base)
        .map(snapshotOf)
    },
    async pushHead(request) {
      logCall({ kind: 'pushHead', candidateCommit: request.candidateCommit, head: request.head, at: new Date().toISOString() })
      await git(request.worktreePath, ['push', remote, request.candidateCommit + ':refs/heads/' + request.head])
      for (const item of registry) {
        if (item.headRefName === request.head) item.headSha = request.candidateCommit
      }
    },
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-release-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-release-check-' + runId
  if (!temp.startsWith('/tmp/ghost-hive-release-check-')) throw new Error('unexpected temp path ' + temp)
  const userHome = path.join(temp, 'user-home')
  const dshHome = path.join(temp, 'dsh-home')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'state')
  const remote = path.join(temp, 'remote.git')
  const checkout = path.join(temp, 'workspace', 'checkout')
  const registryFile = path.join(temp, 'pr-registry.json')
  const adapterLog = path.join(temp, 'adapter-calls.jsonl')
  for (const dir of [userHome, dshHome, documents, stateDir, path.dirname(checkout)]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const env = { ...process.env, HOME: userHome, DSH_HOME: dshHome, GIT_CONFIG_NOSYSTEM: '1' }
  const sceneExec = localFetchExec(remote, env)

  const checks = []
  const check = (id, description, expected, actual, pass) => checks.push({ id, description, expected, actual, pass: Boolean(pass) })
  const record = (name, value) => fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  const mark = step => process.stdout.write(step + '\n')

  let exitCode = 1
  try {
    mark('init real git workspace + bare remote fixture')
    await execFileAsync('git', ['init', '--bare', '-b', TARGET, remote], { env, maxBuffer: 8 * 1024 * 1024 })
    fs.mkdirSync(checkout)
    await git(checkout, ['init', '-b', TARGET], env)
    await git(checkout, ['config', 'user.email', 'hive@example.test'], env)
    await git(checkout, ['config', 'user.name', 'Hive Test'], env)
    fs.writeFileSync(path.join(checkout, 'README.md'), '# release check fixture\n')
    await git(checkout, ['add', '.'], env)
    await git(checkout, ['commit', '-m', 'initial'], env)
    await git(checkout, ['remote', 'add', 'origin', remote], env)
    await git(checkout, ['push', 'origin', TARGET], env)
    await git(checkout, ['checkout', '-b', 'dev'], env)
    fs.writeFileSync(path.join(checkout, 'dev.txt'), 'dev base\n')
    await git(checkout, ['add', '.'], env)
    await git(checkout, ['commit', '-m', 'dev base'], env)
    await git(checkout, ['push', 'origin', 'dev'], env)
    const worktree = path.join(temp, 'workspace', 'worktree')
    await git(checkout, ['worktree', 'add', '-b', BRANCH, worktree, 'dev'], env)
    const baseCommit = await git(worktree, ['rev-parse', 'HEAD'], env)
    await git(checkout, ['remote', 'set-url', 'origin', ORIGIN_URL], env)
    const mainBefore = { head: await git(checkout, ['rev-parse', 'HEAD'], env), branch: 'dev', status: await git(checkout, ['status', '--porcelain=v1'], env) }
    const remoteMainInitial = await git(remote, ['rev-parse', TARGET], env)

    check('F01', '隔离 HOME/DSH_HOME/Documents/测试仓/裸远端都在 /tmp 一次性运行目录', 'all under /tmp run directory',
      [userHome, dshHome, documents, checkout, remote].map(item => path.relative(temp, item)),
      [userHome, dshHome, documents, checkout, remote].every(item => item.startsWith(temp + path.sep)))

    const space = {
      id: 'space-1', name: 'Alpha 单仓空间', multiRepoMode: false,
      repo: {
        workspaceId: 'ws-1', workspaceTitle: 'checkout', workspacePath: checkout,
        repoName: 'service', displayName: 'service',
        remote: { name: 'origin', url: ORIGIN_URL, host: 'github.com', owner: 'acme-org', repo: 'service' },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
        devBranch: { name: TARGET, source: 'local', ref: 'refs/heads/' + TARGET, remote: null },
        owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
      },
    }
    const intake = {
      id: 'intake-1', spaceId: 'space-1', spaceName: 'Alpha 单仓空间', mainSessionId: 'session-main-1',
      repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', repoName: 'service', number: 38,
      url: 'https://github.com/acme-org/service/issues/38', title: 'T32a single-repo final PR', labels: ['hive', 'release'],
      takeover: { state: 'taken-over', takenOverAt: '2026-12-21T10:00:00.000Z', sessionId: 'session-main-1', model: null },
      startIntent: { requested: true, requestedAt: '2026-12-21T10:00:01.000Z', sessionId: 'session-main-1', model: null },
      activity: [], createdAt: '2026-12-21T10:00:00.000Z', updatedAt: '2026-12-21T10:00:01.000Z',
    }
    const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
    intakeStore.takeOver({
      space,
      ref: { repoKey: intake.repoKey, host: intake.host, owner: intake.owner, repo: intake.repo, number: intake.number },
      issue: { url: intake.url, title: intake.title, state: 'OPEN', labels: intake.labels, bodyExcerpt: '', bodyTruncated: false, updatedAt: null },
      sessionId: 'session-main-1',
      startRequested: true,
    })
    const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
    const acquired = executionStore.acquireSeat({ space, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: space.id, issueKey: intake.repoKey + '#' + intake.number } })
    const executionId = acquired.record.id
    executionStore.update(executionId, next => {
      next.worktreeId = 'worktree-1'
      next.worktreePath = worktree
      next.branch = BRANCH
      next.baseCommit = baseCommit
      next.status = 'settled'
      next.sessionId = 'session-executor'
      next.originalSessionId = 'session-executor'
      next.sessions = [{ sessionId: 'session-executor', openedAt: '2026-12-21T10:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-21T10:01:01.000Z', workspaceId: 'ws-1' }]
    })
    executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })

    const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
    const releaseStore = openReleaseStore(path.join(stateDir, 'releases.json'))
    const requirements = {
      source: intake.url,
      title: intake.title,
      body: '测试和独立审查通过后只创建一个最终 PR，注明目标、工单、变更、证据和风险；不创建中间集成分支或二次 PR；目标前进冲突时处理冲突并按影响复验。',
    }
    const sessionController = {
      async list() {
        return { items: [
          { sessionId: 'session-executor', parentSessionId: undefined },
          { sessionId: 'session-reviewer', parentSessionId: undefined },
        ] }
      },
    }

    fs.writeFileSync(path.join(worktree, 'feature.js'), 'export const ok = true\n')
    fs.mkdirSync(path.join(worktree, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(worktree, 'tests', 'feature.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('fixture', () => assert.equal(1, 1))\n")
    await git(worktree, ['add', '.'], env)
    await git(worktree, ['commit', '-m', 'feat: verified candidate'], env)
    const candidate = await git(worktree, ['rev-parse', 'HEAD'], env)

    mark('run native tests for evidence')
    let nativeRun
    {
      const headBefore = candidate
      const statusBefore = await git(worktree, ['status', '--porcelain=v1'], env)
      const startedAt = Date.now()
      const { stdout, stderr } = await execFileAsync(process.execPath, ['--test', 'tests/feature.test.mjs'], { cwd: worktree, env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
      nativeRun = { sessionId: 'session-executor', seq: 42, command: 'node --test tests/feature.test.mjs', exitCode: 0, cwd: fs.realpathSync(worktree), head: candidate, headBefore, statusBefore, output: (stdout + stderr).trim(), durationMs: Date.now() - startedAt }
      record('native-test-run.json', nativeRun)
      check('F02', '原生测试在候选工作树真实运行且退出码 0', 'exitCode 0, clean tree, head bound', { exitCode: nativeRun.exitCode, statusBefore, head: nativeRun.head }, nativeRun.exitCode === 0 && statusBefore === '' && nativeRun.head === headBefore)
    }

    mark('independent review passes the candidate (#76 证据门禁默认放行)')
    const started = await startIndependentReview({
      space, intake, executionStore, reviewStore, sessionController, executionId,
      reviewer: { sessionId: 'session-reviewer' }, requirements,
    })
    const reviewResult = await submitReviewRound({
      reviewStore, reviewId: started.record.id, reviewerSessionId: 'session-reviewer',
      axes: completedAxes(), findings: [], tests: [{ command: 'node --test tests/feature.test.mjs' }], nativeTestRuns: [nativeRun], skills: ['simplify-design'],
    })
    check('F03', '独立审查首轮通过（六轴、无问题、原生测试证据）', 'verdict pass, status passed', { verdict: reviewResult.round.verdict, status: reviewResult.record.status, mergeAuthorized: reviewResult.record.mergeAuthorized }, reviewResult.round.verdict === 'pass' && reviewResult.record.status === 'passed' && reviewResult.record.mergeAuthorized === false)

    const registry = []
    const sharedCalls = []
    let adapter = createFixtureAdapter({ remote, registry, log: adapterLog, mode: 'lag-read', shared: sharedCalls })
    const request = overrides => requestFinalPr({ space, intake, intakeStore, executionStore, reviewStore, releaseStore, deliveryAdapter: adapter, targetBranch: TARGET, exec: sceneExec, ...overrides })

    mark('request final PR #1 (read-back lags)')
    const first = await request()
    record('final-pr-first.json', first.record)
    check('F09', '创建回执读回滞后：verifyPrReadback 未通过，保持待核实（有号未匹配）', 'pending, unmatched receipt', { status: first.record.status, receipt: first.record.receipts.at(-1).state, prNumber: first.record.receipts.at(-1).prNumber }, first.record.status === 'pending' && first.record.receipts.at(-1).state === 'unmatched' && first.record.receipts.at(-1).prNumber !== null)

    mark('repeat request recovers read-only (list match), then target conflict holds')
    adapter = createFixtureAdapter({ remote, registry, log: adapterLog, shared: sharedCalls })
    const recovered = await request()
    check('F20', '重复请求只读恢复：唯一匹配后确认创建，零新写', 'created via read-only recovery', { status: recovered.record.status, idSame: recovered.record.id === first.record.id, creates: sharedCalls.filter(item => item.kind === 'create').length }, recovered.record.status === 'created' && recovered.record.id === first.record.id && sharedCalls.filter(item => item.kind === 'create').length === 1)

    const other = path.join(temp, 'workspace', 'other')
    await execFileAsync('git', ['clone', remote, other], { env, maxBuffer: 8 * 1024 * 1024 })
    await git(other, ['config', 'user.email', 'hive@example.test'], env)
    await git(other, ['config', 'user.name', 'Hive Test'], env)
    fs.writeFileSync(path.join(other, 'feature.js'), 'export const ok = "other"\n')
    await git(other, ['add', '.'], env)
    await git(other, ['commit', '-m', 'feat: conflicting advance'], env)
    await git(other, ['push', 'origin', TARGET], env)
    const conflictingHead = await git(other, ['rev-parse', 'HEAD'], env)
    const conflicted = await request()
    record('final-pr-conflict.json', conflicted.record)
    check('F12', '已创建后目标冲突：保持待处置，PR 不回退不关闭不重递', 'held TARGET_CONFLICT', { held: conflicted.held, reason: conflicted.reason, status: conflicted.record.status, creates: sharedCalls.filter(item => item.kind === 'create').length }, conflicted.held === true && conflicted.reason === 'TARGET_CONFLICT' && conflicted.record.status === 'created' && sharedCalls.filter(item => item.kind === 'create').length === 1)

    mark('executor resolves conflict; new candidate re-reviewed; same-PR update')
    await git(worktree, ['fetch', remote, 'refs/heads/main:refs/remotes/origin/main'], env)
    try { await execFileAsync('git', ['-C', worktree, 'merge', 'origin/' + TARGET], { env, maxBuffer: 8 * 1024 * 1024 }) } catch { /* conflict exit 1 expected */ }
    fs.writeFileSync(path.join(worktree, 'feature.js'), 'export const ok = "merged"\n')
    await git(worktree, ['add', '.'], env)
    await git(worktree, ['commit', '-m', 'fix: merge target advance'], env)
    const candidate2 = await git(worktree, ['rev-parse', 'HEAD'], env)
    const status2 = await git(worktree, ['status', '--porcelain=v1'], env)
    const { stdout: t2out, stderr: t2err } = await execFileAsync(process.execPath, ['--test', 'tests/feature.test.mjs'], { cwd: worktree, env, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
    const nativeRun2 = { sessionId: 'session-executor', seq: 43, command: 'node --test tests/feature.test.mjs', exitCode: 0, cwd: fs.realpathSync(worktree), head: candidate2, headBefore: candidate2, statusBefore: status2, output: (t2out + t2err).trim() }
    const started2 = await startIndependentReview({
      space, intake, executionStore, reviewStore, sessionController, executionId,
      reviewer: { sessionId: 'session-reviewer' }, requirements,
    })
    const review2 = await submitReviewRound({
      reviewStore, reviewId: started2.record.id, reviewerSessionId: 'session-reviewer',
      axes: completedAxes(), findings: [], tests: [{ command: 'node --test tests/feature.test.mjs' }], nativeTestRuns: [nativeRun2], skills: ['simplify-design'],
    })
    check('F13', '解决冲突的新候选完成独立复审并通过', 'second review passed at new candidate', { candidateChanged: candidate2 !== candidate, status: review2.record.status }, candidate2 !== candidate && review2.record.status === 'passed')
    const retried = await request()
    record('final-pr-retried.json', retried.record)
    const creates = sharedCalls.filter(item => item.kind === 'create').length
    const pushHeads = sharedCalls.filter(item => item.kind === 'pushHead').length
    check('F04', '同一最终 PR：同 PR 更新落到原号码，全程恰好一次创建', 'updated, same id, one create', { updated: retried.updated, sameId: retried.record.id === first.record.id, number: retried.record.pullRequest.number, creates, pushHeads }, retried.updated === true && retried.record.id === first.record.id && retried.record.pullRequest.number === first.record.receipts.at(-1).prNumber && creates === 1 && pushHeads === 1)
    check('F14', '新候选落到同一 PR（号码不变），候选历史可复查', 'candidateHistory A→B, same number', { history: retried.record.candidateHistory.map(item => [item.from.slice(0, 7), item.to.slice(0, 7)]), number: retried.record.pullRequest.number }, retried.record.candidateHistory.length === 1 && retried.record.candidateHistory[0].from === candidate && retried.record.candidateHistory[0].to === candidate2 && retried.record.pullRequest.head === candidate2)
    const prBody = sharedCalls.find(item => item.kind === 'create').body
    record('final-pr-body.md', prBody)
    check('F05', 'PR 正文注明目标、工单、变更、证据与风险', '五个章节齐全', ['## 目标', '## 工单', '## 变更', '## 证据', '## 风险'].map(section => [section, prBody.includes(section)]), ['## 目标', '## 工单', '## 变更', '## 证据', '## 风险'].every(section => prBody.includes(section)))
    check('F06', '创建不等于合入：登记与门禁均无合入授权', 'mergeAuthorized false, gate denies', { mergeAuthorized: retried.record.mergeAuthorized, gate: releaseMergeGate(retried.record) }, retried.record.mergeAuthorized === false && releaseMergeGate(retried.record).allowed === false)
    const remoteMainAfterFirst = await git(remote, ['rev-parse', TARGET], env)
    check('F07', '递交只推候选精确 SHA，产品分支（main）远端不被本链路改写', 'remote main only externally advanced', { expected: conflictingHead, after: remoteMainAfterFirst }, remoteMainAfterFirst === conflictingHead && remoteMainInitial !== remoteMainAfterFirst)

    mark('duplicate request is reused; unrelated target advance stays reuse')
    const again = await request()
    check('F08', '重复请求复用同一最终 PR，不产生二次递交', 'same record id, still one create', { sameId: again.record.id === retried.record.id, creates: sharedCalls.filter(item => item.kind === 'create').length }, again.record.id === retried.record.id && again.created === false && sharedCalls.filter(item => item.kind === 'create').length === 1)
    fs.writeFileSync(path.join(other, 'unrelated.md'), 'unrelated advance\n')
    await git(other, ['add', '.'], env)
    await git(other, ['commit', '-m', 'docs: unrelated target advance'], env)
    await git(other, ['push', 'origin', TARGET], env)
    const settled = await request()
    record('final-pr-settled.json', settled.record)
    check('F10', '已创建后目标前进：复用同一 PR（targetAdvanced），不重递', 'reused', { sameId: settled.record.id === retried.record.id, status: settled.record.status, targetAdvanced: settled.targetAdvanced === true }, settled.record.id === retried.record.id && settled.record.status === 'created' && settled.created === false)

    const all = releaseStore.list()
    check('F11', '全链路只有一个活跃最终 PR 登记', 'one active release', { total: all.length, active: all.filter(item => item.status === 'created' || item.status === 'pending').length }, all.filter(item => item.status === 'created' || item.status === 'pending').length === 1)
    check('F15', '登记可复查：回执链 + 候选历史 + 无残留写封条', 'receipts/history/seal', { receipts: retried.record.receipts.map(item => item.state), history: retried.record.candidateHistory.length, seal: retried.record.lastWritePhase, pendingUpdate: retried.record.pendingUpdate }, retried.record.receipts.length >= 2 && retried.record.receipts.at(-1).state === 'confirmed' && retried.record.candidateHistory.length === 1 && retried.record.lastWritePhase === null && retried.record.pendingUpdate === null)

    mark('gate checks: target binding, identity mismatch, multi-issue refusal')
    let bindingError = null
    try { await request({ targetBranch: 'dev' }) } catch (error) { bindingError = error }
    check('F19', 'targetBranch 与绑定配置不一致：明确待用户给出目标', 'TARGET_BRANCH_AMBIGUOUS', { code: bindingError?.code ?? null }, bindingError?.code === 'TARGET_BRANCH_AMBIGUOUS')
    await git(worktree, ['remote', 'set-url', 'origin', 'https://github.com/evil-org/other.git'], env)
    let identityError = null
    try { await request() } catch (error) { identityError = error }
    check('F21', '远端身份被替换：#40 get-url --all 核对零 fetch/写拒绝', 'REMOTE_MISMATCH', { code: identityError?.code ?? null }, identityError?.code === 'REMOTE_MISMATCH')
    await git(worktree, ['remote', 'set-url', 'origin', ORIGIN_URL], env)
    intakeStore.takeOver({
      space,
      ref: { repoKey: intake.repoKey, host: intake.host, owner: intake.owner, repo: intake.repo, number: 39 },
      issue: { url: 'https://github.com/acme-org/service/issues/39', title: 'second issue', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: null },
      sessionId: 'session-main-1',
      startRequested: false,
    })
    let multiIssueError = null
    let siblingResult = null
    try { siblingResult = await request() } catch (error) { multiIssueError = error }
    check('F18', '同一仓库第二张未关闭已接管工单：不单独拒绝直提（本单仍复用自身登记）', 'no rejection; own PR reused', { code: multiIssueError?.code ?? null, reused: siblingResult?.reused ?? null }, multiIssueError === null && siblingResult?.reused === true)

    mark('verify main checkout untouched + remote residue check')
    const mainAfter = { head: await git(checkout, ['rev-parse', 'HEAD'], env), branch: (await git(checkout, ['symbolic-ref', '--short', 'HEAD'], env)), status: await git(checkout, ['status', '--porcelain=v1'], env) }
    check('F16', '主检出 HEAD/分支/状态全程不变', 'identical before/after', { before: mainBefore, after: mainAfter }, mainBefore.head === mainAfter.head && mainBefore.branch === mainAfter.branch && mainBefore.status === mainAfter.status)
    const remoteRefs = (await git(remote, ['for-each-ref', '--format=%(refname)'], env)).split('\n')
    check('F17', '远端零越权写入：远端只有夹具候选分支与产品分支', 'remote refs limited', { refs: remoteRefs }, remoteRefs.every(ref => ['refs/heads/main', 'refs/heads/dev', 'refs/heads/' + BRANCH].includes(ref)))

    const evidence = {
      runId, generatedAt: new Date().toISOString(),
      repo: 'Ghost-Hive', issue: 'Ghost-Hive#38', task: 'T32a',
      candidate: { initial: candidate, resolved: candidate2, branch: BRANCH, baseCommit },
      target: { branch: TARGET, conflictingHead },
      spaces: [space], intake,
      executionId, reviewIds: [started.record.id, started2.record.id],
      releases: releaseStore.list(),
      adapterCalls: sharedCalls,
      nativeRuns: [nativeRun, nativeRun2],
      checks,
    }
    record('fixture-inputs.json', { space, intake, requirements, executionId, branch: BRANCH, target: TARGET, baseCommit })
    record('git-log-worktree.txt', await git(worktree, ['log', '--oneline', '--graph', '--all'], env))
    record('releases-final.json', releaseStore.list())
    record('adapter-calls.json', sharedCalls)
    record('evidence.json', evidence)
    fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify({ ...evidence, sha256: sha256(JSON.stringify(evidence)) }, null, 2) + '\n')

    const failed = checks.filter(item => !item.pass)
    mark('checks: ' + (checks.length - failed.length) + '/' + checks.length + ' passed')
    for (const item of failed) mark('FAIL ' + item.id + ': ' + item.description)
    exitCode = failed.length === 0 ? 0 : 1
  } catch (error) {
    mark('ERROR: ' + (error?.stack ?? error))
    exitCode = 1
  } finally {
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  return exitCode
}

main().then(code => { process.exitCode = code }, error => { process.stdout.write('ERROR: ' + (error?.stack ?? error) + '\n'); process.exitCode = 1 })
