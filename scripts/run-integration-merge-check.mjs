#!/usr/bin/env node
// Isolated end-to-end check for Ghost Hive T33b (protected serialized merges into the iteration branch).
//
// Two throwaway bare repositories stand in as remotes: acme-org/service hosts the reused
// same-repo two-child-issue model (issues 21/22, both execution PRs enter the SAME registered
// iteration integration branch), and the independent acme-org/lib hosts issues 31/32 to prove
// cross-repository parallelism. The real persisted stores drive the production execution-PR
// delivery (#40) and the new integration-merge adapter; the gh CLI on PATH is the strict
// synthetic loopback (scripts/fixtures/gh-protected-merge-loopback.mjs) which validates argv,
// records every call and performs REAL merges in the bare remote via
// git merge-tree/commit-tree/update-ref. Formal branches (main/dev) must keep identical refs
// for the whole run. No real GitHub write happens anywhere in this check.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openExecutionPrStore } from '../plugin/dsh-ghost-hive/lib/execution-pr-store.js'
import { openIntegrationMergeStore } from '../plugin/dsh-ghost-hive/lib/integration-merge-store.js'
import { createExecutionPr } from '../plugin/dsh-ghost-hive/lib/execution-pr.js'
import { createGhExecutionPrAdapter } from '../plugin/dsh-ghost-hive/lib/execution-pr-adapter.js'
import { mergeExecutionPr, integrationMergeGate } from '../plugin/dsh-ghost-hive/lib/integration-merge.js'
import { createGhIntegrationMergeAdapter } from '../plugin/dsh-ghost-hive/lib/integration-merge-adapter.js'
import { ensureIterationBranch, prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/integration-merge'), keepTemp: false }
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

/** Route Git fetch to the fixture's local bare remote while preserving real FETCH_HEAD and tracking refs. */
function localFetchExec(localRemote, env) {
  return async (file, args, options) => {
    if (file !== 'git' || !args.includes('fetch')) return execFileAsync(file, args, { ...options, env })
    const fetchIndex = args.indexOf('fetch')
    const remote = args[fetchIndex + 2]
    const branch = args[fetchIndex + 3]
    const cwd = args[args.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...args.slice(0, fetchIndex), 'fetch', '--no-tags', localRemote, branch], { ...options, env })
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'], { env })).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', `refs/remotes/${remote}/${branch}`, head], { env })
    return result
  }
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: `${key}: 对照原工单与候选提交逐项核对。` }]))
}

function writeFakeGh(binDir) {
  const cli = path.join(binDir, 'gh')
  const source = fs.readFileSync(new URL('./fixtures/gh-protected-merge-loopback.mjs', import.meta.url), 'utf8')
  fs.writeFileSync(cli, source, { mode: 0o700 })
  return cli
}

async function seedRepository({ temp, env, name, owner, repo, files }) {
  const remote = path.join(temp, `${name}.git`)
  const seed = path.join(temp, `${name}-seed`)
  const checkout = path.join(temp, `${name}-checkout`)
  await execFileAsync('git', ['init', '--bare', remote], { env })
  await execFileAsync('git', ['-C', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { env })
  fs.mkdirSync(seed)
  await git(seed, ['init', '-b', 'main'], env)
  await git(seed, ['config', 'user.email', 'hive@example.test'], env)
  await git(seed, ['config', 'user.name', 'Hive Test'], env)
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(seed, 'README.md'), `# ${name}\n`)
  await git(seed, ['add', '.'], env)
  await git(seed, ['commit', '-m', 'initial'], env)
  await git(seed, ['remote', 'add', 'origin', remote], env)
  await git(seed, ['push', 'origin', 'main'], env)
  await git(seed, ['checkout', '-b', 'dev'], env)
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(seed, file), content)
  await git(seed, ['add', '.'], env)
  await git(seed, ['commit', '-m', 'dev base'], env)
  await git(seed, ['push', 'origin', 'dev'], env)
  await execFileAsync('git', ['clone', remote, checkout], { env })
  await git(checkout, ['remote', 'set-url', 'origin', `https://github.com/${owner}/${repo}.git`], env)
  await git(checkout, ['config', 'user.email', 'hive@example.test'], env)
  await git(checkout, ['config', 'user.name', 'Hive Test'], env)
  return { remote, seed, checkout: fs.realpathSync(checkout) }
}

function makeSpace({ checkout, owner, repo, spaceId }) {
  return {
    id: spaceId,
    name: `${repo} 空间`,
    multiRepoMode: false,
    repo: {
      workspaceId: `ws-${spaceId}`,
      workspaceTitle: `${repo}-checkout`,
      workspacePath: checkout,
      repoName: repo,
      displayName: repo,
      remote: { name: 'origin', url: `https://github.com/${owner}/${repo}.git`, host: 'github.com', owner, repo },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: `owner-${spaceId}`, role: 'repo-owner', displayName: `${repo} 仓库负责人`, sessionId: null },
    },
  }
}

function makeIntake({ owner, repo, number, title }) {
  return {
    id: `intake-github.com/${owner}/${repo}-${number}`,
    spaceId: `space-${repo}`,
    spaceName: `${repo} 空间`,
    mainSessionId: 'session-main-1',
    repoKey: `github.com/${owner}/${repo}`,
    host: 'github.com',
    owner,
    repo,
    number,
    url: `https://github.com/${owner}/${repo}/issues/${number}`,
    title,
    issueState: 'OPEN',
    parentKey: `github.com/${owner}/${repo}#14`,
    takeover: { state: 'taken-over', takenOverAt: '2026-12-22T02:00:00.000Z', sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-22T02:00:01.000Z', sessionId: 'session-main-1', model: null },
    activity: [],
    createdAt: '2026-12-22T02:00:00.000Z',
    updatedAt: '2026-12-22T02:00:01.000Z',
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-integration-merge-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const keepTemp = args.keepTemp
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-integration-merge-check-${runId}`
  if (!temp.startsWith('/tmp/ghost-hive-integration-merge-check-')) throw new Error(`unexpected temp path ${temp}`)
  const userHome = path.join(temp, 'user-home')
  const binDir = path.join(temp, 'bin')
  const stateDir = path.join(temp, 'state')
  const fakeGhStore = path.join(temp, 'fake-gh-store.json')
  const fakeGhLog = path.join(temp, 'gh-calls.jsonl')
  const rerunLog = path.join(temp, 'rerun-markers.log')
  for (const dir of [userHome, binDir, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFakeGh(binDir)
  const env = { ...process.env, HOME: userHome, GIT_CONFIG_NOSYSTEM: '1', PATH: `${binDir}:${process.env.PATH}`, HIVE_FAKE_GH_LOG: fakeGhLog, HIVE_FAKE_GH_STORE: fakeGhStore, HIVE_RERUN_LOG: rerunLog }

  const checks = []
  const check = (id, description, expected, actual, pass) => checks.push({ id, description, expected, actual, pass: Boolean(pass) })
  const record = (name, value) => fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  const mark = step => process.stdout.write(`${step}\n`)

  let exitCode = 1
  let ghMode = 'ok'
  const ghLog = () => fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  const ghMerges = () => ghLog().filter(call => call.api === 'merge')
  const rerunMarkers = () => fs.existsSync(rerunLog) ? fs.readFileSync(rerunLog, 'utf8') : ''

  // Repository contexts: real persisted stores + real git scenes per repository.
  async function makeRepoContext({ name, owner, repo, spaceId, seedFiles }) {
    const seeded = await seedRepository({ temp, env, name, owner, repo, files: seedFiles })
    const sceneExec = localFetchExec(seeded.remote, env)
    const ctx = {
      name, owner, repo, repoKey: `github.com/${owner}/${repo}`, remote: seeded.remote, checkout: seeded.checkout,
      space: makeSpace({ checkout: seeded.checkout, owner, repo, spaceId }),
      exec: sceneExec, env,
      iterationStore: openIterationStore(path.join(stateDir, `${name}-iterations.json`)),
      worktreeStore: openWorktreeStore(path.join(stateDir, `${name}-worktrees.json`)),
      executionStore: openExecutionStore(path.join(stateDir, `${name}-executions.json`)),
      reviewStore: openReviewStore(path.join(stateDir, `${name}-reviews.json`)),
      prStore: openExecutionPrStore(path.join(stateDir, `${name}-execution-prs.json`)),
      mergeStore: openIntegrationMergeStore(path.join(stateDir, `${name}-merges.json`)),
      iteration: null,
    }
    ctx.adapterEnv = () => ({ ...env, HIVE_FAKE_GH_BARE: ctx.remote, HIVE_FAKE_GH_MODE: ghMode })
    ctx.prAdapter = () => createGhExecutionPrAdapter({ exec: execFileAsync, env: ctx.adapterEnv(), pushUrl: ctx.remote, pushTimeoutMs: 30_000 })
    ctx.mergeAdapter = () => createGhIntegrationMergeAdapter({ exec: execFileAsync, env: ctx.adapterEnv(), pushUrl: ctx.remote })
    return ctx
  }

  async function prepareIssue(ctx, { number, title, changes, tests }) {
    const intake = makeIntake({ owner: ctx.owner, repo: ctx.repo, number, title })
    const slot = { slotId: `slot-${ctx.name}-${number}`, status: 'granted', spaceId: ctx.space.id, issueKey: `${intake.repoKey}#${intake.number}` }
    if (!ctx.iteration) {
      const ensured = await ensureIterationBranch({ space: ctx.space, intake, store: ctx.iterationStore, exec: ctx.exec, env: ctx.env })
      ctx.iteration = ensured.record
      // The registered integration branch exists on the remote from the start (as in production),
      // so delivery read-backs, ls-remote tip checks and protection reads all see the same ref.
      await ctx.exec('git', ['-C', ctx.checkout, 'push', ctx.remote, `refs/heads/${ensured.record.branch}:refs/heads/${ensured.record.branch}`], {})
    }
    const prepared = await prepareIssueWorktree({ space: ctx.space, intake, slot, store: ctx.worktreeStore, iterationStore: ctx.iterationStore, exec: ctx.exec, env: ctx.env })
    const worktreePath = prepared.record.path
    for (const [file, content] of Object.entries(changes)) {
      const full = path.join(worktreePath, file)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, content)
    }
    await ctx.exec('git', ['-C', worktreePath, 'add', '.'], {})
    await ctx.exec('git', ['-C', worktreePath, 'commit', '-m', `feat: ${title}`], {})
    const candidateCommit = (await ctx.exec('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], {})).stdout.trim()
    const acquired = ctx.executionStore.acquireSeat({ space: ctx.space, intake, slot })
    ctx.executionStore.update(acquired.record.id, next => {
      next.worktreePath = worktreePath
      next.branch = prepared.record.branch
      next.baseCommit = prepared.record.baseCommit
      next.status = 'settled'
    })
    const review = ctx.reviewStore.start({
      space: ctx.space, intake, executionId: acquired.record.id, executorSessionId: `session-executor-${number}`,
      worktreePath, branch: prepared.record.branch, baseCommit: prepared.record.baseCommit,
      requirements: { source: intake.url, title: intake.title, body: `工单正文：${title}。` },
      reviewer: { sessionId: `session-reviewer-${number}`, agentId: 'reviewer', model: null },
      candidateCommit,
    })
    ctx.reviewStore.submitRound(review.id, {
      reviewerSessionId: `session-reviewer-${number}`, axes: completedAxes(), findings: [], skills: [],
      changedFiles: Object.keys(changes),
      tests: tests.map(command => ({ command, exitCode: 0, summary: 'fixture evidence', native: { sessionId: `session-executor-${number}`, seq: number, head: candidateCommit, cwd: worktreePath } })),
    })
    const execution = ctx.executionStore.getByIssue(intake.repoKey, intake.number)
    return { intake, slot, prepared, worktreePath, candidateCommit, execution, review: ctx.reviewStore.getByExecution(execution.id), title }
  }

  async function deliverPr(ctx, issue) {
    return createExecutionPr({
      space: ctx.space, intake: issue.intake, executionStore: ctx.executionStore, reviewStore: ctx.reviewStore,
      iterationStore: ctx.iterationStore, prStore: ctx.prStore, prAdapter: ctx.prAdapter(), exec: ctx.exec, env: ctx.env,
    })
  }

  const mergeIssue = (ctx, issue, overrides = {}) => mergeExecutionPr({
    space: ctx.space, intake: issue.intake, executionStore: ctx.executionStore, reviewStore: ctx.reviewStore,
    iterationStore: ctx.iterationStore, prStore: ctx.prStore, mergeStore: ctx.mergeStore,
    mergeAdapter: ctx.mergeAdapter(), exec: ctx.exec, env: ctx.env, ...overrides,
  })
  try {
    mark('scene setup: two bare remotes, real persisted stores, synthetic strict gh on PATH')
    const service = await makeRepoContext({
      name: 'service', owner: 'acme-org', repo: 'service', spaceId: 'space-service',
      seedFiles: { 'module.js': 'export const base = true\nexport const f2 = 2\nexport const f3 = 3\nexport const f4 = 4\nexport const middle = 1\nexport const f6 = 6\nexport const f7 = 7\nexport const f8 = 8\nexport const f9 = 9\nexport const f10 = 10\nexport const f11 = 11\nexport const f12 = 12\n' },
    })
    const lib = await makeRepoContext({
      name: 'lib', owner: 'acme-org', repo: 'lib', spaceId: 'space-lib',
      seedFiles: { 'lib.js': 'export const libBase = true\n', 'util.js': 'export const utilBase = true\n' },
    })
    check('IM01', '隔离运行目录：user-home/state/bin(合成 gh) 与两个裸远端都在 /tmp 一次性目录', 'all under /tmp run directory',
      { temp, userHome: fs.existsSync(userHome), state: fs.existsSync(stateDir), gh: fs.existsSync(path.join(binDir, 'gh')), serviceBare: fs.existsSync(service.remote), libBare: fs.existsSync(lib.remote) },
      fs.existsSync(userHome) && fs.existsSync(stateDir) && fs.existsSync(path.join(binDir, 'gh')) && fs.existsSync(service.remote) && fs.existsSync(lib.remote))

    const formalBefore = {
      serviceMain: await git(service.remote, ['rev-parse', 'refs/heads/main'], env),
      serviceDev: await git(service.remote, ['rev-parse', 'refs/heads/dev'], env),
      libMain: await git(lib.remote, ['rev-parse', 'refs/heads/main'], env),
      libDev: await git(lib.remote, ['rev-parse', 'refs/heads/dev'], env),
    }
    const mainBefore = { head: await git(service.checkout, ['rev-parse', 'HEAD'], env), status: await git(service.checkout, ['status', '--porcelain=v1'], env) }

    mark('repo A (acme-org/service): reuse the same-repo two-child-issue model; prepare and deliver both execution PRs BEFORE any merge')
    const i21 = await prepareIssue(service, {
      number: 21, title: '第一子单',
      changes: { 'module.js': 'export const base = true\nexport const f2 = 2\nexport const f3 = 3\nexport const f4 = 4\nexport const middle = 1\nexport const f6 = 6\nexport const f7 = 7\nexport const f8 = 8\nexport const f9 = 9\nexport const f10 = 10\nexport const f11 = 11\nexport const f12 = 12\nexport const one = 1\n' },
      tests: ['printf "rerun:21\\n" >> "$HIVE_RERUN_LOG"'],
    })
    const i22 = await prepareIssue(service, {
      number: 22, title: '第二子单',
      changes: { 'module.js': 'export const base = true\nexport const f2 = 2\nexport const f3 = 3\nexport const f4 = 4\nexport const middle = 2\nexport const f6 = 6\nexport const f7 = 7\nexport const f8 = 8\nexport const f9 = 9\nexport const f10 = 10\nexport const f11 = 11\nexport const f12 = 12\n' },
      tests: ["grep -q 'export const one = 1' module.js", 'printf "rerun:22\\n" >> "$HIVE_RERUN_LOG"'],
    })
    const d21 = await deliverPr(service, i21)
    const d22 = await deliverPr(service, i22)
    const integrationTipAtDelivery = await git(service.remote, ['rev-parse', `refs/heads/${service.iteration.branch}`], env)
    check('IM02', '两张执行 PR 只进入本轮登记的同一集成分支：base/head/head SHA 全部核对，递交不移动集成 tip', 'both PRs target the one registered iteration branch; tip unchanged',
      {
        pr21: { number: d21.record.pr.number, base: d21.record.verification.baseRefName, head: d21.record.verification.headRefName, headSha: d21.record.verification.headSha },
        pr22: { number: d22.record.pr.number, base: d22.record.verification.baseRefName, head: d22.record.verification.headRefName, headSha: d22.record.verification.headSha },
        iterationBranch: service.iteration.branch, tipAtDelivery: integrationTipAtDelivery, baseline: service.iteration.integrationCommit,
      },
      d21.record.verification.baseRefName === service.iteration.branch && d22.record.verification.baseRefName === service.iteration.branch
        && d21.record.verification.headSha === i21.candidateCommit && d22.record.verification.headSha === i22.candidateCommit
        && d21.record.verification.headRefName === i21.prepared.record.branch && d22.record.verification.headRefName === i22.prepared.record.branch
        && integrationTipAtDelivery === service.iteration.integrationCommit)

    mark('repo B (acme-org/lib): independent repository with two disjoint-file issues')
    const i31 = await prepareIssue(lib, {
      number: 31, title: 'lib 第一单',
      changes: { 'lib.js': 'export const libBase = true\nexport const libOne = 1\n' },
      tests: ['printf "rerun:31\\n" >> "$HIVE_RERUN_LOG"'],
    })
    const i32 = await prepareIssue(lib, {
      number: 32, title: 'lib 第二单',
      changes: { 'util.js': 'export const utilBase = true\nexport const utilTwo = 2\n' },
      tests: ['printf "rerun:32\\n" >> "$HIVE_RERUN_LOG"'],
    })
    const d31 = await deliverPr(lib, i31)
    const d32 = await deliverPr(lib, i32)

    mark('negative-scene candidates of repo A prepared and delivered up front (refusals fire later)')
    // Negative candidates change their OWN file: every earlier module.js region now overlaps the
    // merged hunks, so any module.js edit would (correctly) read as a conflict before the intended
    // gate fires. The conflict negative keeps its module.js edit on purpose.
    const negatives = {}
    for (const spec of [
      ['account', 41],
      ['approval', 42],
      ['checkFail', 43],
      ['protectionUnreadable', 44],
      ['target', 45],
      ['protection404', 51],
      ['protectionUnknownRule', 52],
      ['protectionStrict', 53],
      ['mergeableNull', 54],
    ]) {
      negatives[spec[0]] = await prepareIssue(service, { number: spec[1], title: `负例 ${spec[0]}`, changes: { [`neg-${spec[0]}.js`]: `export const ${spec[0]} = 1\n` }, tests: ['true'] })
      await deliverPr(service, negatives[spec[0]])
    }
    negatives.conflict = await prepareIssue(service, { number: 46, title: '负例 conflict', changes: { 'module.js': 'export const base = true\nexport const f2 = 2\nexport const f3 = 3\nexport const f4 = 4\nexport const middle = 999\nexport const f6 = 6\nexport const f7 = 7\nexport const f8 = 8\nexport const f9 = 9\nexport const f10 = 10\nexport const f11 = 11\nexport const f12 = 12\n' }, tests: ['true'] })
    await deliverPr(service, negatives.conflict)
    negatives.drift = await prepareIssue(service, { number: 48, title: '负例 drift', changes: { 'neg-drift.js': 'export const driftFlag = 1\n' }, tests: ['true'] })
    await deliverPr(service, negatives.drift)
    negatives.tip = await prepareIssue(service, { number: 49, title: '负例 tip-diverged', changes: { 'neg-tip.js': 'export const tipFlag = 1\n' }, tests: ['true'] })
    await deliverPr(service, negatives.tip)
    negatives.evidenceGap = await prepareIssue(service, { number: 47, title: '负例 evidence-gap', changes: { 'neg-evidence.js': 'export const evidenceFlag = 1\n' }, tests: ['true'] })
    negatives.landNoReply = await prepareIssue(service, { number: 50, title: '合并落地但回执丢失', changes: { 'neg-land.js': 'export const landFlag = 1\n' }, tests: ['true'] })
    negatives.landNoReply.prRecord = (await deliverPr(service, negatives.landNoReply)).record

    mark('serial protected merges: repo A chain 21→22 and independent repo B chain 31→32 run concurrently')
    const chainA = async () => [await mergeIssue(service, i21), await mergeIssue(service, i22)]
    const chainB = async () => [await mergeIssue(lib, i31), await mergeIssue(lib, i32)]
    const [[m21, m22], [m31, m32]] = await Promise.all([chainA(), chainB()])
    const mergesAfterPositive = ghMerges().length

    record('merge-records-service.json', service.mergeStore.list())
    record('merge-records-lib.json', lib.mergeStore.list())

    const m21Parents = (await git(service.remote, ['rev-parse', `${m21.record.merge.commit}^1`, `${m21.record.merge.commit}^2`], env)).split('\n')
    check('IM03', '候选 21 受保护合入：远端合并提交是真实 merge（双父=原 tip+候选），tip 读回等于回执，PR 读回 merged', 'verified real merge commit with two parents; tip == receipt; PR merged',
      { mergeCommit: m21.record.merge.commit, parents: m21Parents, baseline: m21.record.merge.baseTipBefore, candidate: i21.candidateCommit, tipAfter: m21.record.merge.baseTipAfter },
      m21.merged === true && m21Parents[0] === m21.record.merge.baseTipBefore && m21Parents[1] === i21.candidateCommit
        && m21.record.merge.baseTipAfter === m21.record.merge.commit
        && m21.record.checks.reused.length === 1 && m21.record.checks.rerun.length === 0)

    const serviceTip = await git(service.remote, ['rev-parse', `refs/heads/${service.iteration.branch}`], env)
    check('IM04', '第二候选基于第一候选合入后的 ACTUAL tip 复核并合入；登记 tip 逐次推进到读回值', 'candidate 22 re-verified on the actual tip left by 21; pinned tip advanced',
      {
        baseTipBefore22: m22.reverify.baseTipBefore, mergeCommit21: m21.record.merge.commit,
        rerun22: m22.reverify.rerun.map(entry => entry.command), affectedBy: m22.reverify.affectedBy,
        remoteTip: serviceTip, iterationCommit: service.iterationStore.getById(service.iteration.id).integrationCommit,
      },
      m22.merged === true && m22.reverify.baseTipBefore === m21.record.merge.commit
        && m22.reverify.rerun.length === 2 && m22.reverify.reused.length === 0
        && m22.reverify.affectedBy.length === 1 && m22.reverify.affectedBy[0].issueKey === 'github.com/acme-org/service#21'
        && serviceTip === m22.record.merge.commit
        && service.iterationStore.getById(service.iteration.id).integrationCommit === m22.record.merge.commit)
    check('IM05', '按影响复验真实执行：22 的复验命令在含 21 改动的试合并工作区里通过并留痕', 'affected checks re-ran on the actual merged state',
      { markers: rerunMarkers() },
      rerunMarkers().includes('rerun:22\n') && !rerunMarkers().includes('rerun:21\n')
        && m22.reverify.rerun.every(entry => entry.exitCode === 0))

    const libTip = await git(lib.remote, ['rev-parse', `refs/heads/${lib.iteration.branch}`], env)
    check('IM06', '独立仓并行且不重跑无关验证：lib 31→32 串行正确，32 与 31 无文件重叠 → 复验原样复用、零重跑', 'repo B chained correctly; disjoint verification reused, never re-run',
      {
        baseTipBefore32: m32.reverify.baseTipBefore, mergeCommit31: m31.record.merge.commit,
        reused32: m32.reverify.reused, rerun32: m32.reverify.rerun, libTip,
      },
      m31.merged === true && m32.merged === true && m32.reverify.baseTipBefore === m31.record.merge.commit
        && m32.reverify.reused.length === 1 && m32.reverify.rerun.length === 0
        && libTip === m32.record.merge.commit
        && !rerunMarkers().includes('rerun:31\n') && !rerunMarkers().includes('rerun:32\n'))

    const again = await mergeIssue(service, i21)
    check('IM07', '同一候选重复合入幂等：只读确认已合入，不再发 merge', 'idempotent, no second gh merge call',
      { againMerged: again.merged, againSettled: again.settled, ghMerges: ghMerges().length },
      again.merged === false && again.settled === true && ghMerges().length === mergesAfterPositive)

    const formalAfter = {
      serviceMain: await git(service.remote, ['rev-parse', 'refs/heads/main'], env),
      serviceDev: await git(service.remote, ['rev-parse', 'refs/heads/dev'], env),
      libMain: await git(lib.remote, ['rev-parse', 'refs/heads/main'], env),
      libDev: await git(lib.remote, ['rev-parse', 'refs/heads/dev'], env),
    }
    check('IM08', '正式分支绝不自动合入：main/dev 远端引用整轮前后一致', 'formal branch refs byte-identical', { formalBefore, formalAfter },
      JSON.stringify(formalBefore) === JSON.stringify(formalAfter))
    mark('negative cases: any mismatch refuses BEFORE any remote write; nothing is auto-merged')
    const refusals = []
    const refuse = async (label, fn) => {
      const mergesBefore = ghMerges().length
      const tipBefore = await git(service.remote, ['rev-parse', `refs/heads/${service.iteration.branch}`], env)
      let code = null
      try { await fn() } catch (error) { code = error?.code ?? 'NO_ERROR' }
      const tipAfter = await git(service.remote, ['rev-parse', `refs/heads/${service.iteration.branch}`], env)
      refusals.push({ label, code, mergeCalls: ghMerges().length - mergesBefore, tipMoved: tipBefore !== tipAfter })
      return code
    }

    ghMode = 'auth-mismatch'
    await refuse('account', () => mergeIssue(service, negatives.account))
    ghMode = 'protection-approval'
    await refuse('protection-approval', () => mergeIssue(service, negatives.approval))
    ghMode = 'check-fail'
    await refuse('protection-check-fail', () => mergeIssue(service, negatives.checkFail))
    ghMode = 'protection-unreadable'
    await refuse('protection-unreadable', () => mergeIssue(service, negatives.protectionUnreadable))
    ghMode = 'protection-404'
    await refuse('protection-404-not-unprotected', () => mergeIssue(service, negatives.protection404))
    ghMode = 'protection-unknown-rule'
    await refuse('protection-unknown-rule', () => mergeIssue(service, negatives.protectionUnknownRule))
    ghMode = 'active-ruleset'
    await refuse('active-ruleset', () => mergeIssue(service, negatives.protectionUnknownRule))
    ghMode = 'protection-strict'
    await refuse('protection-strict-up-to-date', () => mergeIssue(service, negatives.protectionStrict))
    ghMode = 'mergeable-null'
    await refuse('mergeable-null-pending', () => mergeIssue(service, negatives.mergeableNull))
    ghMode = 'ok'

    // Target: the remote PR's own base is moved to the formal branch; the fresh read must refuse.
    {
      const storeDoc = JSON.parse(fs.readFileSync(fakeGhStore, 'utf8'))
      const pr = storeDoc.prs.find(item => item.headRef === negatives.target.prepared.record.branch)
      const originalBase = pr.base
      pr.base = 'main'
      fs.writeFileSync(fakeGhStore, JSON.stringify(storeDoc, null, 2))
      await refuse('target-formal-branch', () => mergeIssue(service, negatives.target))
      pr.base = originalBase
      fs.writeFileSync(fakeGhStore, JSON.stringify(storeDoc, null, 2))
    }

    await refuse('conflict', () => mergeIssue(service, negatives.conflict))
    await refuse('evidence-gap', () => mergeIssue(service, negatives.evidenceGap))

    // Candidate drift: the remote head of the execution branch moves off the reviewed commit.
    {
      const wt = negatives.drift.worktreePath
      const branch = negatives.drift.prepared.record.branch
      fs.writeFileSync(path.join(wt, 'drift.js'), 'export const drift = true\n')
      await service.exec('git', ['-C', wt, 'add', '.'], {})
      await service.exec('git', ['-C', wt, 'commit', '-m', 'chore: unreviewed drift'], {})
      await service.exec('git', ['-C', wt, 'push', service.remote, `HEAD:${branch}`], {})
      await service.exec('git', ['-C', wt, 'reset', '--hard', negatives.drift.candidateCommit], {})
      await service.exec('git', ['-C', wt, 'clean', '-fd'], {})
      await refuse('candidate-drift', () => mergeIssue(service, negatives.drift))
    }

    // Tip divergence: the remote integration branch is moved away from the pinned baseline.
    {
      const pinned = await git(service.remote, ['rev-parse', `refs/heads/${service.iteration.branch}`], env)
      const devSha = await git(service.remote, ['rev-parse', 'refs/heads/dev'], env)
      await execFileAsync('git', ['-C', service.remote, 'update-ref', `refs/heads/${service.iteration.branch}`, devSha], { env })
      await refuse('tip-diverged', () => mergeIssue(service, negatives.tip))
      await execFileAsync('git', ['-C', service.remote, 'update-ref', `refs/heads/${service.iteration.branch}`, pinned], { env })
    }

    record('refusals.json', refusals)
    check('IM09', '十四类负例均在远端写入前拒绝（含生效规则集）', 'fourteen refusal codes, zero merge calls, tip never moved',
      refusals,
      refusals.length === 14 && refusals.every(entry => entry.mergeCalls === 0 && entry.tipMoved === false)
        && refusals.find(entry => entry.label === 'account')?.code === 'ACCOUNT_MISMATCH'
        && refusals.find(entry => entry.label === 'protection-approval')?.code === 'PROTECTION_REQUIRES_APPROVAL'
        && refusals.find(entry => entry.label === 'protection-check-fail')?.code === 'PROTECTION_CHECK_UNSATISFIED'
        && refusals.find(entry => entry.label === 'protection-unreadable')?.code === 'PROTECTION_UNREADABLE'
        && refusals.find(entry => entry.label === 'protection-404-not-unprotected')?.code === 'PROTECTION_UNREADABLE'
        && refusals.find(entry => entry.label === 'protection-unknown-rule')?.code === 'PROTECTION_RULE_UNSUPPORTED'
        && refusals.find(entry => entry.label === 'active-ruleset')?.code === 'PROTECTION_RULE_UNSUPPORTED'
        && refusals.find(entry => entry.label === 'protection-strict-up-to-date')?.code === 'PROTECTION_RULE_UNSUPPORTED'
        && refusals.find(entry => entry.label === 'mergeable-null-pending')?.code === 'MERGEABLE_UNKNOWN'
        && refusals.find(entry => entry.label === 'target-formal-branch')?.code === 'TARGET_MISMATCH'
        && refusals.find(entry => entry.label === 'conflict')?.code === 'CONFLICT_SUSPECTED'
        && refusals.find(entry => entry.label === 'evidence-gap')?.code === 'EVIDENCE_GAP'
        && refusals.find(entry => entry.label === 'candidate-drift')?.code === 'CANDIDATE_MISMATCH'
        && refusals.find(entry => entry.label === 'tip-diverged')?.code === 'ITERATION_TIP_DIVERGED')

    mark('merge landed but the reply was lost: recovery proves parentage read-only, never a second write')
    const landNumber = negatives.landNoReply.prRecord.pr.number
    const mergesBeforeLand = ghMerges().length
    ghMode = 'merge-land-no-reply'
    const landCode = await refuse('land-no-reply', () => mergeIssue(service, negatives.landNoReply))
    ghMode = 'ok'
    const settled50 = await mergeIssue(service, negatives.landNoReply)
    check('IM13', '合并未知窗口：merge 已真实落地但回执丢失 → 保持待核实；只读核对(PR merged+tip+父节点=复验基准+受审候选)后落定，零二次写入', 'uncertain merge settles via read-only parentage proof; no second write',
      {
        landCode,
        retryMerged: settled50.merged,
        retrySettled: settled50.settled,
        mergeCallsForPr: ghMerges().filter(call => call.number === landNumber).length,
        totalMergeCalls: ghMerges().length,
        mergesBeforeLand,
        status: service.mergeStore.findByPrCandidate(negatives.landNoReply.prRecord.id, negatives.landNoReply.candidateCommit)?.status,
      },
      landCode === 'MERGE_UNVERIFIED' && settled50.merged === true && settled50.settled === true
        && ghMerges().filter(call => call.number === landNumber).length === 1
        && ghMerges().length === mergesBeforeLand + 1
        && service.mergeStore.findByPrCandidate(negatives.landNoReply.prRecord.id, negatives.landNoReply.candidateCommit)?.status === 'merged')

    mark('reload persisted stores and re-check the merge chain')
    const reloadedService = openIntegrationMergeStore(path.join(stateDir, 'service-merges.json'))
    const reloadedLib = openIntegrationMergeStore(path.join(stateDir, 'lib-merges.json'))
    const serviceMerges = reloadedService.listByIteration(service.iteration.id)
    const gate = integrationMergeGate(serviceMerges.find(item => item.issueKey === 'github.com/acme-org/service#21'))
    check('IM10', '合并登记持久化可重载：同轮链 baseTipBefore→commit 衔接，merged 语义≠正式分支授权', 'persisted chain intact; gate still denies formal merge',
      {
        service: serviceMerges.map(item => ({ issue: item.issueKey, baseTipBefore: item.merge.baseTipBefore, commit: item.merge.commit })),
        libCount: reloadedLib.list().length, gate,
      },
      serviceMerges.length === 3 && reloadedLib.list().length === 2
        && serviceMerges.slice(1).every((item, index) => item.merge.baseTipBefore === serviceMerges[index].merge.commit)
        && gate.integrated === true && gate.allowed === false && gate.formalMergeAuthorized === false)

    const mainAfter = { head: await git(service.checkout, ['rev-parse', 'HEAD'], env), status: await git(service.checkout, ['status', '--porcelain=v1'], env) }
    check('IM11', '主检出 HEAD 与工作区状态未被合入流程改动', 'main checkout unchanged', { before: mainBefore, after: mainAfter },
      mainBefore.head === mainAfter.head && mainBefore.status === mainAfter.status)

    record('gh-calls.jsonl', fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8') : '')
    record('rerun-markers.log', rerunMarkers())
    record('iteration-service.json', service.iterationStore.getById(service.iteration.id))
    record('integration-tip-log.txt', [
      `baseline: ${service.iteration.integrationCommit}`,
      `after 21: ${m21.record.merge.commit}`,
      `after 22: ${m22.record.merge.commit}`,
      `lib after 31: ${m31.record.merge.commit}`,
      `lib after 32: ${m32.record.merge.commit}`,
    ].join('\n'))
    exitCode = checks.filter(item => !item.pass).length === 0 ? 0 : 1
  } catch (error) {
    process.stderr.write(`check failed: ${error?.stack ?? error}\n`)
    exitCode = 1
  } finally {
    if (!keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    const kept = fs.existsSync(temp)
    check('IM12', '临时工作区与环境回收', 'temp directory removed', { temp, kept, cleaned: !kept }, !kept)
    const failed = checks.filter(item => !item.pass)
    const summary = {
      runId,
      at: new Date().toISOString(),
      node: process.version,
      git: 'git 2.54.0 (merge-tree --write-tree verified for real bare-repo merge commits)',
      command: 'node scripts/run-integration-merge-check.mjs',
      exitCode,
      checks,
      summary: { total: checks.length, passed: checks.length - failed.length, failed: failed.length },
    }
    fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify(summary, null, 2) + '\n')
    process.stdout.write(`checks: ${checks.length - failed.length}/${checks.length} passed, exit ${exitCode}\n`)
  }
  return exitCode
}

const code = await main()
process.exit(code)
