#!/usr/bin/env node
// Isolated end-to-end check for Ghost Hive T36 (final delivery candidates per repository).
// Q59-Q61, Q63, Q111, Q114's integration-branch path: multi-issue single-repo and cross-repo
// iterations assemble ONE final PR per repository on the pinned integration head; valid
// evidence is reused (never re-run); a target-branch advance re-verifies only the affected
// combinations through real Git diffs; conflicts are handled via explicit resolutions and the
// affected parts re-verified; missing agreed joint scenarios keep complete=false while every
// per-repo candidate stays individually checkable. Three throwaway bare repositories stand in
// as remotes (acme-org/service, acme-org/other, acme-org/web); the gh CLI on PATH is the strict
// synthetic loopback with a repo-scoped issue/event world; merges land as real git commits in
// the bare remotes; final PRs are delivered through the real #40 gh adapter with a fixture
// push redirect. No real GitHub write; no formal-branch merge ever happens here (#46/#47).
import fs from 'node:fs'
import os from 'node:os'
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
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openIntegrationMergeStore } from '../plugin/dsh-ghost-hive/lib/integration-merge-store.js'
import { openIntegrationSettleStore } from '../plugin/dsh-ghost-hive/lib/integration-settle-store.js'
import { openFinalCandidateStore } from '../plugin/dsh-ghost-hive/lib/final-candidate-store.js'
import { createExecutionPr } from '../plugin/dsh-ghost-hive/lib/execution-pr.js'
import { createGhExecutionPrAdapter } from '../plugin/dsh-ghost-hive/lib/execution-pr-adapter.js'
import { mergeExecutionPr } from '../plugin/dsh-ghost-hive/lib/integration-merge.js'
import { createGhIntegrationMergeAdapter } from '../plugin/dsh-ghost-hive/lib/integration-merge-adapter.js'
import { settleIntegrationMerge } from '../plugin/dsh-ghost-hive/lib/integration-settle.js'
import { createGhIntegrationSettleAdapter } from '../plugin/dsh-ghost-hive/lib/integration-settle-adapter.js'
import { assembleFinalCandidate, finalCandidateGate } from '../plugin/dsh-ghost-hive/lib/final-candidate.js'
import { openJointSource } from '../plugin/dsh-ghost-hive/lib/joint-source.js'
import { ensureIterationBranch, prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/final-candidate'), keepTemp: false }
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

/**
 * Route Git commands of one repository to its throwaway bare remote: fetch keeps the real
 * FETCH_HEAD and tracking refs, and the fake GitHub URL is rewritten everywhere else
 * (ls-remote, clone) so the delivery module's real read-only Git operations work without
 * network and without touching the raw origin URL (existing modules assert the raw identity).
 */
function localRemoteExec(localRemote, fakeUrl, env) {
  return async (file, args, options) => {
    const rewritten = file === 'git' ? args.map(arg => (arg === fakeUrl ? localRemote : arg)) : args
    if (file !== 'git' || !rewritten.includes('fetch')) return execFileAsync(file, rewritten, { ...options, env: options?.env ?? env })
    const fetchIndex = rewritten.indexOf('fetch')
    const remote = rewritten[fetchIndex + 2]
    const branch = rewritten[fetchIndex + 3]
    const cwd = rewritten[rewritten.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...rewritten.slice(0, fetchIndex), 'fetch', '--no-tags', localRemote, branch], { ...options, env })
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'], { env })).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', 'refs/remotes/' + remote + '/' + branch, head], { env })
    return result
  }
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ': 对照原工单与候选提交逐项核对。' }]))
}

function writeFakeGh(binDir) {
  const cli = path.join(binDir, 'gh')
  const source = fs.readFileSync(new URL('./fixtures/gh-protected-merge-loopback.mjs', import.meta.url), 'utf8')
  fs.writeFileSync(cli, source, { mode: 0o700 })
  return cli
}

async function seedRepository({ temp, env, name, owner, repo, files }) {
  const remote = path.join(temp, name + '.git')
  const seed = path.join(temp, name + '-seed')
  const checkout = path.join(temp, name + '-checkout')
  await execFileAsync('git', ['init', '--bare', remote], { env })
  await execFileAsync('git', ['-C', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { env })
  fs.mkdirSync(seed)
  await git(seed, ['init', '-b', 'main'], env)
  await git(seed, ['config', 'user.email', 'hive@example.test'], env)
  await git(seed, ['config', 'user.name', 'Hive Test'], env)
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(seed, 'README.md'), '# ' + name + '\n')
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
  await git(checkout, ['remote', 'set-url', 'origin', 'https://github.com/' + owner + '/' + repo + '.git'], env)
  await git(checkout, ['config', 'user.email', 'hive@example.test'], env)
  await git(checkout, ['config', 'user.name', 'Hive Test'], env)
  return { remote, seed, checkout: fs.realpathSync(checkout) }
}

function makeSpace({ checkout, owner, repo, spaceId }) {
  return {
    id: spaceId,
    name: repo + ' 空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-' + spaceId,
      workspaceTitle: repo + '-checkout',
      workspacePath: checkout,
      repoName: repo,
      displayName: repo,
      remote: { name: 'origin', url: 'https://github.com/' + owner + '/' + repo + '.git', host: 'github.com', owner, repo },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-' + spaceId, role: 'repo-owner', displayName: repo + ' 仓库负责人', sessionId: null },
    },
  }
}

function refFor(repoKey, owner, repo, number) {
  return { repoKey, host: 'github.com', owner, repo, number, key: repoKey + '#' + number, url: 'https://github.com/' + owner + '/' + repo + '/issues/' + number }
}

function issueFacts(ref, title) {
  return { url: ref.url, title, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: new Date().toISOString() }
}

function planItem(ref, role, title) {
  return {
    key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number,
    relation: role, title, state: 'OPEN', url: ref.url, ownerIdentity: null, role, included: true,
    readiness: null, missing: [], reason: null, dependencies: [], dependenciesMissing: [], executableScope: null,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-final-candidate-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const keepTemp = args.keepTemp
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = '/tmp/ghost-hive-final-candidate-check-' + runId
  if (!temp.startsWith('/tmp/ghost-hive-final-candidate-check-')) throw new Error('unexpected temp path ' + temp)
  fs.mkdirSync(temp, { recursive: true, mode: 0o700 })
  const userHome = path.join(temp, 'user-home')
  const binDir = path.join(temp, 'bin')
  const stateDir = path.join(temp, 'state')
  const fakeGhStore = path.join(temp, 'fake-gh-store.json')
  const fakeGhLog = path.join(temp, 'gh-calls.jsonl')
  const issueStore = path.join(temp, 'fake-gh-issues.json')
  const trace = path.join(temp, 'evidence-trace.log')
  // Repo-scoped issue world: service#14 is the MAIN issue of a cross-repo iteration; its
  // children live in service (#21, #22), other (#31) and web (#41). Main stays open.
  fs.writeFileSync(issueStore, JSON.stringify({
    nextEventId: 1,
    issues: [
      ...[14, 21, 22, 23].map(number => ({ repo: 'service', number, state: 'open', closedAt: null, events: [] })),
      ...[31].map(number => ({ repo: 'other', number, state: 'open', closedAt: null, events: [] })),
      ...[41].map(number => ({ repo: 'web', number, state: 'open', closedAt: null, events: [] })),
    ],
  }, null, 2))
  for (const dir of [userHome, binDir, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFakeGh(binDir)
  const env = {
    ...process.env, HOME: userHome, GIT_CONFIG_NOSYSTEM: '1', PATH: binDir + ':' + process.env.PATH,
    HIVE_FAKE_GH_LOG: fakeGhLog, HIVE_FAKE_GH_STORE: fakeGhStore,
    HIVE_FAKE_GH_ISSUE_STORE: issueStore, HIVE_FAKE_GH_MAIN_REF: 'github.com/acme-org/service#14',
    HIVE_TRACE: trace,
  }

  const checks = []
  const check = (id, description, expected, actual, pass) => checks.push({ id, description, expected, actual, pass: Boolean(pass) })
  const record = (name, value) => fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  const mark = step => process.stdout.write(step + '\n')
  const traceCount = () => (fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8') : '')
  const issueDoc = () => JSON.parse(fs.readFileSync(issueStore, 'utf8'))
  const findIssue = (repo, number) => issueDoc().issues.find(item => item.repo === repo && item.number === number)
  const issueState = (number, repo = 'service') => (findIssue(repo, number)?.state ?? 'missing')

  let exitCode = 1
  try {
    mark('scene setup: three bare remotes, real persisted stores, synthetic strict gh, repo-scoped issue events')
    async function makeRepoContext({ name, owner, repo, seedFiles }) {
      const seeded = await seedRepository({ temp, env, name, owner, repo, files: seedFiles })
      const fakeUrl = 'https://github.com/' + owner + '/' + repo + '.git'
      const sceneExec = localRemoteExec(seeded.remote, fakeUrl, env)
      const ctx = {
        name, owner, repo, repoKey: 'github.com/' + owner + '/' + repo, fakeUrl,
        remote: seeded.remote, checkout: seeded.checkout, exec: sceneExec, env,
        space: makeSpace({ checkout: seeded.checkout, owner, repo, spaceId: 'space-main' }),
        iterationStore: openIterationStore(path.join(stateDir, name + '-iterations.json')),
        worktreeStore: openWorktreeStore(path.join(stateDir, name + '-worktrees.json')),
        executionStore: openExecutionStore(path.join(stateDir, name + '-executions.json')),
        reviewStore: openReviewStore(path.join(stateDir, name + '-reviews.json')),
        prStore: openExecutionPrStore(path.join(stateDir, name + '-execution-prs.json')),
        intakeStore: openIntakeStore(path.join(stateDir, name + '-intakes.json')),
        mergeStore: openIntegrationMergeStore(path.join(stateDir, name + '-merges.json')),
        settleStore: openIntegrationSettleStore(path.join(stateDir, name + '-settles.json')),
        candidateStore: openFinalCandidateStore(path.join(stateDir, name + '-final-candidates.json')),
        iteration: null,
      }
      ctx.adapterEnv = () => ({ ...env, HIVE_FAKE_GH_BARE: ctx.remote })
      ctx.prAdapter = () => createGhExecutionPrAdapter({ exec: execFileAsync, env: ctx.adapterEnv(), pushUrl: ctx.remote, pushTimeoutMs: 30_000 })
      ctx.mergeAdapter = () => createGhIntegrationMergeAdapter({ exec: execFileAsync, env: ctx.adapterEnv(), pushUrl: ctx.remote })
      ctx.settleAdapter = () => createGhIntegrationSettleAdapter({ exec: execFileAsync, env: ctx.adapterEnv(), pushUrl: ctx.remote })
      return ctx
    }

    const service = await makeRepoContext({
      name: 'service', owner: 'acme-org', repo: 'service',
      seedFiles: { 'module.js': 'export const serviceLineOne = true\nexport const serviceLineTwo = 2\nexport const serviceLineThree = 3\n' },
    })
    const other = await makeRepoContext({
      name: 'other', owner: 'acme-org', repo: 'other',
      seedFiles: { 'other.js': 'export const otherLineOne = true\nexport const otherLineTwo = 2\nexport const otherLineThree = 3\n' },
    })
    const web = await makeRepoContext({
      name: 'web', owner: 'acme-org', repo: 'web',
      seedFiles: { 'web.js': 'export const webLineOne = true\nexport const webLineTwo = 2\n' },
    })
    const mainRefService = refFor(service.repoKey, service.owner, service.repo, 14)
    const mainIntake = {
      id: 'intake-' + service.repoKey + '-14',
      spaceId: service.space.id, spaceName: service.space.name, mainSessionId: 'session-main-1',
      repoKey: service.repoKey, host: 'github.com', owner: service.owner, repo: service.repo, number: 14,
      url: mainRefService.url, title: '主单：跨仓迭代最终交付', issueState: 'OPEN',
      takeover: { state: 'taken-over', takenOverAt: '2026-12-22T01:00:00.000Z', sessionId: 'session-main-1', model: null },
      startIntent: { requested: true, requestedAt: '2026-12-22T01:00:01.000Z', sessionId: 'session-main-1', model: null },
      activity: [], createdAt: '2026-12-22T01:00:00.000Z', updatedAt: '2026-12-22T01:00:01.000Z',
    }
    check('FC01', '隔离运行目录：user-home/state/bin(合成 gh)/issue store/证据 trace 与三个裸远端都在 /tmp 一次性目录',
      'all under /tmp run directory',
      {
        temp, userHome: fs.existsSync(userHome), state: fs.existsSync(stateDir),
        gh: fs.existsSync(path.join(binDir, 'gh')), issues: fs.existsSync(issueStore),
        serviceBare: fs.existsSync(service.remote), otherBare: fs.existsSync(other.remote), webBare: fs.existsSync(web.remote),
      },
      fs.existsSync(userHome) && fs.existsSync(stateDir) && fs.existsSync(path.join(binDir, 'gh')) && fs.existsSync(issueStore)
        && fs.existsSync(service.remote) && fs.existsSync(other.remote) && fs.existsSync(web.remote))

    const checkoutBefore = {
      head: await git(service.checkout, ['rev-parse', 'HEAD'], env),
      status: await git(service.checkout, ['status', '--porcelain=v1'], env),
    }

    // Register the trusted parent/child scope per repository (#19 ledger): the root plan in
    // every repository names the SAME main issue service#14 and only that repo's children.
    const childPlanItems = new Map()
    function trustChild(ctx, number, title, parentRef) {
      const childRef = refFor(ctx.repoKey, ctx.owner, ctx.repo, number)
      const rootItem = planItem(parentRef, 'root', '主单：跨仓迭代最终交付')
      const childItem = planItem(childRef, 'child', title)
      childPlanItems.set(childItem.key, childItem)
      const plan = {
        version: 1, generatedAt: new Date().toISOString(),
        scope: { mode: 'all', selected: [], excluded: [] },
        items: [rootItem, ...childPlanItems.values()],
        ignored: [], ignoredTotal: 0,
      }
      ctx.intakeStore.takeOverPlan({
        space: ctx.space, rootRef: parentRef, rootIssue: issueFacts(parentRef, '主单：跨仓迭代最终交付'),
        plan, included: [{ item: childItem, ref: childRef, issue: issueFacts(childRef, title) }],
        sessionId: 'session-main-1', startRequested: true, claimMainSession: false,
      })
      return childRef
    }

    async function prepareIssue(ctx, { number, title, changes, parentRef, testCommand = 'true' }) {
      const intake = {
        id: 'intake-' + ctx.repoKey + '-' + number, spaceId: ctx.space.id, spaceName: ctx.space.name, mainSessionId: 'session-main-1',
        repoKey: ctx.repoKey, host: 'github.com', owner: ctx.owner, repo: ctx.repo, number,
        url: 'https://github.com/' + ctx.owner + '/' + ctx.repo + '/issues/' + number, title, issueState: 'OPEN',
        parentKey: parentRef.key,
        takeover: { state: 'taken-over', takenOverAt: '2026-12-22T02:00:00.000Z', sessionId: 'session-main-1', model: null },
        startIntent: { requested: true, requestedAt: '2026-12-22T02:00:01.000Z', sessionId: 'session-main-1', model: null },
        activity: [], createdAt: '2026-12-22T02:00:00.000Z', updatedAt: '2026-12-22T02:00:01.000Z',
      }
      trustChild(ctx, number, title, parentRef)
      const slot = { slotId: 'slot-' + ctx.name + '-' + number, status: 'granted', spaceId: ctx.space.id, issueKey: intake.repoKey + '#' + intake.number }
      if (!ctx.iteration) {
        const ensured = await ensureIterationBranch({ space: ctx.space, intake, store: ctx.iterationStore, exec: ctx.exec, env: ctx.env })
        ctx.iteration = ensured.record
        await ctx.exec('git', ['-C', ctx.checkout, 'push', ctx.remote, 'refs/heads/' + ensured.record.branch + ':refs/heads/' + ensured.record.branch], {})
      }
      const prepared = await prepareIssueWorktree({ space: ctx.space, intake, slot, store: ctx.worktreeStore, iterationStore: ctx.iterationStore, exec: ctx.exec, env: ctx.env })
      const worktreePath = prepared.record.path
      for (const [file, content] of Object.entries(changes)) {
        const full = path.join(worktreePath, file)
        fs.mkdirSync(path.dirname(full), { recursive: true })
        fs.writeFileSync(full, content)
      }
      await ctx.exec('git', ['-C', worktreePath, 'add', '.'], {})
      await ctx.exec('git', ['-C', worktreePath, 'commit', '-m', 'feat: ' + title], {})
      const candidateCommit = (await ctx.exec('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], {})).stdout.trim()
      const acquired = ctx.executionStore.acquireSeat({ space: ctx.space, intake, slot })
      ctx.executionStore.update(acquired.record.id, next => {
        next.worktreePath = worktreePath
        next.branch = prepared.record.branch
        next.baseCommit = prepared.record.baseCommit
        next.status = 'settled'
      })
      const review = ctx.reviewStore.start({
        space: ctx.space, intake, executionId: acquired.record.id, executorSessionId: 'session-executor-' + ctx.name + '-' + number,
        worktreePath, branch: prepared.record.branch, baseCommit: prepared.record.baseCommit,
        requirements: { source: intake.url, title: intake.title, body: '工单正文：' + title + '。' },
        reviewer: { sessionId: 'session-reviewer-' + ctx.name + '-' + number, agentId: 'reviewer', model: null },
        candidateCommit,
      })
      ctx.reviewStore.submitRound(review.id, {
        reviewerSessionId: 'session-reviewer-' + ctx.name + '-' + number, axes: completedAxes(), findings: [], skills: [],
        changedFiles: Object.keys(changes),
        tests: [{ command: testCommand, exitCode: 0, summary: 'fixture evidence', native: { sessionId: 'session-executor-' + ctx.name + '-' + number, seq: number, head: candidateCommit, cwd: worktreePath } }],
      })
      const execution = ctx.executionStore.getByIssue(intake.repoKey, intake.number)
      return { intake, prepared, worktreePath, candidateCommit, execution, review: ctx.reviewStore.getByExecution(execution.id), title }
    }

    const deliverPr = (ctx, issue) => createExecutionPr({
      space: ctx.space, intake: issue.intake, executionStore: ctx.executionStore, reviewStore: ctx.reviewStore,
      iterationStore: ctx.iterationStore, prStore: ctx.prStore, prAdapter: ctx.prAdapter(), exec: ctx.exec, env: ctx.env,
    })

    const mergeIssue = (ctx, issue) => mergeExecutionPr({
      space: ctx.space, intake: issue.intake, executionStore: ctx.executionStore, reviewStore: ctx.reviewStore,
      iterationStore: ctx.iterationStore, prStore: ctx.prStore, mergeStore: ctx.mergeStore,
      mergeAdapter: ctx.mergeAdapter(), exec: ctx.exec, env: ctx.env,
    })

    const settleIssue = (ctx, issue, mergeRecordId) => settleIntegrationMerge({
      space: ctx.space, intake: issue.intake, intakeStore: ctx.intakeStore,
      iterationStore: ctx.iterationStore, mergeStore: ctx.mergeStore, settleStore: ctx.settleStore,
      settleAdapter: ctx.settleAdapter(), mergeRecordId, exec: ctx.exec, env: ctx.env,
    })

    /** Advance the formal target branch (dev) of one bare remote with explicit file contents. */
    async function advanceRemoteDev(ctx, mutations, message) {
      const dir = path.join(temp, ctx.name + '-advance')
      await execFileAsync('git', ['clone', '--quiet', ctx.remote, dir], { env })
      try {
        await execFileAsync('git', ['-C', dir, 'checkout', '--quiet', 'dev'], { env })
        for (const { file, content } of mutations) fs.writeFileSync(path.join(dir, file), content)
        await execFileAsync('git', ['-C', dir, '-c', 'user.name=Target', '-c', 'user.email=target@localhost', 'commit', '-a', '-m', message], { env })
        await execFileAsync('git', ['-C', dir, 'push', 'origin', 'dev'], { env })
        return (await execFileAsync('git', ['-C', dir, 'rev-parse', 'HEAD'], { env })).stdout.trim()
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }

    const ghLog = () => (fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
    const finalPrCreates = () => ghLog().filter(call => call.api === 'create' && call.base === 'dev')

    const assembleArgs = (ctx, overrides = {}) => ({
      space: ctx.space, intake: mainIntake, repoKey: ctx.repoKey,
      intakeStore: ctx.intakeStore, iterationStore: ctx.iterationStore, mergeStore: ctx.mergeStore,
      reviewStore: ctx.reviewStore, executionStore: ctx.executionStore,
      prStore: ctx.prStore, settleStore: ctx.settleStore,
      candidateStore: ctx.candidateStore, prAdapter: ctx.prAdapter(), exec: ctx.exec, env: ctx.env,
      jointSource: sharedJointSource,
      ...overrides,
    })

    // ---- Round 1: prepare every issue before any merge (the pinned tip must not regress). ----
    mark('round 1: prepare four execution issues across three repositories (trusted ledger + worktrees + reviews + execution PRs)')
    const i21 = await prepareIssue(service, {
      number: 21, title: '服务子单 21', parentRef: mainRefService, testCommand: 'printf s21 >> "$HIVE_TRACE"',
      changes: { 'module.js': 'export const serviceLineOne = true\nexport const serviceLineTwo = 2\nexport const serviceLineThree = 3\nexport const feature21 = 21\n' },
    })
    const i22 = await prepareIssue(service, {
      number: 22, title: '服务子单 22', parentRef: mainRefService, testCommand: 'printf s22 >> "$HIVE_TRACE"',
      changes: { 'module.js': 'export const serviceLineOne = true\nexport const serviceLineTwo = 22\nexport const serviceLineThree = 3\n' },
    })
    const i31 = await prepareIssue(other, {
      number: 31, title: '跨仓子单 31', parentRef: mainRefService, testCommand: 'printf o31 >> "$HIVE_TRACE"',
      changes: { 'other.js': 'export const otherFeature31 = 31\nexport const otherLineTwo = 2\nexport const otherLineThree = 3\n' },
    })
    const i23 = await prepareIssue(service, {
      number: 23, title: '服务子单 23（候选生成后才合入）', parentRef: mainRefService, testCommand: 'printf s23 >> "$HIVE_TRACE"',
      changes: { 'c.txt': 'export const feature23 = 23\n' },
    })
    const i41 = await prepareIssue(web, {
      number: 41, title: '跨仓子单 41', parentRef: mainRefService, testCommand: 'printf w41 >> "$HIVE_TRACE"',
      changes: { 'web.js': 'export const webFeature41 = 41\nexport const webLineTwo = 2\n' },
    })
    i21.prRecord = (await deliverPr(service, i21)).record
    i22.prRecord = (await deliverPr(service, i22)).record
    i23.prRecord = (await deliverPr(service, i23)).record
    i31.prRecord = (await deliverPr(other, i31)).record
    i41.prRecord = (await deliverPr(web, i41)).record
    check('FC02a', '前置：五张执行 PR 经 #40 适配器真实递交（合成 gh 回执 + 读回核验）；#23 已纳入计划但候选生成后才合入', 'five created execution PRs',
      service.prStore.list().concat(other.prStore.list(), web.prStore.list()).map(item => ({ issue: item.issueKey, status: item.status, pr: item.pr })),
      [service, other, web].every(ctx => ctx.prStore.list().length === (ctx === service ? 3 : 1) && ctx.prStore.list().every(item => item.status === 'created')))

    mark('round 2: protected serial merges (#41) into each iteration branch, then receipt settlements (#42)')
    const m21 = await mergeIssue(service, i21)
    const s21 = await settleIssue(service, i21, m21.record.id)
    const m22 = await mergeIssue(service, i22)
    const s22 = await settleIssue(service, i22, m22.record.id)
    const m31 = await mergeIssue(other, i31)
    const s31 = await settleIssue(other, i31, m31.record.id)
    const m41 = await mergeIssue(web, i41)
    const s41 = await settleIssue(web, i41, m41.record.id)
    check('FC02b', '前置：各仓集成头固定（两张 service 执行 PR 串行合入同一集成分支，真实双父合并提交）；子单按 #42 回执关闭',
      'all merges merged and settled on receipts; heads pinned',
      {
        merges: [service, other, web].map(ctx => ctx.mergeStore.list().map(item => ({ issue: item.issueKey, status: item.status }))),
        settles: [service, other, web].map(ctx => ctx.settleStore.list().map(item => ({ issue: item.issueKey, status: item.status }))),
        remoteStates: { 21: issueState(21), 22: issueState(22), 31: issueState(31, 'other'), 41: issueState(41, 'web') },
      },
      s21.settled && s22.settled && s31.settled && s41.settled
        && issueState(21) === 'closed' && issueState(22) === 'closed' && issueState(31, 'other') === 'closed' && issueState(41, 'web') === 'closed')

    mark('round 3: target branches move — other 前进（干净重叠），web 前进（冲突）')
    const otherTip = await advanceRemoteDev(other, [{ file: 'other.js', content: 'export const otherLineOne = true\nexport const otherLineTwo = 2\nexport const otherLineThree = 33\n' }], 'target refreshes other line three')
    const webTip = await advanceRemoteDev(web, [{ file: 'web.js', content: 'export const webTargetHeader = 1\nexport const webLineTwo = 2\n' }], 'target rewrites web header')
    check('FC05a', '前置：两个正式目标分支（dev）在集成头固定后真实前进', 'dev tips advanced past the recorded bases',
      { otherTip, webTip, otherBase: other.iteration.baseCommit, webBase: web.iteration.baseCommit },
      otherTip !== other.iteration.baseCommit && webTip !== web.iteration.baseCommit)

    // ---- Round 4: assemble final delivery candidates per repository (Q60-Q61, Q111). ----
    mark('round 4: 单仓多单 — service 两张执行 PR 只生成一张最终 PR；有效证据全部复用，不重跑')
    const liveHead = ctx => ctx.iterationStore.getById(ctx.iteration.id).integrationCommit
    const repoByKey = { [service.repoKey]: service, [other.repoKey]: other, [web.repoKey]: web }
    const sharedJointSource = openJointSource({
      agreementsFile: path.join(stateDir, 'joint-agreements.json'),
      evidenceFile: path.join(stateDir, 'joint-evidence.json'),
    })
    // The trusted joint source: registered agreements are the ONLY scenario source; evidence
    // binds the exact candidate commit; another repository's side is verified against its
    // CURRENT pinned commit (unobtainable → 待核实).
    // 正式接线纪律：从该空间/主单的候选台账现查（按 spaceId+mainNumber 命中），同仓其它
    // 空间/主单的候选不得充当本轮证据。
    sharedJointSource.pinnedCommit = async ({ spaceId, mainKey, mainNumber, repoKey }) => {
      const ctx = repoByKey[repoKey]
      if (!ctx) return null
      const record = ctx.candidateStore.list().find(item => item.spaceId === spaceId && item.mainNumber === mainNumber)
      return record ? record.headCommit : null
    }
    const jointExpectations = null
    for (const space of [service.space, other.space, web.space]) {
      sharedJointSource.registerAgreement({ spaceId: space.id, mainKey: service.repoKey, mainNumber: 14, jointId: 'J1', summary: '登录链路跨仓联调', repos: [service.repoKey, other.repoKey] })
      sharedJointSource.registerAgreement({ spaceId: space.id, mainKey: service.repoKey, mainNumber: 14, jointId: 'J2', summary: '结算链路跨仓联调', repos: [service.repoKey, other.repoKey] })
      sharedJointSource.registerAgreement({ spaceId: space.id, mainKey: service.repoKey, mainNumber: 14, jointId: 'J3', summary: 'web 链路跨仓联调', repos: [web.repoKey, service.repoKey] })
    }
    const seedJointEvidence = webCommit => {
      sharedJointSource.recordEvidence({ spaceId: service.space.id, mainKey: service.repoKey, mainNumber: 14, jointId: 'J1', repoKey: service.repoKey, command: 'true', exitCode: 0, commit: liveHead(service) })
      sharedJointSource.recordEvidence({ spaceId: service.space.id, mainKey: service.repoKey, mainNumber: 14, jointId: 'J1', repoKey: other.repoKey, command: 'true', exitCode: 0, commit: liveHead(other) })
      sharedJointSource.recordEvidence({ spaceId: service.space.id, mainKey: service.repoKey, mainNumber: 14, jointId: 'J3', repoKey: service.repoKey, command: 'true', exitCode: 0, commit: liveHead(service) })
      sharedJointSource.recordEvidence({ spaceId: service.space.id, mainKey: service.repoKey, mainNumber: 14, jointId: 'J3', repoKey: web.repoKey, command: 'true', exitCode: 0, commit: webCommit })
    }
    seedJointEvidence('0'.repeat(40))
    const traceBeforeService = traceCount().length
    const createsBeforeService = finalPrCreates().length
    const serviceResult = await assembleFinalCandidate(assembleArgs(service))
    const serviceCandidate = serviceResult.record
    const serviceLiveHead = liveHead(service)
    const deliveryRefOf = async (ctx, record) => (await execFileAsync('git', ['ls-remote', ctx.remote, 'refs/heads/' + record.headBranch], { env })).stdout.trim().split(/\s+/)[0]
    check('FC02', '同仓两张执行 PR 集成后仅生成一张最终 PR：确切 SHA 固定在迭代/仓绑定的专用递交分支（绝不用会移动的集成分支当 PR head），base=dev，正文汇总两个执行单的实际提交',
      'exactly one final PR for service pinning the exact SHA on the dedicated delivery branch',
      {
        created: serviceResult.created, status: serviceCandidate.status,
        headCommit: serviceCandidate.headCommit, liveHead: serviceLiveHead,
        headBranch: serviceCandidate.headBranch,
        remoteDeliveryBranch: await deliveryRefOf(service, serviceCandidate),
        sources: serviceCandidate.sources.map(source => source.issueKey),
        finalPrCreates: finalPrCreates().length - createsBeforeService,
        pr: serviceCandidate.pr,
        base: serviceCandidate.targetBranch,
      },
      serviceResult.created === true && serviceCandidate.status === 'prepared'
        && serviceCandidate.headCommit === serviceLiveHead
        && serviceCandidate.headBranch === service.iteration.branch + '-final'
        && await deliveryRefOf(service, serviceCandidate) === serviceCandidate.headCommit
        && serviceCandidate.sources.length === 2
        && finalPrCreates().length - createsBeforeService === 1
        && serviceCandidate.prReadback.baseRefName === 'dev'
        && serviceCandidate.prReadback.headSha === serviceCandidate.headCommit)
    check('FC03', '目标未前进时有效证据不重跑：集成按影响复验与审查测试全部原样复用，证据 trace 零增长',
      'verification.rerun empty, reused non-empty, trace byte-identical across assembly',
      {
        rerun: serviceCandidate.verification.rerun.length,
        reused: serviceCandidate.verification.reused.length,
        traceDelta: traceCount().length - traceBeforeService,
      },
      serviceCandidate.verification.rerun.length === 0 && serviceCandidate.verification.reused.length > 0
        && traceCount().length === traceBeforeService)

    const serviceAgain = await assembleFinalCandidate(assembleArgs(service))
    check('FC08', '无变化的幂等重入：重复生成返回同一登记，不产生第二张最终 PR', 'idempotent re-entry, still one final PR',
      { created: serviceAgain.created, rechecked: serviceAgain.rechecked, sameId: serviceAgain.record.id === serviceCandidate.id, finalPrCreates: finalPrCreates().length - createsBeforeService, records: service.candidateStore.list().length },
      serviceAgain.created === false && serviceAgain.rechecked === false && serviceAgain.record.id === serviceCandidate.id
        && finalPrCreates().length - createsBeforeService === 1 && service.candidateStore.list().length === 1)
    check('FC09', '边界门：prepared 候选只完成递交，从不授予正式分支合入授权（#46/#47 之外）', 'delivery never grants formal-merge authority',
      finalCandidateGate(serviceCandidate),
      finalCandidateGate(serviceCandidate).prepared === true && finalCandidateGate(serviceCandidate).usable === true && finalCandidateGate(serviceCandidate).allowed === false
        && finalCandidateGate(serviceCandidate).formalMergeAuthorized === false)

    mark('round 5: 跨仓 — other 仓单独生成候选；目标前进后仅复验受影响组合')
    const traceBeforeOther = traceCount().length
    const createsBeforeOther = finalPrCreates().length
    const otherResult = await assembleFinalCandidate(assembleArgs(other))
    const otherCandidate = otherResult.record
    const otherLiveHead = liveHead(other)
    check('FC04', '各仓候选可单独核对：other 仓独立生成自己的最终 PR（不同仓、不同登记、不同 PR）',
      'per-repo candidate independently prepared and checkable',
      {
        status: otherCandidate.status, repoKey: otherCandidate.repoKey, pr: otherCandidate.pr,
        headCommit: otherCandidate.headCommit, liveHead: otherLiveHead,
        serviceRecords: service.candidateStore.list().length, otherRecords: other.candidateStore.list().length,
      },
      otherCandidate.status === 'prepared' && otherCandidate.repoKey === other.repoKey
        && otherCandidate.headCommit === otherLiveHead
        && otherCandidate.pr.url.includes('acme-org/other')
        && other.candidateStore.list().length === 1)
    check('FC05', '目标分支前进时仅复验受影响组合：真实 Git 差异（NUL 分隔路径）定位 other.js，只有子单 31 的记录命令重跑，其余证据复用；无冲突仍验证试合并父节点证明最终实际可用性',
      'drift detected; exactly the affected combination re-verified on the real merge',
      {
        changed: otherCandidate.drift.changed, targetTip: otherCandidate.drift.targetTip,
        advancedFiles: otherCandidate.drift.advancedFiles, conflicted: otherCandidate.drift.conflicted,
        rerun: otherCandidate.verification.rerun.map(entry => entry.command),
        reusedCount: otherCandidate.verification.reused.length,
        traceDelta: traceCount().slice(traceBeforeOther),
        headPinned: otherCandidate.headCommit === otherLiveHead,
      },
      otherCandidate.drift.changed === true && otherCandidate.drift.targetTip === otherTip
        && otherCandidate.drift.advancedFiles.length === 1 && otherCandidate.drift.advancedFiles[0] === 'other.js'
        && otherCandidate.drift.conflicted === false
        && otherCandidate.verification.rerun.length === 1
        && otherCandidate.verification.rerun[0].command === 'printf o31 >> "$HIVE_TRACE"'
        && otherCandidate.verification.reused.length === 0
        && traceCount().slice(traceBeforeOther) === 'o31'
        && otherCandidate.headCommit === otherLiveHead)

    mark('round 6: web 仓 — 替换推送地址零写、冲突如实拒绝、显式解决并固定候选')
    const createsBeforeWeb = finalPrCreates().length
    const evilBare = path.join(temp, 'web-evil.git')
    await execFileAsync('git', ['init', '--bare', evilBare], { env })
    await execFileAsync('git', ['-C', web.checkout, 'config', 'remote.origin.pushurl', evilBare], { env })
    let pushUrlCode = 'NO_ERROR'
    try {
      await assembleFinalCandidate(assembleArgs(web))
    } catch (error) { pushUrlCode = error?.code ?? 'NO_ERROR' }
    const evilRefs = (await execFileAsync('git', ['-C', evilBare, 'for-each-ref'], { env })).stdout.trim()
    check('FC06a', '替换生效推送地址（pushurl 指向另一裸仓）：#40 生效推送地址纪律拒绝，零写入、零 PR、零登记',
      'replaced effective push URL refuses with zero writes',
      { code: pushUrlCode, records: web.candidateStore.list().length, finalPrCreates: finalPrCreates().length - createsBeforeWeb, evilRefs },
      pushUrlCode === 'PUSH_URL_MISMATCH' && web.candidateStore.list().length === 0
        && finalPrCreates().length - createsBeforeWeb === 0 && evilRefs === '')
    await execFileAsync('git', ['-C', web.checkout, 'config', '--unset', 'remote.origin.pushurl'], { env })

    let conflictCode = 'NO_ERROR'
    try {
      await assembleFinalCandidate(assembleArgs(web))
    } catch (error) { conflictCode = error?.code ?? 'NO_ERROR' }
    check('FC06b', '目标前进出现冲突且无显式解决时：如实拒绝（CONFLICT_RESOLUTION_REQUIRED），零 PR、零登记，不猜测内容',
      'honest refusal with zero writes',
      { code: conflictCode, records: web.candidateStore.list().length, finalPrCreates: finalPrCreates().length - createsBeforeWeb },
      conflictCode === 'CONFLICT_RESOLUTION_REQUIRED' && web.candidateStore.list().length === 0
        && finalPrCreates().length - createsBeforeWeb === 0)

    let oursCode = 'NO_ERROR'
    try {
      await assembleFinalCandidate(assembleArgs(web, { conflictResolutions: { 'web.js': 'ours' } }))
    } catch (error) { oursCode = error?.code ?? 'NO_ERROR' }
    check('FC06c', '无授权的 ours（以目标侧静默覆盖候选成果）拒绝作为完成；需带授权记录与理由',
      'unauthorized ours refused',
      { code: oursCode, records: web.candidateStore.list().length },
      oursCode === 'UNAUTHORIZED_OURS_RESOLUTION' && web.candidateStore.list().length === 0)

    const traceBeforeWeb = traceCount().length
    const webResult = await assembleFinalCandidate(assembleArgs(web, {
      conflictResolutions: { 'web.js': 'theirs' },
    }))
    const webCandidate = webResult.record
    const resolvedRef = await deliveryRefOf(web, webCandidate)
    check('FC06d', '显式解决冲突：隔离克隆中按策略处理并记录，解决后候选提交固定为双父合并提交，专用递交分支真实存在于远端，受影响部分复验',
      'conflict resolved, affected parts re-verified, resolved candidate pinned and delivered',
      {
        conflicted: webCandidate.drift.conflicted, resolutions: webCandidate.drift.resolutions,
        resolvedCommit: webCandidate.drift.resolvedCommit, headCommit: webCandidate.headCommit,
        headBranch: webCandidate.headBranch, remoteDeliveryBranch: resolvedRef,
        rerun: webCandidate.verification.rerun.map(entry => entry.command),
        traceDelta: traceCount().slice(traceBeforeWeb),
        prHeadSha: webCandidate.prReadback.headSha, prUrl: webCandidate.pr.url,
      },
      webCandidate.drift.conflicted === true
        && webCandidate.drift.resolutions.length === 1 && webCandidate.drift.resolutions[0].path === 'web.js'
        && webCandidate.headCommit === webCandidate.drift.resolvedCommit
        && webCandidate.headBranch === web.iteration.branch + '-final'
        && resolvedRef === webCandidate.headCommit
        && webCandidate.verification.rerun.length === 1
        && webCandidate.verification.rerun[0].command === 'printf w41 >> "$HIVE_TRACE"'
        && traceCount().slice(traceBeforeWeb) === 'w41'
        && webCandidate.prReadback.headSha === webCandidate.headCommit
        && webCandidate.pr.url.includes('acme-org/web'))

    mark('round 7: 约定联调缺口 — 不宣告完成，各仓候选可单独核对')
    const allCandidates = [
      ...service.candidateStore.list(),
      ...other.candidateStore.list(),
      ...web.candidateStore.list(),
    ]
    check('FC07', '缺少约定联调（J2；web 侧 J3 绑定待核实）时不宣告完成：三个仓的候选均 complete=false、缺口如实列出、正文声明不宣告完成，但每仓候选单独可核对',
      'completion never declared without provable joint evidence; per-repo candidates individually checkable',
      allCandidates.map(record => ({
        repoKey: record.repoKey, complete: record.complete,
        jointComplete: record.joint.complete,
        gaps: record.gaps,
        declaresIncomplete: record.body.includes('不宣告完成'),
      })),
      allCandidates.length === 3
        && allCandidates.every(record => record.complete === false && record.joint.complete === false
          && record.gaps.length > 0 && record.body.includes('不宣告完成'))
        && allCandidates.every(record => record.repoKey === web.repoKey
          ? record.gaps.some(gap => gap.includes('J3')) && !record.gaps.some(gap => gap.includes('J2'))
          : record.gaps.some(gap => gap.includes('J2'))))

    mark('round 8: 候选生成后现场再变化 — 旧候选立即失效、按影响复验、同一 PR 身份保持')
    const createsBeforeRecheck = finalPrCreates().length
    const m23 = await mergeIssue(service, i23)
    const s23 = await settleIssue(service, i23, m23.record.id)
    const serviceRecheck = await assembleFinalCandidate(assembleArgs(service))
    const serviceLiveHeadAfter = liveHead(service)
    check('FC11', '候选生成后集成头推进：重入检测到变化，旧候选立即失去可使用性并留痕（superseded/rechecked），按实际影响核对后更新固定候选，同一 PR 号保持、禁止第二次 create',
      'stale-on-change, by-impact recheck, same PR identity, no second create',
      {
        settled23: s23.settled,
        rechecked: serviceRecheck.rechecked,
        samePr: serviceRecheck.record.pr.number === serviceCandidate.pr.number,
        finalPrCreates: finalPrCreates().length - createsBeforeRecheck,
        sources: serviceRecheck.record.sources.map(source => source.issueKey),
        headCommit: serviceRecheck.record.headCommit, liveHead: serviceLiveHeadAfter,
        stale: serviceRecheck.record.stale,
        history: serviceRecheck.record.history.map(entry => entry.event),
        gateUsable: finalCandidateGate(serviceRecheck.record).usable,
      },
      s23.settled === true
        && serviceRecheck.rechecked === true
        && serviceRecheck.record.pr.number === serviceCandidate.pr.number
        && finalPrCreates().length - createsBeforeRecheck === 0
        && serviceRecheck.record.sources.length === 3
        && serviceRecheck.record.headCommit === serviceLiveHeadAfter
        && serviceRecheck.record.stale === false
        && serviceRecheck.record.history.some(entry => entry.event === 'superseded')
        && serviceRecheck.record.history.some(entry => entry.event === 'rechecked')
        && finalCandidateGate(serviceRecheck.record).usable === true)

    const serviceBodyReadback = await service.prAdapter().read({
      worktreePath: service.checkout, host: 'github.com', owner: 'acme-org', repo: 'service',
      number: serviceRecheck.record.pr.number,
    })
    const updateCalls = ghLog().filter(call => call.api === 'update' && call.number === serviceRecheck.record.pr.number)
    check('FC13', '复验更新后远端唯一最终 PR 正文不陈旧：以同一号最小 PATCH（合成 gh 记录 update 调用）更新，远端正文、读回与登记三者一致且指向实际固定 pushedSha',
      'same-number PATCH applied; remote body equals the record and names the actual pinned SHA',
      {
        prNumber: serviceRecheck.record.pr.number,
        updateCalls: updateCalls.length,
        remoteEqualsRecord: serviceBodyReadback.body === serviceRecheck.record.body,
        namesPinnedSha: typeof serviceBodyReadback.body === 'string' && serviceBodyReadback.body.includes(serviceRecheck.record.headCommit),
        headShaMatches: serviceBodyReadback.headSha === serviceRecheck.record.headCommit,
      },
      updateCalls.length >= 1
        && serviceBodyReadback.body === serviceRecheck.record.body
        && typeof serviceBodyReadback.body === 'string' && serviceBodyReadback.body.includes(serviceRecheck.record.headCommit)
        && serviceBodyReadback.headSha === serviceRecheck.record.headCommit)

    // 补齐：web 侧证据绑定其当前固定候选，service 侧证据同步到 service 当前固定候选。
    sharedJointSource.recordEvidence({ spaceId: service.space.id, mainKey: service.repoKey, mainNumber: 14, jointId: 'J3', repoKey: web.repoKey, command: 'true', exitCode: 0, commit: webCandidate.headCommit })
    sharedJointSource.recordEvidence({ spaceId: service.space.id, mainKey: service.repoKey, mainNumber: 14, jointId: 'J3', repoKey: service.repoKey, command: 'true', exitCode: 0, commit: liveHead(service) })
    const webFilled = await assembleFinalCandidate(assembleArgs(web, {
      conflictResolutions: { 'web.js': 'theirs' },
    }))
    check('FC12', '旧联调同 ID 新 SHA 曾待核实；补齐绑定当前固定候选的证据后按影响复验并更新同一登记（web 侧 J3 转为已覆盖）',
      'joint evidence补齐 re-checks in place and verifies the bound scenario',
      {
        rechecked: webFilled.rechecked,
        samePr: webFilled.record.pr.number === webCandidate.pr.number,
        j3: webFilled.record.joint.expectations.find(item => item.id === 'J3'),
        complete: webFilled.record.complete,
      },
      webFilled.rechecked === true
        && webFilled.record.pr.number === webCandidate.pr.number
        && webFilled.record.joint.expectations.find(item => item.id === 'J3').verified === true
        && webFilled.record.joint.complete === true
        && webFilled.record.gaps.length === 0
        && webFilled.record.complete === true)

    mark('round 8: 受影响既有功能核对 — 主单保持开放、绑定工作区未被触碰、既有登记链完好')
    const checkoutAfter = {
      head: await git(service.checkout, ['rev-parse', 'HEAD'], env),
      status: await git(service.checkout, ['status', '--porcelain=v1'], env),
    }
    check('FC10', '既有行为不受影响：主单 service#14 全程开放；绑定主检出 HEAD 与工作区状态逐字节不变；#41/#42 合并与关单登记完好',
      'main issue open; bound checkout untouched; integration chain intact',
      {
        mainState: issueState(14),
        checkoutUntouched: checkoutAfter.head === checkoutBefore.head && checkoutAfter.status === checkoutBefore.status,
        merges: [service, other, web].map(ctx => ctx.mergeStore.list().every(item => item.status === 'merged')),
        settles: [service, other, web].map(ctx => ctx.settleStore.list().every(item => item.status === 'closed')),
      },
      issueState(14) === 'open'
        && checkoutAfter.head === checkoutBefore.head && checkoutAfter.status === checkoutBefore.status
        && [service, other, web].every(ctx => ctx.mergeStore.list().length > 0 && ctx.mergeStore.list().every(item => item.status === 'merged'))
        && [service, other, web].every(ctx => ctx.settleStore.list().every(item => item.status === 'closed')))

    record('service-final-candidate.json', serviceCandidate)
    record('other-final-candidate.json', otherCandidate)
    record('web-final-candidate.json', webCandidate)
    record('issue-states.json', issueDoc())
    record('gh-calls.jsonl', fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8') : '')
    record('evidence-trace.log', traceCount())
    record('main-issue.txt', 'main issue service#14 state: ' + issueState(14) + ' (must be open; closing is #47)')
    exitCode = checks.filter(item => !item.pass).length === 0 ? 0 : 1
  } catch (error) {
    process.stderr.write('check failed: ' + (error?.stack ?? error) + '\n')
    exitCode = 1
  } finally {
    if (!keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    const kept = fs.existsSync(temp)
    check('FC21', '临时工作区与环境回收', 'temp directory removed', { temp, kept, cleaned: !kept }, !kept)
    const failed = checks.filter(item => !item.pass)
    const summary = {
      runId,
      at: new Date().toISOString(),
      node: process.version,
      git: 'git 2.54.0 (real bare-repo merge commits, target-drift diffs, conflict resolutions, synthetic strict gh loopback)',
      command: 'node scripts/run-final-candidate-check.mjs',
      exitCode,
      checks,
      summary: { total: checks.length, passed: checks.length - failed.length, failed: failed.length },
    }
    fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify(summary, null, 2) + '\n')
    process.stdout.write('checks: ' + (checks.length - failed.length) + '/' + checks.length + ' passed, exit ' + exitCode + '\n')
  }
  return exitCode
}

const code = await main()
process.exit(code)
