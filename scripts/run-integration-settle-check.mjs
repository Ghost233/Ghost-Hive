#!/usr/bin/env node
// Isolated end-to-end check for Ghost Hive T33c (close sub-issues on actual integration receipts).
// Round 2: trusted parent/child ledger (#19), full/partial revert retention proofs, PR-type
// rejection, Q29 event-stream attribution, concurrent write seal, cross-repo same-number
// sub-issues. One throwaway bare repository pair stands in as remotes (acme-org/service with
// main issue #14, acme-org/other whose SUB-issue is also numbered 14); the gh CLI on PATH is
// the strict synthetic loopback with a REAL per-issue event stream. No real GitHub write.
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
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openIntegrationMergeStore } from '../plugin/dsh-ghost-hive/lib/integration-merge-store.js'
import { openIntegrationSettleStore } from '../plugin/dsh-ghost-hive/lib/integration-settle-store.js'
import { createExecutionPr } from '../plugin/dsh-ghost-hive/lib/execution-pr.js'
import { createGhExecutionPrAdapter } from '../plugin/dsh-ghost-hive/lib/execution-pr-adapter.js'
import { mergeExecutionPr } from '../plugin/dsh-ghost-hive/lib/integration-merge.js'
import { createGhIntegrationMergeAdapter } from '../plugin/dsh-ghost-hive/lib/integration-merge-adapter.js'
import { settleIntegrationMerge, integrationSettleGate } from '../plugin/dsh-ghost-hive/lib/integration-settle.js'
import { createGhIntegrationSettleAdapter } from '../plugin/dsh-ghost-hive/lib/integration-settle-adapter.js'
import { ensureIterationBranch, prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/integration-settle'), keepTemp: false }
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

function refFor(repoKey, owner, repo, number) {
  return {
    repoKey, host: 'github.com', owner, repo, number,
    key: `${repoKey}#${number}`,
    url: `https://github.com/${owner}/${repo}/issues/${number}`,
  }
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
  if (args.help) { process.stdout.write('Usage: node scripts/run-integration-settle-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const keepTemp = args.keepTemp
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-integration-settle-check-${runId}`
  if (!temp.startsWith('/tmp/ghost-hive-integration-settle-check-')) throw new Error(`unexpected temp path ${temp}`)
  fs.mkdirSync(temp, { recursive: true, mode: 0o700 })
  const userHome = path.join(temp, 'user-home')
  const binDir = path.join(temp, 'bin')
  const stateDir = path.join(temp, 'state')
  const fakeGhStore = path.join(temp, 'fake-gh-store.json')
  const fakeGhLog = path.join(temp, 'gh-calls.jsonl')
  const issueStore = path.join(temp, 'fake-gh-issues.json')
  // Repo-scoped issue world: service#14 is the MAIN issue (must stay open); other#14 is a
  // SUB-issue with the same number in another repository (cross-repo same-number case).
  fs.writeFileSync(issueStore, JSON.stringify({
    nextEventId: 1,
    issues: [
      ...[14, 21, 22, 23, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 98, 99].map(number => ({ repo: 'service', number, state: 'open', closedAt: null, events: [] })),
      { repo: 'other', number: 14, state: 'open', closedAt: null, events: [] },
    ],
  }, null, 2))
  for (const dir of [userHome, binDir, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFakeGh(binDir)
  const env = {
    ...process.env, HOME: userHome, GIT_CONFIG_NOSYSTEM: '1', PATH: `${binDir}:${process.env.PATH}`,
    HIVE_FAKE_GH_LOG: fakeGhLog, HIVE_FAKE_GH_STORE: fakeGhStore,
    HIVE_FAKE_GH_ISSUE_STORE: issueStore, HIVE_FAKE_GH_MAIN_REF: 'github.com/acme-org/service#14',
  }

  const checks = []
  const check = (id, description, expected, actual, pass) => checks.push({ id, description, expected, actual, pass: Boolean(pass) })
  const record = (name, value) => fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  const mark = step => process.stdout.write(`${step}\n`)
  const issueDoc = () => JSON.parse(fs.readFileSync(issueStore, 'utf8'))
  const saveIssueDoc = doc => fs.writeFileSync(issueStore, JSON.stringify(doc, null, 2))
  const findIssue = (repo, number) => issueDoc().issues.find(item => item.repo === repo && item.number === number)
  const issueState = (number, repo = 'service') => findIssue(repo, number)?.state ?? 'missing'
  /** Human/foreign actions happen in the remote truth, outside any Hive write. */
  function humanAction(number, event, actor, repo = 'service') {
    const doc = issueDoc()
    const target = doc.issues.find(item => item.repo === repo && item.number === number)
    const at = new Date().toISOString()
    target.events.push({ id: doc.nextEventId++, event, actor, at })
    if (event === 'closed') { target.state = 'closed'; target.closedAt = at }
    if (event === 'reopened') { target.state = 'open'; target.closedAt = null }
    saveIssueDoc(doc)
  }

  let exitCode = 1
  let ghMode = 'ok'
  const ghLog = () => fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  const issueCloses = (number, repo = 'service') => ghLog().filter(call => call.api === 'issue-close' && call.repo === repo && call.number === number)
  const issueTouches = (number, repo = 'service') => ghLog().filter(call => ['issue-close', 'issue-view', 'issue-events'].includes(call.api) && call.repo === repo && call.number === number)

  try {
    mark('scene setup: two bare remotes, real persisted stores, synthetic strict gh with repo-scoped issue events')
    async function makeRepoContext({ name, owner, repo, spaceId, seedFiles }) {
      const seeded = await seedRepository({ temp, env, name, owner, repo, files: seedFiles })
      const sceneExec = localFetchExec(seeded.remote, env)
      const ctx = {
        name, owner, repo, repoKey: `github.com/${owner}/${repo}`,
        remote: seeded.remote, checkout: seeded.checkout, exec: sceneExec, env,
        space: makeSpace({ checkout: seeded.checkout, owner, repo, spaceId }),
        iterationStore: openIterationStore(path.join(stateDir, `${name}-iterations.json`)),
        worktreeStore: openWorktreeStore(path.join(stateDir, `${name}-worktrees.json`)),
        executionStore: openExecutionStore(path.join(stateDir, `${name}-executions.json`)),
        reviewStore: openReviewStore(path.join(stateDir, `${name}-reviews.json`)),
        prStore: openExecutionPrStore(path.join(stateDir, `${name}-execution-prs.json`)),
        intakeStore: openIntakeStore(path.join(stateDir, `${name}-intakes.json`)),
        mergeStore: openIntegrationMergeStore(path.join(stateDir, `${name}-merges.json`)),
        settleStore: openIntegrationSettleStore(path.join(stateDir, `${name}-settles.json`)),
        iteration: null,
      }
      ctx.adapterEnv = () => ({ ...env, HIVE_FAKE_GH_BARE: ctx.remote, HIVE_FAKE_GH_MODE: ghMode })
      ctx.prAdapter = () => createGhExecutionPrAdapter({ exec: execFileAsync, env: ctx.adapterEnv(), pushUrl: ctx.remote, pushTimeoutMs: 30_000 })
      ctx.mergeAdapter = () => createGhIntegrationMergeAdapter({ exec: execFileAsync, env: ctx.adapterEnv(), pushUrl: ctx.remote })
      ctx.settleAdapter = () => createGhIntegrationSettleAdapter({ exec: execFileAsync, env: ctx.adapterEnv(), pushUrl: ctx.remote })
      return ctx
    }

    const service = await makeRepoContext({
      name: 'service', owner: 'acme-org', repo: 'service', spaceId: 'space-service',
      seedFiles: { 'module.js': 'export const base = true\nexport const f2 = 2\nexport const f3 = 3\nexport const f4 = 4\nexport const middle = 1\nexport const f6 = 6\nexport const f7 = 7\nexport const f8 = 8\nexport const f9 = 9\nexport const f10 = 10\nexport const f11 = 11\nexport const f12 = 12\n' },
    })
    const other = await makeRepoContext({
      name: 'other', owner: 'acme-org', repo: 'other', spaceId: 'space-other',
      seedFiles: { 'other.js': 'export const otherBase = true\n' },
    })
    const mainRefService = refFor(service.repoKey, service.owner, service.repo, 14)
    check('SC01', '隔离运行目录：user-home/state/bin(合成 gh)/repo-scoped issue store 与两个裸远端都在 /tmp 一次性目录', 'all under /tmp run directory',
      { temp, userHome: fs.existsSync(userHome), state: fs.existsSync(stateDir), gh: fs.existsSync(path.join(binDir, 'gh')), issues: fs.existsSync(issueStore), serviceBare: fs.existsSync(service.remote), otherBare: fs.existsSync(other.remote) },
      fs.existsSync(userHome) && fs.existsSync(stateDir) && fs.existsSync(path.join(binDir, 'gh')) && fs.existsSync(issueStore) && fs.existsSync(service.remote) && fs.existsSync(other.remote))

    const formalBefore = {
      serviceMain: await git(service.remote, ['rev-parse', 'refs/heads/main'], env),
      serviceDev: await git(service.remote, ['rev-parse', 'refs/heads/dev'], env),
      otherMain: await git(other.remote, ['rev-parse', 'refs/heads/main'], env),
      otherDev: await git(other.remote, ['rev-parse', 'refs/heads/dev'], env),
    }
    const checkoutBefore = { head: await git(service.checkout, ['rev-parse', 'HEAD'], env), status: await git(service.checkout, ['status', '--porcelain=v1'], env) }

    // Register the trusted parent/child scope (#19 ledger): main as root, the issue as a
    // child. The root plan is CUMULATIVE so every registered child stays in the applicable range.
    const childPlanItems = new Map()
    function trustChild(ctx, number, title, parentRef) {
      const childRef = refFor(ctx.repoKey, ctx.owner, ctx.repo, number)
      const rootItem = planItem(parentRef, 'root', '主单')
      const childItem = planItem(childRef, 'child', title)
      childPlanItems.set(childItem.key, childItem)
      const plan = {
        version: 1, generatedAt: new Date().toISOString(),
        scope: { mode: 'all', selected: [], excluded: [] },
        items: [rootItem, ...childPlanItems.values()],
        ignored: [], ignoredTotal: 0,
      }
      ctx.intakeStore.takeOverPlan({
        space: ctx.space, rootRef: parentRef, rootIssue: issueFacts(parentRef, '主单'), plan,
        included: [{ item: childItem, ref: childRef, issue: issueFacts(childRef, title) }],
        sessionId: 'session-main-1', startRequested: true, claimMainSession: false,
      })
      return childRef
    }

    // Rewrite the trusted ledger on disk and return a fresh store over it (#28 cancellation shapes).
    function ledgerWithEdits(ctx, mutate) {
      const file = path.join(stateDir, ctx.name + '-intakes.json')
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
      mutate(doc)
      fs.writeFileSync(file, JSON.stringify(doc, null, 2))
      return openIntakeStore(file)
    }

    async function prepareIssue(ctx, { number, title, changes, parentRef }) {
      const intake = {
        id: `intake-${ctx.repoKey}-${number}`, spaceId: ctx.space.id, spaceName: ctx.space.name, mainSessionId: 'session-main-1',
        repoKey: ctx.repoKey, host: 'github.com', owner: ctx.owner, repo: ctx.repo, number,
        url: `https://github.com/${ctx.owner}/${ctx.repo}/issues/${number}`, title, issueState: 'OPEN',
        parentKey: parentRef.key,
        takeover: { state: 'taken-over', takenOverAt: '2026-12-22T02:00:00.000Z', sessionId: 'session-main-1', model: null },
        startIntent: { requested: true, requestedAt: '2026-12-22T02:00:01.000Z', sessionId: 'session-main-1', model: null },
        activity: [], createdAt: '2026-12-22T02:00:00.000Z', updatedAt: '2026-12-22T02:00:01.000Z',
      }
      trustChild(ctx, number, title, parentRef)
      const slot = { slotId: `slot-${ctx.name}-${number}`, status: 'granted', spaceId: ctx.space.id, issueKey: `${intake.repoKey}#${intake.number}` }
      if (!ctx.iteration) {
        const ensured = await ensureIterationBranch({ space: ctx.space, intake, store: ctx.iterationStore, exec: ctx.exec, env: ctx.env })
        ctx.iteration = ensured.record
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
        space: ctx.space, intake, executionId: acquired.record.id, executorSessionId: `session-executor-${ctx.name}-${number}`,
        worktreePath, branch: prepared.record.branch, baseCommit: prepared.record.baseCommit,
        requirements: { source: intake.url, title: intake.title, body: `工单正文：${title}。` },
        reviewer: { sessionId: `session-reviewer-${ctx.name}-${number}`, agentId: 'reviewer', model: null },
        candidateCommit,
      })
      ctx.reviewStore.submitRound(review.id, {
        reviewerSessionId: `session-reviewer-${ctx.name}-${number}`, axes: completedAxes(), findings: [], skills: [],
        changedFiles: Object.keys(changes),
        tests: [{ command: 'true', exitCode: 0, summary: 'fixture evidence', native: { sessionId: `session-executor-${ctx.name}-${number}`, seq: number, head: candidateCommit, cwd: worktreePath } }],
      })
      const execution = ctx.executionStore.getByIssue(intake.repoKey, intake.number)
      return { intake, prepared, worktreePath, candidateCommit, execution, review: ctx.reviewStore.getByExecution(execution.id), title }
    }

    async function deliverPr(ctx, issue) {
      return createExecutionPr({
        space: ctx.space, intake: issue.intake, executionStore: ctx.executionStore, reviewStore: ctx.reviewStore,
        iterationStore: ctx.iterationStore, prStore: ctx.prStore, prAdapter: ctx.prAdapter(), exec: ctx.exec, env: ctx.env,
      })
    }

    const mergeIssue = (ctx, issue) => mergeExecutionPr({
      space: ctx.space, intake: issue.intake, executionStore: ctx.executionStore, reviewStore: ctx.reviewStore,
      iterationStore: ctx.iterationStore, prStore: ctx.prStore, mergeStore: ctx.mergeStore,
      mergeAdapter: ctx.mergeAdapter(), exec: ctx.exec, env: ctx.env,
    })

    const settleIssue = (ctx, issue, mergeRecordId, intakeOverride = null, intakeStoreOverride = null) => settleIntegrationMerge({
      space: ctx.space, intake: intakeOverride ?? issue.intake, intakeStore: intakeStoreOverride ?? ctx.intakeStore,
      iterationStore: ctx.iterationStore, mergeStore: ctx.mergeStore, settleStore: ctx.settleStore,
      settleAdapter: ctx.settleAdapter(), mergeRecordId, exec: ctx.exec, env: ctx.env,
    })

    // resumeIteration (existing #39 behavior) verifies the LOCAL integration branch mirror.
    // Remote merges advanced the bare tip, so before preparing any post-merge issue we sync
    // the checkout's local branch mirror to the remote truth — the same sync a Host round
    // performs before binding the next worktree. Recorded here as a real git step.
    async function syncLocalIntegrationBranch(ctx) {
      const tip = await git(ctx.remote, ['rev-parse', `refs/heads/${ctx.iteration.branch}`], env)
      await execFileAsync('git', ['-C', ctx.checkout, 'fetch', '--no-tags', ctx.remote, `refs/heads/${ctx.iteration.branch}`], { env })
      await execFileAsync('git', ['-C', ctx.checkout, 'update-ref', `refs/heads/${ctx.iteration.branch}`, tip], { env })
      return tip
    }

    /** Commit a change directly on the remote integration branch via a throwaway clone (real git). */
    async function advanceRemoteBranch(ctx, mutate) {
      const dir = path.join(temp, `advance-${ctx.name}-${crypto.randomBytes(3).toString('hex')}`)
      await execFileAsync('git', ['clone', '--quiet', ctx.remote, dir], { env })
      await git(dir, ['checkout', ctx.iteration.branch], env)
      await git(dir, ['config', 'user.email', 'hive@example.test'], env)
      await git(dir, ['config', 'user.name', 'Hive Test'], env)
      await mutate(dir)
      await git(dir, ['add', '-A'], env)
      const staged = await git(dir, ['diff', '--cached', '--quiet'], env).then(() => false, () => true)
      if (staged) await git(dir, ['commit', '-m', 'chore: external advance'], env)
      await git(dir, ['push', 'origin', `refs/heads/${ctx.iteration.branch}:refs/heads/${ctx.iteration.branch}`], env)
      fs.rmSync(dir, { recursive: true, force: true })
    }

    mark('positive chain: prepare, deliver, protected-merge (#41) and settle (#42) service sub-issues 21/22 of main #14')
    const base12 = 'export const base = true\nexport const f2 = 2\nexport const f3 = 3\nexport const f4 = 4\nexport const middle = 1\nexport const f6 = 6\nexport const f7 = 7\nexport const f8 = 8\nexport const f9 = 9\nexport const f10 = 10\nexport const f11 = 11\nexport const f12 = 12\n'
    const i21 = await prepareIssue(service, { number: 21, title: '第一子单', parentRef: mainRefService, changes: { 'module.js': base12 + 'export const one = 1\n' } })
    const i22 = await prepareIssue(service, { number: 22, title: '第二子单', parentRef: mainRefService, changes: { 'module.js': base12.replace('middle = 1', 'middle = 2') + 'export const one = 1\n' } })
    i21.prRecord = (await deliverPr(service, i21)).record
    i22.prRecord = (await deliverPr(service, i22)).record
    const m21 = await mergeIssue(service, i21)
    check('SC02a', '前置：候选 21 已按 #41 受保护合入（merged 登记 + 双父合并提交）', 'candidate 21 merged with verified receipt',
      { status: m21.record.status, commit: m21.record.merge.commit }, m21.record.status === 'merged')
    // settle 21 before 22 merges: the candidate's integration scope must be retained as-merged.
    const s21 = await settleIssue(service, i21, m21.record.id)
    const m22 = await mergeIssue(service, i22)
    const s22 = await settleIssue(service, i22, m22.record.id)
    check('SC02', '子单 21 按实际集成回执关闭：读回 closed+closedAt+可归因 close 事件，登记 closed，单次 PATCH', 'issue 21 closed once with a verified, attributable receipt',
      {
        closed: s21.closed, status: s21.record.status, close: s21.record.close, remoteState: issueState(21),
        closes: issueCloses(21),
      },
      s21.closed === true && s21.record.status === 'closed' && s21.record.close.state === 'closed'
        && typeof s21.record.close.closedAt === 'string' && s21.record.close.closedAt !== ''
        && typeof s21.record.close.eventId === 'string' && s21.record.close.actor === 'alice'
        && issueState(21) === 'closed' && issueCloses(21).length === 1)
    check('SC03', '同仓子单 22 随后按自己的回执单独关闭；两子单登记独立', 'issue 22 closed separately on its own receipt',
      {
        closed22: s22.closed, status22: s22.record.status, remote22: issueState(22), remote21: issueState(21),
        records: service.settleStore.list().map(item => ({ issue: item.issueKey, status: item.status })),
        closes22: issueCloses(22).length,
      },
      s22.closed === true && s22.record.status === 'closed' && issueState(22) === 'closed' && issueState(21) === 'closed'
        && service.settleStore.list().length === 2
        && service.settleStore.list().every(item => item.status === 'closed')
        && issueCloses(22).length === 1)
    check('SC04', '主单 service#14 保持开放：零关单/读取/事件调用，issue store 仍 open', 'main issue untouched and still open',
      { mainState: issueState(14), touches: issueTouches(14) },
      issueState(14) === 'open' && issueTouches(14).length === 0)
    const reentry = await settleIssue(service, i21, m21.record.id)
    check('SC05', '已关闭子单重复关单幂等：只读确认，零新增 close 调用', 'idempotent re-entry, no second close',
      { closed: reentry.closed, settled: reentry.settled, closes21: issueCloses(21).length },
      reentry.closed === false && reentry.settled === true && issueCloses(21).length === 1)

    mark('negative: not-merged sub-issue is never closed (no merge registration, zero remote calls)')
    await syncLocalIntegrationBranch(service)
    const i27 = await prepareIssue(service, { number: 27, title: '未合入子单', parentRef: mainRefService, changes: { 'neg-27.js': 'export const n27 = 1\n' } })
    i27.prRecord = (await deliverPr(service, i27)).record
    let notMergedCode = null
    try { await settleIssue(service, i27, 'merge-registration-missing') } catch (error) { notMergedCode = error?.code ?? 'NO_ERROR' }
    check('SC06', '未合入子单不误关：MERGE_RECORD_NOT_FOUND，27 仍 open，零 close 调用', 'not-merged refusal, issue stays open',
      { notMergedCode, remote27: issueState(27), closes27: issueCloses(27).length },
      notMergedCode === 'MERGE_RECORD_NOT_FOUND' && issueState(27) === 'open' && issueCloses(27).length === 0)

    mark('negative: FULL revert — a real git revert of the landed merge refuses the close')
    await syncLocalIntegrationBranch(service)
    const i23 = await prepareIssue(service, { number: 23, title: '被整体撤销子单', parentRef: mainRefService, changes: { 'neg-23.js': 'export const n23 = 1\n' } })
    i23.prRecord = (await deliverPr(service, i23)).record
    const m23 = await mergeIssue(service, i23)
    await advanceRemoteBranch(service, async dir => {
      await execFileAsync('git', ['-C', dir, 'revert', '--no-edit', '-m', '1', m23.record.merge.commit], { env })
    })
    let revertedCode = null
    try { await settleIssue(service, i23, m23.record.id) } catch (error) { revertedCode = error?.code ?? 'NO_ERROR' }
    check('SC07', '整体撤销不误关：真实 git revert 后 INTEGRATION_REVERTED，23 仍 open，登记零残留', 'full revert refuses the close',
      { revertedCode, remote23: issueState(23), closes23: issueCloses(23).length, settleRecords: service.settleStore.list().length },
      revertedCode === 'INTEGRATION_REVERTED' && issueState(23) === 'open' && issueCloses(23).length === 0
        && service.settleStore.list().length === 2)

    mark('negative: PARTIAL revert — one hunk of the candidate file reverted refuses the close')
    await syncLocalIntegrationBranch(service)
    const i26 = await prepareIssue(service, {
      number: 26, title: '被部分撤销子单', parentRef: mainRefService,
      changes: { 'neg-26.js': 'export const head26 = true\nexport const partA = 1\nexport const mid26 = true\nexport const partB = 2\nexport const tail26 = true\n' },
    })
    i26.prRecord = (await deliverPr(service, i26)).record
    const m26 = await mergeIssue(service, i26)
    await advanceRemoteBranch(service, async dir => {
      // remove only hunk A: the file still differs from the pre-merge base (partB remains),
      // which is exactly the case the old whole-file diff check misjudged as closeable.
      fs.writeFileSync(path.join(dir, 'neg-26.js'), 'export const head26 = true\nexport const mid26 = true\nexport const partB = 2\nexport const tail26 = true\n')
    })
    let partialCode = null
    try { await settleIssue(service, i26, m26.record.id) } catch (error) { partialCode = error?.code ?? 'NO_ERROR' }
    check('SC08', '部分撤销不误关：候选文件一段被撤、另一段仍变 → INTEGRATION_MODIFIED（旧整文件 diff 会误判可关），零写', 'partial revert refuses the close',
      { partialCode, remote26: issueState(26), closes26: issueCloses(26).length, settleRecords: service.settleStore.list().length },
      partialCode === 'INTEGRATION_MODIFIED' && issueState(26) === 'open' && issueCloses(26).length === 0
        && service.settleStore.list().length === 2)

    mark('positive: UNRELATED advance on the integration branch does not block closing')
    await syncLocalIntegrationBranch(service)
    const i28 = await prepareIssue(service, { number: 28, title: '先合入子单', parentRef: mainRefService, changes: { 'neg-28.js': 'export const n28 = 1\n' } })
    const i29 = await prepareIssue(service, { number: 29, title: '后合入无关子单', parentRef: mainRefService, changes: { 'neg-29.js': 'export const n29 = 1\n' } })
    i28.prRecord = (await deliverPr(service, i28)).record
    i29.prRecord = (await deliverPr(service, i29)).record
    const m28 = await mergeIssue(service, i28)
    const m29 = await mergeIssue(service, i29)
    // 29 advanced the tip on a path 28 never touched: 28's integration scope is retained as-merged.
    const s28 = await settleIssue(service, i28, m28.record.id)
    check('SC09', '无关路径后来变化仍可关：28 的受影响文件未被触碰 → 正常关闭（tip 已因 29 前进）', 'unrelated advance does not block closing',
      { closed: s28.closed, status: s28.record.status, remote28: issueState(28), closes28: issueCloses(28).length,
        tipAdvancedPast28: m29.record.merge.commit !== m28.record.merge.commit },
      s28.closed === true && s28.record.status === 'closed' && issueState(28) === 'closed'
        && issueCloses(28).length === 1 && m29.record.merge.commit !== m28.record.merge.commit)

    mark('negative: a PR-typed number is not a work item — refused before any write')
    await syncLocalIntegrationBranch(service)
    const i30 = await prepareIssue(service, { number: 30, title: 'PR 号子单', parentRef: mainRefService, changes: { 'neg-30.js': 'export const n30 = 1\n' } })
    i30.prRecord = (await deliverPr(service, i30)).record
    const m30 = await mergeIssue(service, i30)
    {
      const doc = issueDoc()
      doc.issues.find(item => item.repo === 'service' && item.number === 30).isPullRequest = true
      saveIssueDoc(doc)
    }
    let prTypeCode = null
    try { await settleIssue(service, i30, m30.record.id) } catch (error) { prTypeCode = error?.code ?? 'NO_ERROR' }
    check('SC10', 'PR 类型不误关：issues 端点返回 pull_request 标记 → ISSUE_IS_PULL_REQUEST，30 仍 open，零写', 'PR-typed number refused',
      { prTypeCode, remote30: issueState(30), closes30: issueCloses(30).length },
      prTypeCode === 'ISSUE_IS_PULL_REQUEST' && issueState(30) === 'open' && issueCloses(30).length === 0)

    mark('negative: a HUMAN close after a lost/unknown write is never impersonated as the Hive receipt')
    await syncLocalIntegrationBranch(service)
    const i31 = await prepareIssue(service, { number: 31, title: '人工关单子单', parentRef: mainRefService, changes: { 'neg-31.js': 'export const n31 = 1\n' } })
    i31.prRecord = (await deliverPr(service, i31)).record
    const m31 = await mergeIssue(service, i31)
    ghMode = 'close-fail'
    let humanFirstCode = null
    try { await settleIssue(service, i31, m31.record.id) } catch (error) { humanFirstCode = error?.code ?? 'NO_ERROR' }
    ghMode = 'ok'
    humanAction(31, 'closed', 'mallory')
    let humanRecoverCode = null
    try { await settleIssue(service, i31, m31.record.id) } catch (error) { humanRecoverCode = error?.code ?? 'NO_ERROR' }
    const pending31 = service.settleStore.findByMerge(m31.record.id)
    check('SC11', '他人关单不冒充：close 失败→人工关闭 → 恢复只读判定 CLOSE_ATTRIBUTION_UNKNOWN，登记 pending 如实记录来源待核实，零 PATCH',
      'human close never impersonated as the Hive receipt',
      { humanFirstCode, humanRecoverCode, remote31: issueState(31), closes31: issueCloses(31).length,
        pending: pending31 && { status: pending31.status, lastError: pending31.lastError } },
      humanFirstCode === 'CLOSE_UNVERIFIED' && humanRecoverCode === 'CLOSE_ATTRIBUTION_UNKNOWN'
        && pending31.status === 'pending-verification' && pending31.lastError.code === 'CLOSE_ATTRIBUTION_UNKNOWN'
        && /来源待核实/.test(pending31.lastError.message) && /不登记 Hive 成功/.test(pending31.lastError.message)
        && issueState(31) === 'closed' && issueCloses(31).length === 0)

    mark('negative: close/reopen/close by others is ambiguous — never attributed, never re-sent')
    await syncLocalIntegrationBranch(service)
    const i32 = await prepareIssue(service, { number: 32, title: '反复关闭子单', parentRef: mainRefService, changes: { 'neg-32.js': 'export const n32 = 1\n' } })
    i32.prRecord = (await deliverPr(service, i32)).record
    const m32 = await mergeIssue(service, i32)
    humanAction(32, 'labeled', 'carol') // pre-write event: becomes the attribution watermark
    ghMode = 'close-fail'
    let messyFirstCode = null
    try { await settleIssue(service, i32, m32.record.id) } catch (error) { messyFirstCode = error?.code ?? 'NO_ERROR' }
    ghMode = 'ok'
    humanAction(32, 'closed', 'mallory')
    humanAction(32, 'reopened', 'mallory')
    humanAction(32, 'closed', 'alice')
    let messyRecoverCode = null
    try { await settleIssue(service, i32, m32.record.id) } catch (error) { messyRecoverCode = error?.code ?? 'NO_ERROR' }
    const pending32 = service.settleStore.findByMerge(m32.record.id)
    check('SC12', 'close/reopen/close 多人序列不归因：水位后两次 close（演员还相同）→ CLOSE_ATTRIBUTION_UNKNOWN，零 PATCH',
      'close/reopen/close sequence never attributed',
      { messyFirstCode, messyRecoverCode, remote32: issueState(32), closes32: issueCloses(32).length,
        pending: pending32 && { status: pending32.status, lastErrorCode: pending32.lastError?.code } },
      messyFirstCode === 'CLOSE_UNVERIFIED' && messyRecoverCode === 'CLOSE_ATTRIBUTION_UNKNOWN'
        && pending32.status === 'pending-verification' && issueState(32) === 'closed' && issueCloses(32).length === 0)

    mark('positive + seal: concurrent settle attempts of one issue send exactly one PATCH')
    await syncLocalIntegrationBranch(service)
    const i33 = await prepareIssue(service, { number: 33, title: '并发子单', parentRef: mainRefService, changes: { 'neg-33.js': 'export const n33 = 1\n' } })
    i33.prRecord = (await deliverPr(service, i33)).record
    const m33 = await mergeIssue(service, i33)
    const [cFirst, cSecond] = await Promise.all([
      settleIssue(service, i33, m33.record.id),
      settleIssue(service, i33, m33.record.id),
    ])
    check('SC13', '同 Host 并发封条：两个并发关单全程仅一次 PATCH，两者都 settled，登记 closed', 'write seal: exactly one PATCH for concurrent attempts',
      { first: { closed: cFirst.closed, settled: cFirst.settled }, second: { closed: cSecond.closed, settled: cSecond.settled },
        closes33: issueCloses(33).length, remote33: issueState(33) },
      cFirst.settled === true && cSecond.settled === true && issueCloses(33).length === 1 && issueState(33) === 'closed')

    mark('negative: close landed but the reply was lost with NO saved write receipt — source stays unattributed')
    await syncLocalIntegrationBranch(service)
    const i25 = await prepareIssue(service, { number: 25, title: '回执丢失子单', parentRef: mainRefService, changes: { 'neg-25.js': 'export const n25 = 1\n' } })
    i25.prRecord = (await deliverPr(service, i25)).record
    const m25 = await mergeIssue(service, i25)
    ghMode = 'close-land-no-reply'
    let lostCode = null
    try { await settleIssue(service, i25, m25.record.id) } catch (error) { lostCode = error?.code ?? 'NO_ERROR' }
    ghMode = 'ok'
    let lostRecoverCode = null
    try { await settleIssue(service, i25, m25.record.id) } catch (error) { lostRecoverCode = error?.code ?? 'NO_ERROR' }
    const pending25 = service.settleStore.findByMerge(m25.record.id)
    check('SC14', '完全丢写回执：PATCH 或已落地但无已保存成功回执 → 恢复只读判定 CLOSE_ATTRIBUTION_UNKNOWN（远端已关闭、来源待核实），零二次 close',
      'lost reply without a saved write receipt never settles as Hive',
      { lostCode, lostRecoverCode, remote25: issueState(25), closes25: issueCloses(25).length,
        pending: pending25 && { status: pending25.status, receipt: pending25.lastCloseReceipt, lastErrorCode: pending25.lastError?.code } },
      lostCode === 'CLOSE_UNVERIFIED' && lostRecoverCode === 'CLOSE_ATTRIBUTION_UNKNOWN'
        && pending25.status === 'pending-verification' && pending25.lastCloseReceipt === null
        && pending25.lastError.code === 'CLOSE_ATTRIBUTION_UNKNOWN'
        && issueState(25) === 'closed' && issueCloses(25).length === 1)

    mark('positive: a SAVED valid write receipt settles once the event stream matches (momentary unreadability first)')
    await syncLocalIntegrationBranch(service)
    const i34 = await prepareIssue(service, { number: 34, title: '事件暂不可见子单', parentRef: mainRefService, changes: { 'neg-34.js': 'export const n34 = 1\n' } })
    i34.prRecord = (await deliverPr(service, i34)).record
    const m34 = await mergeIssue(service, i34)
    ghMode = 'issue-events-fail-after-close'
    let eventsDownCode = null
    try { await settleIssue(service, i34, m34.record.id) } catch (error) { eventsDownCode = error?.code ?? 'NO_ERROR' }
    ghMode = 'ok'
    const pending34 = service.settleStore.findByMerge(m34.record.id)
    const recovered34 = await settleIssue(service, i34, m34.record.id)
    check('SC22', '有效写回执已保存+事件一时不可见 → CLOSE_EVENTS_UNREADABLE 保持 pending（回执留存）；事件恢复后只读归因落定，单次 PATCH',
      'saved receipt + momentarily unreadable events: pending then read-only settle',
      { eventsDownCode, pending: pending34 && { status: pending34.status, receipt: pending34.lastCloseReceipt, lastErrorCode: pending34.lastError?.code },
        recovered: recovered34.closed, status: recovered34.record.status, eventId: recovered34.record.close?.eventId,
        remote34: issueState(34), closes34: issueCloses(34).length },
      eventsDownCode === 'CLOSE_EVENTS_UNREADABLE' && pending34.status === 'pending-verification'
        && pending34.lastCloseReceipt.number === 34 && pending34.lastCloseReceipt.state === 'closed' && typeof pending34.lastCloseReceipt.closedAt === 'string'
        && pending34.lastError.code === 'CLOSE_EVENTS_UNREADABLE'
        && recovered34.closed === true && recovered34.record.status === 'closed' && typeof recovered34.record.close.eventId === 'string'
        && issueState(34) === 'closed' && issueCloses(34).length === 1)

    mark('negative: a SAME-ACCOUNT manual close with no saved write receipt is never the Hive receipt')
    await syncLocalIntegrationBranch(service)
    const i35 = await prepareIssue(service, { number: 35, title: '同账号人工关单子单', parentRef: mainRefService, changes: { 'neg-35.js': 'export const n35 = 1\n' } })
    i35.prRecord = (await deliverPr(service, i35)).record
    const m35 = await mergeIssue(service, i35)
    ghMode = 'close-fail'
    let sameFirstCode = null
    try { await settleIssue(service, i35, m35.record.id) } catch (error) { sameFirstCode = error?.code ?? 'NO_ERROR' }
    ghMode = 'ok'
    humanAction(35, 'closed', 'alice') // the bound account itself, exactly once, by hand
    let sameRecoverCode = null
    try { await settleIssue(service, i35, m35.record.id) } catch (error) { sameRecoverCode = error?.code ?? 'NO_ERROR' }
    const pending35 = service.settleStore.findByMerge(m35.record.id)
    check('SC23', '单次同账号人工事件无写回执：恢复判定 CLOSE_ATTRIBUTION_UNKNOWN（远端已关闭、来源待核实），零 PATCH',
      'single same-account manual close without a saved receipt never settles',
      { sameFirstCode, sameRecoverCode, remote35: issueState(35), closes35: issueCloses(35).length,
        pending: pending35 && { status: pending35.status, lastErrorCode: pending35.lastError?.code } },
      sameFirstCode === 'CLOSE_UNVERIFIED' && sameRecoverCode === 'CLOSE_ATTRIBUTION_UNKNOWN'
        && pending35.status === 'pending-verification' && pending35.lastError.code === 'CLOSE_ATTRIBUTION_UNKNOWN'
        && /没有已保存的成功写回执/.test(pending35.lastError.message)
        && issueState(35) === 'closed' && issueCloses(35).length === 0)

    mark('negative: a paginated event stream missing the watermark page is incomplete — never settles')
    ghMode = 'issue-events-hole'
    let holeCode = null
    try { await settleIssue(service, i32, m32.record.id) } catch (error) { holeCode = error?.code ?? 'NO_ERROR' }
    ghMode = 'ok'
    let afterHoleCode = null
    try { await settleIssue(service, i32, m32.record.id) } catch (error) { afterHoleCode = error?.code ?? 'NO_ERROR' }
    const pending32b = service.settleStore.findByMerge(m32.record.id)
    check('SC24', '分页事件缺页（水位事件所在页丢失）：ISSUE_EVENTS_INCOMPLETE，保持 pending 不重发；恢复后仍归因待核实',
      'missing watermark page detected; still unattributed afterwards',
      { holeCode, afterHoleCode, pending: pending32b && { status: pending32b.status, lastErrorCode: pending32b.lastError?.code }, closes32: issueCloses(32).length },
      holeCode === 'ISSUE_EVENTS_INCOMPLETE' && afterHoleCode === 'CLOSE_ATTRIBUTION_UNKNOWN'
        && pending32b.status === 'pending-verification' && issueCloses(32).length === 0)

    mark('negative: #28 cancellation shapes in the trusted ledger refuse before any remote call')
    const scopeCancelledStore = ledgerWithEdits(service, doc => {
      doc.intakes.find(item => item.repoKey === service.repoKey && item.number === 21).scope = { state: 'cancelled' }
    })
    let scopeCancelledCode = null
    try { await settleIssue(service, i21, m21.record.id, null, scopeCancelledStore) } catch (error) { scopeCancelledCode = error?.code ?? 'NO_ERROR' }
    const planCancelledStore = ledgerWithEdits(service, doc => {
      delete doc.intakes.find(item => item.repoKey === service.repoKey && item.number === 21).scope
      doc.intakes.find(item => item.repoKey === service.repoKey && item.number === 14).plan.items
        .find(entry => entry.key === 'github.com/acme-org/service#23').cancelled = true
    })
    let planCancelledCode = null
    try { await settleIssue(service, i23, m23.record.id, null, planCancelledStore) } catch (error) { planCancelledCode = error?.code ?? 'NO_ERROR' }
    const planExcludedStore = ledgerWithEdits(service, doc => {
      doc.intakes.find(item => item.repoKey === service.repoKey && item.number === 14).plan.items
        .find(entry => entry.key === 'github.com/acme-org/service#23').cancelled = false
      doc.intakes.find(item => item.repoKey === service.repoKey && item.number === 14).plan.items
        .find(entry => entry.key === 'github.com/acme-org/service#26').included = false
    })
    let planExcludedCode = null
    try { await settleIssue(service, i26, m26.record.id, null, planExcludedStore) } catch (error) { planExcludedCode = error?.code ?? 'NO_ERROR' }
    const outOfPlanStore = ledgerWithEdits(service, doc => {
      const root = doc.intakes.find(item => item.repoKey === service.repoKey && item.number === 14)
      root.plan.items = root.plan.items.filter(entry => entry.key !== 'github.com/acme-org/service#29')
    })
    let outOfPlanCode = null
    try { await settleIssue(service, i29, m29.record.id, null, outOfPlanStore) } catch (error) { outOfPlanCode = error?.code ?? 'NO_ERROR' }
    check('SC25', '#28 取消形态零写：scope.state=cancelled / 计划项 cancelled / included=false / 不在根计划 → 全部 SCOPE_CANCELLED 或 SCOPE_OUT_OF_PLAN',
      'cancellation shapes refuse before any remote call',
      { scopeCancelledCode, planCancelledCode, planExcludedCode, outOfPlanCode,
        closes21: issueCloses(21).length, closes23: issueCloses(23).length, closes26: issueCloses(26).length, closes29: issueCloses(29).length },
      scopeCancelledCode === 'SCOPE_CANCELLED' && planCancelledCode === 'SCOPE_CANCELLED'
        && planExcludedCode === 'SCOPE_CANCELLED' && outOfPlanCode === 'SCOPE_OUT_OF_PLAN'
        && issueCloses(21).length === 1 && issueCloses(23).length === 0 && issueCloses(26).length === 0 && issueCloses(29).length === 0)

    mark('negative: a parent pointing at ANOTHER main cannot authorize this round')
    const otherRef20 = refFor(other.repoKey, other.owner, other.repo, 20)
    trustChild(service, 98, '占位子单', otherRef20) // registers a trusted root for other#20
    const rootMismatchStore = ledgerWithEdits(service, doc => {
      doc.intakes.find(item => item.repoKey === service.repoKey && item.number === 30).parentKey = 'github.com/acme-org/other#20'
    })
    let rootMismatchCode = null
    try {
      await settleIssue(service, i30, m30.record.id, { ...i30.intake, parentKey: 'github.com/acme-org/other#20' }, rootMismatchStore)
    } catch (error) { rootMismatchCode = error?.code ?? 'NO_ERROR' }
    check('SC26', '另一个父单不能授权：parentKey 指向 other#20 而合并登记属于 service#14 迭代 → SCOPE_ROOT_MISMATCH，零写',
      'parent of another main never authorizes',
      { rootMismatchCode, remote30: issueState(30), closes30: issueCloses(30).length },
      rootMismatchCode === 'SCOPE_ROOT_MISMATCH' && issueState(30) === 'open' && issueCloses(30).length === 0)

    mark('positive: Git-legal filenames containing quotes and tabs survive NUL-separated path parsing')
    await syncLocalIntegrationBranch(service)
    const oddName = 'odd "quoted"\ttab name.js'
    const i36 = await prepareIssue(service, { number: 36, title: '特殊文件子单', parentRef: mainRefService, changes: { [oddName]: 'export const odd = true\n' } })
    i36.prRecord = (await deliverPr(service, i36)).record
    const m36 = await mergeIssue(service, i36)
    const s36 = await settleIssue(service, i36, m36.record.id)
    check('SC27', '含引号/tab 的 Git 合法文件名：-z NUL 解析不丢路径 → 正常关闭', 'quoted/tab filenames parse correctly and close',
      { closed: s36.closed, status: s36.record.status, remote36: issueState(36), closes36: issueCloses(36).length },
      s36.closed === true && s36.record.status === 'closed' && issueState(36) === 'closed' && issueCloses(36).length === 1)
    mark('positive: a SAME-NUMBER sub-issue in ANOTHER repository is a sub-issue, not the main issue')
    const i14o = await prepareIssue(other, { number: 14, title: '跨仓同号子单', parentRef: mainRefService, changes: { 'other.js': 'export const otherBase = true\nexport const otherChild = 1\n' } })
    i14o.prRecord = (await deliverPr(other, i14o)).record
    const m14o = await mergeIssue(other, i14o)
    const s14o = await settleIssue(other, i14o, m14o.record.id)
    check('SC15', '跨仓同号正例：other#14 的父单是 service#14（完整 repoKey+number）→ 判定为子单并正常关闭；service#14 仍 open',
      'cross-repo same-number sub-issue closes; service main untouched',
      { closed: s14o.closed, status: s14o.record.status, remoteOther14: issueState(14, 'other'), closesOther14: issueCloses(14, 'other').length,
        serviceMain14: issueState(14) },
      s14o.closed === true && s14o.record.status === 'closed' && issueState(14, 'other') === 'closed'
        && issueCloses(14, 'other').length === 1 && issueState(14) === 'open')

    mark('negative: the trusted main-issue record itself is unreachable for this path')
    const mainIntakeRecord = service.intakeStore.getTakeover({ repoKey: service.repoKey, number: 14 })
    const mainIntake = {
      ...mainIntakeRecord, number: 14, parentKey: null,
      url: 'https://github.com/acme-org/service/issues/14', title: '主单',
    }
    let mainCode = null
    try { await settleIssue(service, { intake: mainIntake }, 'unused') } catch (error) { mainCode = error?.code ?? 'NO_ERROR' }
    check('SC16', '主单不可经本路径关闭：可信台账中主单无父单引用 → NOT_A_SUBISSUE（零远端调用），主单仍 open', 'main issue unreachable via trusted ledger',
      { mainCode, mainState: issueState(14), touches14: issueTouches(14).length },
      mainCode === 'NOT_A_SUBISSUE' && issueState(14) === 'open' && issueTouches(14).length === 0)

    mark('negative: a caller parameter drifting from the trusted ledger refuses with zero writes')
    const driftedIntake = { ...i21.intake, parentKey: null }
    let driftCode = null
    try { await settleIssue(service, { intake: driftedIntake }, m21.record.id) } catch (error) { driftCode = error?.code ?? 'NO_ERROR' }
    check('SC17', '记录漂移零写：调用参数 parentKey 与可信台账不一致 → SCOPE_DRIFT，21 仍 closed（不误重关），零远端调用', 'scope drift refuses with zero calls',
      { driftCode, remote21: issueState(21), closes21: issueCloses(21).length },
      driftCode === 'SCOPE_DRIFT' && issueState(21) === 'closed' && issueCloses(21).length === 1)

    mark('negative: no trusted ledger record — never close on parameters alone')
    const ghostIntake = { ...i21.intake, number: 99, url: 'https://github.com/acme-org/service/issues/99', title: '无台账子单' }
    let ghostCode = null
    try { await settleIssue(service, { intake: ghostIntake }, 'unused') } catch (error) { ghostCode = error?.code ?? 'NO_ERROR' }
    check('SC18', '无可信台账零写：SCOPE_NOT_TRUSTED 在任何远端调用前拒绝，99 仍 open', 'untrusted scope refuses before any remote call',
      { ghostCode, remote99: issueState(99) },
      ghostCode === 'SCOPE_NOT_TRUSTED' && issueState(99) === 'open')

    mark('persistence and regression boundaries')
    const reloadedSettles = openIntegrationSettleStore(path.join(stateDir, 'service-settles.json'))
    const gate = integrationSettleGate(reloadedSettles.list().find(item => item.issueKey === 'github.com/acme-org/service#21'))
    check('SC19', '关单登记持久化可重载（closed/pending 分流、事件归因证据保留）；gate 不授权任何额外动作', 'persisted settles reload; gate authorizes nothing extra',
      {
        records: reloadedSettles.list().map(item => ({ issue: item.issueKey, status: item.status, eventId: item.close?.eventId ?? null })),
        gate: { settled: gate.settled, allowed: gate.allowed },
      },
      reloadedSettles.list().length === 10
        && ['github.com/acme-org/service#21', 'github.com/acme-org/service#22', 'github.com/acme-org/service#28', 'github.com/acme-org/service#33', 'github.com/acme-org/service#34', 'github.com/acme-org/service#36'].every(issue =>
          reloadedSettles.list().find(item => item.issueKey === issue)?.status === 'closed')
        && reloadedSettles.list().filter(item => item.status === 'closed').every(item => typeof item.close.eventId === 'string')
        && reloadedSettles.list().filter(item => item.status === 'pending-verification').every(item => item.lastCloseReceipt === null || (item.lastCloseReceipt.number > 0 && typeof item.lastCloseReceipt.closedAt === 'string'))
        && ['github.com/acme-org/service#25', 'github.com/acme-org/service#31', 'github.com/acme-org/service#32', 'github.com/acme-org/service#35'].every(issue =>
          reloadedSettles.list().find(item => item.issueKey === issue)?.status === 'pending-verification')
        && gate.settled === true && gate.allowed === false)

    const formalAfter = {
      serviceMain: await git(service.remote, ['rev-parse', 'refs/heads/main'], env),
      serviceDev: await git(service.remote, ['rev-parse', 'refs/heads/dev'], env),
      otherMain: await git(other.remote, ['rev-parse', 'refs/heads/main'], env),
      otherDev: await git(other.remote, ['rev-parse', 'refs/heads/dev'], env),
    }
    const checkoutAfter = { head: await git(service.checkout, ['rev-parse', 'HEAD'], env), status: await git(service.checkout, ['status', '--porcelain=v1'], env) }
    check('SC20', '正式分支与主检出未被关单流程改动', 'formal branches and main checkout unchanged',
      { formalBefore, formalAfter, checkoutBefore, checkoutAfter },
      JSON.stringify(formalBefore) === JSON.stringify(formalAfter)
        && checkoutBefore.head === checkoutAfter.head && checkoutBefore.status === checkoutAfter.status)

    record('settle-records-service.json', service.settleStore.list())
    record('settle-records-other.json', other.settleStore.list())
    record('merge-records-service.json', service.mergeStore.list())
    record('issue-states.json', issueDoc())
    record('gh-calls.jsonl', fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8') : '')
    record('main-issue.txt', `main issue service#14 state: ${issueState(14)} (must be open)`)
    exitCode = checks.filter(item => !item.pass).length === 0 ? 0 : 1
  } catch (error) {
    process.stderr.write(`check failed: ${error?.stack ?? error}\n`)
    exitCode = 1
  } finally {
    if (!keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    const kept = fs.existsSync(temp)
    check('SC21', '临时工作区与环境回收', 'temp directory removed', { temp, kept, cleaned: !kept }, !kept)
    const failed = checks.filter(item => !item.pass)
    const summary = {
      runId,
      at: new Date().toISOString(),
      node: process.version,
      git: 'git 2.54.0 (real bare-repo merge commits, revert/partial-revert/advance proofs, event attribution)',
      command: 'node scripts/run-integration-settle-check.mjs',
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
