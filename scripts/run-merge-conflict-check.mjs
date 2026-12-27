#!/usr/bin/env node
// Isolated end-to-end check for Ghost-Hive #43 (T34 · 解决合入冲突).
//
// One throwaway bare remote stands in as acme-org/service; a second bare remote is the
// trust-associated acme-org/lib (bound in the SAME multi-repo space, never written). Real
// persisted stores drive execution PR delivery (#40), protected serial integration merges
// (#34) and the T34 conflict ledger; the gh CLI on PATH is the strict synthetic loopback
// (scripts/fixtures/gh-protected-merge-loopback.mjs) performing REAL merges in the bare
// remote. Evidence comes from real trial merges on real Git — no templated commands.
//
// Scenes (all refusals assert zero remote writes):
//   A. ordinary conflict  : routed ONLY to the current executor session (native notice with
//      persistent idempotent key + receipt); bad resolution fails the PRIOR affected rerun;
//      executor resolves in its own scene; an independent commit C with its own passing
//      review CANNOT queue (resolved=B ≠ C); B really merges and the conflict ARCHIVES.
//   B. repository design surface: routed to the repository OWNER via the trusted decision
//      entry; an unrelated merge advances the target tip -> the recorded resolution
//      evidence is stale and refuses re-entry (re-resolution against the new tip re-queues).
//   C. product / beyond-authorization: pending-decision, nothing modified; only the
//      coordination native user's explicit decision unblocks; resolution before the user
//      decision is refused.
//   D. cross-repo interface: explicit trusted association coordinates BOTH bound repos'
//      owners; unknown sources cannot decide.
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
import { openMergeConflictStore } from '../plugin/dsh-ghost-hive/lib/merge-conflict-store.js'
import { createExecutionPr } from '../plugin/dsh-ghost-hive/lib/execution-pr.js'
import { createGhExecutionPrAdapter } from '../plugin/dsh-ghost-hive/lib/execution-pr-adapter.js'
import { mergeExecutionPr } from '../plugin/dsh-ghost-hive/lib/integration-merge.js'
import { createGhIntegrationMergeAdapter } from '../plugin/dsh-ghost-hive/lib/integration-merge-adapter.js'
import { assertOrdinaryResolution, decideMergeConflict, resolveMergeConflict, deliverConflictNotices, createMergeConflictService } from '../plugin/dsh-ghost-hive/lib/merge-conflict.js'
import { ensureIterationBranch, prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/merge-conflict'), keepTemp: false }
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
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true })
    fs.writeFileSync(path.join(seed, file), content)
  }
  await git(seed, ['add', '.'], env)
  await git(seed, ['commit', '-m', 'dev base'], env)
  await git(seed, ['push', 'origin', 'dev'], env)
  await execFileAsync('git', ['clone', remote, checkout], { env })
  await git(checkout, ['remote', 'set-url', 'origin', `https://github.com/${owner}/${repo}.git`], env)
  await git(checkout, ['config', 'user.email', 'hive@example.test'], env)
  await git(checkout, ['config', 'user.name', 'Hive Test'], env)
  return { remote, seed, checkout: fs.realpathSync(checkout) }
}

/** multi-repo space binding BOTH the contested service repo and the trust-associated lib repo. */
function makeSpace({ checkout, libCheckout }) {
  const binding = (workspaceId, workspacePath, owner, repo, ownerId, ownerSessionId) => ({
    workspaceId, workspacePath, repoName: repo, displayName: repo,
    remote: { name: 'origin', url: `https://github.com/${owner}/${repo}.git`, host: 'github.com', owner, repo },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: ownerId, role: 'repo-owner', displayName: `${repo} 仓库负责人`, sessionId: ownerSessionId },
  })
  return {
    id: 'space-service',
    name: 'service 空间',
    multiRepoMode: true,
    coordinationRepo: binding('ws-service', checkout, 'acme-org', 'service', 'owner-service', 'session-owner-service'),
    businessRepos: [binding('ws-lib', libCheckout, 'acme-org', 'lib', 'owner-lib', 'session-owner-lib')],
  }
}

function makeIntake({ number, title }) {
  return {
    id: `intake-github.com/acme-org/service-${number}`,
    spaceId: 'space-service',
    spaceName: 'service 空间',
    mainSessionId: 'session-main-1',
    repoKey: 'github.com/acme-org/service',
    host: 'github.com', owner: 'acme-org', repo: 'service', number,
    url: `https://github.com/acme-org/service/issues/${number}`,
    title,
    issueState: 'OPEN',
    parentKey: 'github.com/acme-org/service#14',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-22T02:00:00.000Z', sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-22T02:00:01.000Z', sessionId: 'session-main-1', model: null },
    activity: [],
    createdAt: '2026-12-22T02:00:00.000Z',
    updatedAt: '2026-12-22T02:00:01.000Z',
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-merge-conflict-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const keepTemp = args.keepTemp
  const rawDir = path.join(args.out, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-merge-conflict-check-${runId}`
  if (!temp.startsWith('/tmp/ghost-hive-merge-conflict-check-')) throw new Error(`unexpected temp path ${temp}`)
  const userHome = path.join(temp, 'user-home')
  const binDir = path.join(temp, 'bin')
  const stateDir = path.join(temp, 'state')
  const fakeGhStore = path.join(temp, 'fake-gh-store.json')
  const fakeGhLog = path.join(temp, 'gh-calls.jsonl')
  for (const dir of [userHome, binDir, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFakeGh(binDir)
  const env = { ...process.env, HOME: userHome, GIT_CONFIG_NOSYSTEM: '1', PATH: `${binDir}:${process.env.PATH}`, HIVE_FAKE_GH_LOG: fakeGhLog, HIVE_FAKE_GH_STORE: fakeGhStore }

  const checks = []
  const check = (id, description, pass, actual) => checks.push({ id, description, expected: true, actual: actual ?? pass, pass: Boolean(pass) })
  const record = (name, value) => fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n')
  const mark = step => process.stdout.write(`${step}\n`)

  let exitCode = 1
  const refusals = []
  const ghLog = () => fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  const ghMerges = () => ghLog().filter(call => call.api === 'merge')

  try {
    mark('scene setup: one bare remote for acme-org/service, a trust-associated acme-org/lib binding, real persisted stores, synthetic strict gh on PATH')
    const serviceSeeded = await seedRepository({
      temp, env, name: 'service', owner: 'acme-org', repo: 'service',
      files: {
        'module.js': 'export const rate = 1\n',
        'docs/DESIGN.md': '设计基线\n',
        'PRODUCT.md': '官方口径\n',
        'contracts/api.yaml': 'version: 0\n',
      },
    })
    const libSeeded = await seedRepository({ temp, env, name: 'lib', owner: 'acme-org', repo: 'lib', files: { 'lib.js': 'export const libBase = true\n' } })
    const ctx = {
      remote: serviceSeeded.remote, checkout: serviceSeeded.checkout, env,
      exec: localFetchExec(serviceSeeded.remote, env),
      space: makeSpace({ checkout: serviceSeeded.checkout, libCheckout: libSeeded.checkout }),
      iterationStore: openIterationStore(path.join(stateDir, 'iterations.json')),
      worktreeStore: openWorktreeStore(path.join(stateDir, 'worktrees.json')),
      executionStore: openExecutionStore(path.join(stateDir, 'executions.json')),
      reviewStore: openReviewStore(path.join(stateDir, 'reviews.json')),
      prStore: openExecutionPrStore(path.join(stateDir, 'execution-prs.json')),
      mergeStore: openIntegrationMergeStore(path.join(stateDir, 'merges.json')),
      conflictStore: openMergeConflictStore(path.join(stateDir, 'merge-conflicts.json')),
      iteration: null,
    }
    // ---- Trusted test adapter layer (layer-annotated): native-shaped events are appended
    // to a persisted JSONL and read back — same shape #19 reads from sessionController.events:
    // {type, seq, time, data:{content:[{type:'text',text}], source:{rpcId}}}. The production
    // service derives decision evidence from these events itself; callers cannot pass evidence.
    // A full real-Host inbox layer is the #31 consult-check pattern (see run-merge-conflict-host-check).
    const nativeEventLog = path.join(stateDir, 'native-events.jsonl')
    const nativeEvents = []
    const recordNativeEvent = (sessionId, author, text, rpcId = null) => {
      const type = author === 'user' ? 'user/message' : 'assistant/message'
      const event = { sessionId, type, seq: nativeEvents.length + 1, time: Date.now(), data: { role: author, content: [{ type: 'text', text }], source: { kind: author, ...(rpcId ? { rpcId } : {}) } } }
      nativeEvents.push(event)
      fs.appendFileSync(nativeEventLog, JSON.stringify(event) + '\n')
      return event
    }
    const readNativeEvents = sessionId => fs.readFileSync(nativeEventLog, 'utf8')
      .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(event => event.sessionId === sessionId)
    const inbox = new Map()
    const nativeDispatch = (sessionId, request) => {
      if (!inbox.has(sessionId)) inbox.set(sessionId, [])
      inbox.get(sessionId).push(request)
      recordNativeEvent(sessionId, 'user', `[HIVE-CONFLICT ${request.requestId}] 工单 ${request.issueKey} 合入冲突（${request.files.join(', ')}）：${request.reason}`, request.requestId)
      return { accepted: true, at: new Date().toISOString(), requestId: request.requestId }
    }
    const nativeProbe = (sessionId, { requestId }) => {
      const entries = inbox.get(sessionId) ?? []
      return entries.some(entry => entry.requestId === requestId) ? { accepted: true, requestId } : null
    }
    const service = createMergeConflictService({ conflictStore: ctx.conflictStore, dispatch: nativeDispatch, probe: nativeProbe, readNativeEvents })
    const adapterEnv = () => ({ ...env, HIVE_FAKE_GH_BARE: ctx.remote })
    const prAdapter = () => createGhExecutionPrAdapter({ exec: execFileAsync, env: adapterEnv(), pushUrl: ctx.remote, pushTimeoutMs: 30_000 })
    const mergeAdapter = () => createGhIntegrationMergeAdapter({ exec: execFileAsync, env: adapterEnv(), pushUrl: ctx.remote })
    const tip = () => git(ctx.remote, ['rev-parse', `refs/heads/${ctx.iteration.branch}`], env)
    const refuse = async (label, fn) => {
      const mergesBefore = ghMerges().length
      const tipBefore = await tip()
      let code = 'NO_ERROR'
      let message = ''
      try { await fn() } catch (error) { code = error?.code ?? 'UNKNOWN'; message = String(error?.message ?? error).slice(0, 300) }
      const result = { label, code, message, mergeCalls: ghMerges().length - mergesBefore, tipMoved: tipBefore !== await tip() }
      refusals.push(result)
      return result
    }

    async function syncLocalIntegrationBranch() {
      await ctx.exec('git', ['-C', ctx.checkout, 'fetch', '--no-tags', 'origin', ctx.iteration.branch], {})
      const fetched = (await ctx.exec('git', ['-C', ctx.checkout, 'rev-parse', 'FETCH_HEAD'], {})).stdout.trim()
      await ctx.exec('git', ['-C', ctx.checkout, 'update-ref', `refs/heads/${ctx.iteration.branch}`, fetched], {})
    }

    async function prepareIssue({ number, title, changes, tests }) {
      if (ctx.iteration) await syncLocalIntegrationBranch()
      const intake = makeIntake({ number, title })
      const slot = { slotId: `slot-${number}`, status: 'granted', spaceId: ctx.space.id, issueKey: `${intake.repoKey}#${intake.number}` }
      if (!ctx.iteration) {
        const ensured = await ensureIterationBranch({ space: ctx.space, intake, store: ctx.iterationStore, exec: ctx.exec, env })
        ctx.iteration = ensured.record
        await ctx.exec('git', ['-C', ctx.checkout, 'push', ctx.remote, `refs/heads/${ensured.record.branch}:refs/heads/${ensured.record.branch}`], {})
      }
      const prepared = await prepareIssueWorktree({ space: ctx.space, intake, slot, store: ctx.worktreeStore, iterationStore: ctx.iterationStore, exec: ctx.exec, env })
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
      const executorSessionId = `session-executor-${number}`
      ctx.executionStore.update(acquired.record.id, next => {
        next.worktreePath = worktreePath
        next.branch = prepared.record.branch
        next.baseCommit = prepared.record.baseCommit
        next.originalSessionId = executorSessionId
        next.sessionId = executorSessionId
        next.sessions = [{ sessionId: executorSessionId, replaces: null, reason: 'initial', acquiredAt: new Date().toISOString() }]
        next.status = 'settled'
      })
      const review = ctx.reviewStore.start({
        space: ctx.space, intake, executionId: acquired.record.id, executorSessionId,
        worktreePath, branch: prepared.record.branch, baseCommit: prepared.record.baseCommit,
        requirements: { source: intake.url, title: intake.title, body: `工单正文：${title}。` },
        reviewer: { sessionId: `session-reviewer-${number}`, agentId: 'reviewer', model: null },
        candidateCommit,
      })
      ctx.reviewStore.submitRound(review.id, {
        reviewerSessionId: `session-reviewer-${number}`, axes: completedAxes(), findings: [], skills: [],
        changedFiles: Object.keys(changes),
        tests: tests.map((command, index) => ({ command, exitCode: 0, summary: 'fixture evidence', native: { sessionId: executorSessionId, seq: index + 1, head: candidateCommit, cwd: worktreePath } })),
      })
      const execution = ctx.executionStore.getByIssue(intake.repoKey, intake.number)
      return { intake, slot, prepared, worktreePath, candidateCommit, execution, executorSessionId }
    }

    async function deliverPr(issue) {
      return createExecutionPr({
        space: ctx.space, intake: issue.intake, executionStore: ctx.executionStore, reviewStore: ctx.reviewStore,
        iterationStore: ctx.iterationStore, prStore: ctx.prStore, prAdapter: prAdapter(), exec: ctx.exec, env,
      })
    }

    const mergeIssue = (issue, overrides = {}) => mergeExecutionPr({
      space: ctx.space, intake: issue.intake, executionStore: ctx.executionStore, reviewStore: ctx.reviewStore,
      iterationStore: ctx.iterationStore, prStore: ctx.prStore, mergeStore: ctx.mergeStore,
      mergeAdapter: mergeAdapter(), exec: ctx.exec, env, conflictStore: ctx.conflictStore, ...overrides,
    })

    async function executorResolve(issue, resolutions) {
      await ctx.exec('git', ['-C', issue.worktreePath, 'fetch', '--no-tags', 'origin', ctx.iteration.branch], {})
      try { await ctx.exec('git', ['-C', issue.worktreePath, 'merge', '--no-edit', `origin/${ctx.iteration.branch}`], {}) } catch { /* conflict expected */ }
      for (const [file, content] of Object.entries(resolutions)) {
        const full = path.join(issue.worktreePath, file)
        fs.mkdirSync(path.dirname(full), { recursive: true })
        fs.writeFileSync(full, content)
      }
      await ctx.exec('git', ['-C', issue.worktreePath, 'add', '.'], {})
      await ctx.exec('git', ['-C', issue.worktreePath, 'commit', '-m', `resolve integration conflict for #${issue.intake.number}`], {})
      return git(issue.worktreePath, ['rev-parse', 'HEAD'], env)
    }

    /** Affected prior tests: recorded commands of previously merged candidates that touched the contested files. */
    function priorTestsFor(conflict, priors) {
      const contested = new Set(conflict.conflict.files)
      const tests = []
      for (const prior of priors) {
        const overlap = (prior.checks?.affectedFiles ?? []).some(file => contested.has(file))
        if (!overlap) continue
        const priorExecution = ctx.executionStore.getByIssue(prior.repoKey, Number(String(prior.issueKey).split('#')[1]))
        const priorReview = priorExecution ? ctx.reviewStore.getByExecution(priorExecution.id) : null
        const round = priorReview?.rounds?.at(-1)
        for (const test of round?.tests ?? []) tests.push({ issueKey: prior.issueKey, command: test.command })
      }
      return tests
    }

    async function resolveAndRecord(issue, conflict, newCommit, bySessionId, note) {
      const currentTip = await tip()
      const priors = ctx.mergeStore.listByIteration(ctx.iteration.id).filter(item => item.status === 'merged')
      const changedFilesOf = async commit => {
        const output = await git(issue.worktreePath, ['diff', '--name-only', issue.execution.baseCommit, commit], env)
        return output === '' ? [] : output.split('\n').filter(Boolean)
      }
      const verdict = await assertOrdinaryResolution({
        exec: ctx.exec, execution: issue.execution, conflictRecord: conflict, priorMerged: priors,
        newCandidateCommit: newCommit, tipSha: currentTip, integrationBranch: ctx.iteration.branch,
        changedFilesOf, priorTests: priorTestsFor(conflict, priors), env,
      })
      await resolveMergeConflict({
        conflictStore: ctx.conflictStore, conflictId: conflict.id, bySessionId, note,
        verification: {
          ok: true, commit: newCommit, worktreePath: issue.worktreePath,
          preservedPrior: verdict.preservedPrior, priorRerun: verdict.priorRerun,
          trialMerge: { ok: true, tip: currentTip },
        },
      })
      return verdict
    }

    function reviewCandidate(issue, candidateCommit, tests) {
      const reviewerSessionId = `session-reviewer-${issue.intake.number}`
      const review = ctx.reviewStore.start({
        space: ctx.space, intake: issue.intake, executionId: issue.execution.id, executorSessionId: issue.executorSessionId,
        worktreePath: issue.worktreePath, branch: issue.execution.branch, baseCommit: issue.execution.baseCommit,
        requirements: { source: issue.intake.url, title: issue.intake.title, body: `工单正文（复验）：${issue.intake.title}。` },
        reviewer: { sessionId: reviewerSessionId, agentId: 'reviewer', model: null },
        candidateCommit,
      })
      ctx.reviewStore.submitRound(review.id, {
        reviewerSessionId, axes: completedAxes(), findings: [], skills: [],
        changedFiles: [],
        tests: tests.map((command, index) => ({ command, exitCode: 0, summary: 'fixture evidence', native: { sessionId: issue.executorSessionId, seq: 100 + index, head: candidateCommit, cwd: issue.worktreePath } })),
      })
      return ctx.reviewStore.getById(review.id)
    }


    const formalBefore = {
      serviceMain: await git(ctx.remote, ['rev-parse', 'refs/heads/main'], env),
      serviceDev: await git(ctx.remote, ['rev-parse', 'refs/heads/dev'], env),
      libMain: await git(libSeeded.remote, ['rev-parse', 'refs/heads/main'], env),
    }

    check('MC01', '隔离运行目录：user-home/state/bin(合成 gh) 与两个裸远端都在 /tmp 一次性目录',
      fs.existsSync(userHome) && fs.existsSync(stateDir) && fs.existsSync(path.join(binDir, 'gh')) && fs.existsSync(ctx.remote) && fs.existsSync(libSeeded.remote))

    // ---------------- Scene A: ordinary conflict, native notice, C attack, archive ----------------
    mark('scene A: issue 21 merges clean; issue 22 conflicts and is routed to its CURRENT executor session only')
    const i21 = await prepareIssue({ number: 21, title: '第一子单', changes: { 'module.js': 'export const rate = 100\nexport const one = 1\n' }, tests: ["grep -q 'export const one = 1' module.js"] })
    const i22 = await prepareIssue({ number: 22, title: '第二子单', changes: { 'module.js': 'export const rate = 200\n' }, tests: ["grep -q 'export const rate = 200' module.js"] })
    await deliverPr(i21)
    await deliverPr(i22)
    const m21 = await mergeIssue(i21)
    check('MC02', '候选 21 先合入，成为 22 的前序成果（真实合并提交）', m21.merged === true && m21.record.status === 'merged', { mergeCommit: m21.record.merge.commit })
    const i21HeadBefore = await git(i21.worktreePath, ['rev-parse', 'HEAD'], env)
    const refusal22 = await refuse('issue-22-conflict', () => mergeIssue(i22))
    const conflict22 = ctx.conflictStore.findLatestByExecution(i22.execution.id)
    check('MC03', '22 与 21 冲突：拒绝合入、零远端写入，冲突记录路由给 22 的当前执行会话，PR 与尝试回执保留',
      refusal22.code === 'CONFLICT_SUSPECTED' && refusal22.mergeCalls === 0 && !refusal22.tipMoved)
    check('MC03b', '归属与回执：service 负责人身份、原始 PR 回执、CONFLICT_SUSPECTED 尝试回执、目标仅当前执行会话',
      conflict22 && conflict22.ownership.repoOwner.sessionId === 'session-owner-service' && conflict22.receipts.pr.number > 0
        && conflict22.receipts.attempt?.code === 'CONFLICT_SUSPECTED'
        && JSON.stringify(conflict22.route.targetSessionIds) === JSON.stringify(['session-executor-22']))

    const reentry22 = await refuse('issue-22-reentry-unresolved', () => mergeIssue(i22))
    check('MC04', '未解决的旧候选重新入队被拒绝（复验证据不足不入队），仍零写入',
      reentry22.code === 'CONFLICT_NOT_QUEUED' && reentry22.mergeCalls === 0 && !reentry22.tipMoved, reentry22)

    mark('scene A: native notice delivery — persisted before send, structured acceptance, single current-session target')
    const delivery1 = await service.deliver({ conflictId: conflict22.id })
    const inbox22 = (inbox.get('session-executor-22') ?? []).length
    check('MC-D1', '原执行者真实收到普通冲突通知（先持久化后发送、结构化接受回执、事件日志匹配请求）',
      delivery1.results.length === 1 && delivery1.results[0].sessionId === 'session-executor-22'
        && delivery1.results[0].status === 'sent' && delivery1.results[0].receipt?.accepted === true
        && delivery1.results[0].receipt?.requestId === `hive:conflict-notice:${conflict22.id}:session-executor-22`
        && inbox22 === 1
        && JSON.parse(fs.readFileSync(nativeEventLog, 'utf8').trim().split('\n').at(-1)).sessionId === 'session-executor-22',
      delivery1.results)
    const [delivery2, delivery2b] = await Promise.all([service.deliver({ conflictId: conflict22.id }), service.deliver({ conflictId: conflict22.id })])
    check('MC-D2', '重复与并发投递按持久键与在途守卫只发一次（幂等去重）',
      delivery2.results[0].deduplicated === true && (delivery2b.results[0].deduplicated === true || delivery2b.results[0].status === 'inflight')
        && (inbox.get('session-executor-22') ?? []).length === 1)
    check('MC-D3', '普通冲突不广播：无 originalSessionId/历史谱系/无关会话目标',
      [...inbox.keys()].every(sessionId => sessionId === 'session-executor-22'))
    recordNativeEvent('session-main-1', 'model', `模型回合转述：冲突 ${conflict22.id} 似乎可以继续（自由参数，非用户裁定）`)
    const modelDecision = await refuse('model-free-params-decision', () => service.decide({
      conflictId: conflict22.id, bySessionId: 'session-main-1', action: 'user-decision', note: '模型参数冒充用户',
    }))
    check('MC-D3b', '主会话内模型回合/自由参数不能登记用户裁定（无当前原生用户回合证据）', modelDecision.code === 'DECISION_EVIDENCE_REQUIRED', modelDecision)
    const badDecide = await refuse('unknown-source-decision', () => decideMergeConflict({
      conflictStore: ctx.conflictStore, conflictId: conflict22.id, bySessionId: 'session-owner-lib', action: 'owner-decision', note: '试图裁定普通冲突',
    }))
    check('MC-D4', '另一仓/未知来源不能裁定普通冲突（DECISION_UNTRUSTED）', badDecide.code === 'DECISION_UNTRUSTED', badDecide)

    mark('scene A: a bad resolution that drops the prior work fails the PRIOR affected re-verification')
    const badResolution = await executorResolve(i22, { 'module.js': 'export const rate = 200\n' })
    const badVerdict = await assertOrdinaryResolution({
      exec: ctx.exec, execution: i22.execution, conflictRecord: conflict22, priorMerged: ctx.mergeStore.listByIteration(ctx.iteration.id).filter(m => m.status === 'merged'),
      newCandidateCommit: badResolution, tipSha: await tip(), integrationBranch: ctx.iteration.branch,
      changedFilesOf: async commit => git(i22.worktreePath, ['diff', '--name-only', i22.execution.baseCommit, commit], env).then(out => out === '' ? [] : out.split('\n').filter(Boolean)),
      priorTests: [{ issueKey: 'github.com/acme-org/service#21', command: "grep -q 'export const one = 1' module.js" }], env,
    }).then(() => 'RESOLVED').catch(error => error.code)
    check('MC05', '丢弃 21 成果的解决提交：前序受影响复验在解决后试合并树上真实非零退出（PRIOR_RERUN_FAILED），拒绝登记', badVerdict === 'PRIOR_RERUN_FAILED', { badVerdict })
    const stillOpen = ctx.conflictStore.findLatestByExecution(i22.execution.id)
    check('MC05b', '拒绝后冲突登记仍未解决，继续阻塞入队', stillOpen && stillOpen.status === 'routed')

    mark('scene A: the current executor resolves in its OWN worktree; independent commit C cannot queue')
    const goodResolution = await executorResolve(i22, { 'module.js': 'export const rate = 200 // 经 21 的 100 协调\nexport const one = 1\n' })
    const verdict22 = await resolveAndRecord(i22, stillOpen, goodResolution, i22.executorSessionId, '当前执行会话只改本工单现场，保留 21 的 one=1')
    const resolved22 = ctx.conflictStore.findById(stillOpen.id)
    const i21HeadAfter = await git(i21.worktreePath, ['rev-parse', 'HEAD'], env)
    check('MC06', '解决登记：真实试合并核验通过，登记人为当前执行会话，21 现场与内容原样',
      resolved22.status === 'resolved' && resolved22.resolution.bySessionId === i22.executorSessionId
        && verdict22.preservedPrior.some(entry => entry.issueKey === 'github.com/acme-org/service#21')
        && i21HeadBefore === i21HeadAfter
        && (await git(i22.worktreePath, ['show', `${goodResolution}:module.js`], env)).includes('export const one = 1'),
      { resolution: resolved22.resolution && { commit: resolved22.resolution.commit, by: resolved22.resolution.bySessionId } })

    mark('scene A: independent commit C with its own passing review cannot queue while resolved=B')
    await ctx.exec('git', ['-C', i22.worktreePath, 'commit', '--allow-empty', '-m', 'chore: cosmetic commit C'], {})
    const cCommit = await git(i22.worktreePath, ['rev-parse', 'HEAD'], env)
    reviewCandidate(i22, cCommit, ['true'])
    await syncLocalIntegrationBranch()
    await deliverPr(i22)
    const attackC = await refuse('attack-independent-commit-C', () => mergeIssue(i22))
    check('MC07', 'resolved=B 下独立提交 C 即使有单独普通审查也零写入不入队（解决 SHA 不对应）',
      attackC.code === 'CONFLICT_NOT_QUEUED' && attackC.mergeCalls === 0 && !attackC.tipMoved, attackC)
    check('MC07b', 'C 被拒后冲突登记仍为 resolved（未误归档）', ctx.conflictStore.findById(stillOpen.id).status === 'resolved')

    mark('scene A: the chain returns to B (C discarded on the isolated remote); B really merges and ARCHIVES')
    await ctx.exec('git', ['-C', i22.worktreePath, 'reset', '--hard', goodResolution], {})
    await ctx.exec('git', ['-C', i22.worktreePath, 'push', '--force', ctx.remote, `HEAD:${i22.execution.branch}`], {})
    reviewCandidate(i22, goodResolution, ["grep -q 'export const one = 1' module.js", "grep -q 'rate = 200' module.js"])
    await syncLocalIntegrationBranch()
    await deliverPr(i22)
    const m22 = await mergeIssue(i22)
    check('MC08', '同一 SHA 的通过审查 + 已登记解决 + 目标未前进 → 22 重新入队并真实合入（按影响复验重跑通过）',
      m22.merged === true && m22.reverify.rerun.length === 2 && m22.reverify.rerun.every(entry => entry.exitCode === 0),
      { mergeCommit: m22.record?.merge?.commit })
    const archived22 = ctx.conflictStore.findById(stillOpen.id)
    check('MC09', 'B 真实合入后冲突归档：closed + 实际合并回执（mergeCommit == 合并登记）',
      archived22.status === 'closed' && archived22.archived?.mergeCommit === m22.record.merge.commit,
      { status: archived22.status, archived: archived22.archived })

    // ---------------- Scene B: design surface -> owner; stale target refuses; re-resolution re-queues ----------------
    mark('scene B: a design-surface conflict is routed to the repository OWNER through the trusted decision entry')
    const i61 = await prepareIssue({ number: 61, title: '设计基线', changes: { 'docs/DESIGN.md': '设计基线 A\n' }, tests: ["grep -q '设计基线 A' docs/DESIGN.md"] })
    const i62 = await prepareIssue({ number: 62, title: '设计调整', changes: { 'docs/DESIGN.md': '设计基线 B\n' }, tests: ['true'] })
    await deliverPr(i61)
    await deliverPr(i62)
    await mergeIssue(i61)
    const refusal62 = await refuse('issue-62-design-conflict', () => mergeIssue(i62, { conflictProposal: { kind: 'repo-design', reason: 'docs/DESIGN.md 是仓内设计契约面，需负责人裁定' }, actorSessionId: 'session-main-1' }))
    const conflict62 = ctx.conflictStore.findLatestByExecution(i62.execution.id)
    check('MC10', '62 的设计面冲突路由给 service 负责人会话，状态 awaiting-owner，零写入',
      refusal62.code === 'CONFLICT_SUSPECTED' && conflict62 && conflict62.status === 'awaiting-owner'
        && conflict62.route.kind === 'repo-owner' && JSON.stringify(conflict62.route.targetSessionIds) === JSON.stringify(['session-owner-service']),
      { refusal: refusal62, route: conflict62?.route })
    const reentry62 = await refuse('issue-62-awaiting-owner', () => mergeIssue(i62))
    check('MC11', '负责人未裁定前不入队（需负责人决定场景）', reentry62.code === 'CONFLICT_NOT_QUEUED' && reentry62.mergeCalls === 0, reentry62)
    const badOwnerDecide = await refuse('executor-cannot-decide-design', () => service.decide({
      conflictId: conflict62.id, bySessionId: 'session-executor-62', action: 'owner-decision', note: '执行会话试图裁定设计面',
    }))
    check('MC12', '非路由目标会话（执行会话）不能裁定设计面冲突', badOwnerDecide.code === 'DECISION_UNTRUSTED', badOwnerDecide)
    recordNativeEvent('session-owner-service', 'owner', `对冲突 ${conflict62.id} 回执：同意 A 为基线。范围：docs/DESIGN.md 保留基线段落、并入 B 调整`)
    const wrongNotice = await refuse('owner-reply-without-delivered-notice', () => service.decide({
      conflictId: conflict62.id, bySessionId: 'session-owner-service', action: 'owner-decision', note: '回执先于任何实际投递',
    }))
    check('MC12c', '负责人回执必须绑定本次已实际投递的通知（未投递即回执→无可信关联，拒绝）', wrongNotice.code === 'DECISION_EVIDENCE_INVALID', wrongNotice)
    const delivery62 = await service.deliver({ conflictId: conflict62.id })
    check('MC12b', '设计面冲突通知实际投递给 service 负责人并被接受', delivery62.results[0].sessionId === 'session-owner-service' && delivery62.results[0].receipt?.accepted === true)
    recordNativeEvent('session-owner-service', 'owner', `对冲突 ${conflict62.id} 回执：同意 A 为基线。范围：docs/DESIGN.md 保留基线段落、并入 B 调整`)
    await service.decide({
      conflictId: conflict62.id, bySessionId: 'session-owner-service', action: 'owner-decision', note: '负责人裁定：A 为基线，B 作为后续段落保留',
    })

    mark('scene B: owner-decided resolution lands; an unrelated merge advances the tip and STALES the evidence')
    const resolution62 = await executorResolve(i62, { 'docs/DESIGN.md': '设计基线 A\n调整 B（负责人裁定并入）\n' })
    await resolveAndRecord(i62, ctx.conflictStore.findById(conflict62.id), resolution62, 'session-main-1', '按负责人裁定解决，登记人：空间总管')
    reviewCandidate(i62, resolution62, ["grep -q '设计基线 A' docs/DESIGN.md", "grep -q '调整 B' docs/DESIGN.md"])
    await syncLocalIntegrationBranch()
    await deliverPr(i62)
    const i63 = await prepareIssue({ number: 63, title: '并行杂项', changes: { 'chore-63.js': 'export const chore63 = true\n' }, tests: ['true'] })
    await deliverPr(i63)
    const m63 = await mergeIssue(i63)
    check('MC13', '无冲突的 63 正常合入，目标 tip 前进（解决证据因此过期）', m63.merged === true, { mergeCommit: m63.record?.merge?.commit })
    const stale62 = await refuse('issue-62-stale-target-tip', () => mergeIssue(i62))
    check('MC14', '登记的解决证据相对旧 tip，当前目标已前进：零写入不入队，需按新 tip 重新核验',
      stale62.code === 'CONFLICT_NOT_QUEUED' && stale62.mergeCalls === 0 && !stale62.tipMoved, stale62)

    mark('scene B: re-resolution against the advanced tip re-queues and lands (same candidate, fresh real evidence)')
    await resolveAndRecord(i62, ctx.conflictStore.findById(conflict62.id), resolution62, 'session-main-1', '目标前进后按新 tip 重新核验解决')
    const reResolved = ctx.conflictStore.findById(conflict62.id)
    check('MC15', '重新解决以新证据覆盖旧证据（decisions 含 re-resolve，resolution.tip 为新 tip）',
      reResolved.resolution.commit === resolution62
        && reResolved.decisions.some(entry => entry.action === 're-resolve')
        && reResolved.resolution.trialMerge.tip === await tip())
    const m62 = await mergeIssue(i62)
    check('MC16', '重新解决 + 同 SHA 审查后 62 真实合入', m62.merged === true, { mergeCommit: m62.record?.merge?.commit })

    // ---------------- Scene C: product / beyond-authorization -> pending-decision, user-only ----------------
    mark('scene C: a product-level conflicting change only suspends THE AFFECTED merge; only the coordination user decides')
    const i71 = await prepareIssue({ number: 71, title: '官方口径', changes: { 'PRODUCT.md': '官方口径 v1\n' }, tests: ["grep -q '官方口径 v1' PRODUCT.md"] })
    const i72 = await prepareIssue({ number: 72, title: '口径草稿', changes: { 'PRODUCT.md': '草稿覆盖口径\n' }, tests: ['true'] })
    await deliverPr(i71)
    await deliverPr(i72)
    await mergeIssue(i71)
    const productTipBefore = await tip()
    const refusal72 = await refuse('issue-72-product-conflict', () => mergeIssue(i72, { conflictProposal: { kind: 'product', reason: 'PRODUCT.md 冲突涉及产品口径变化，超出当前合入授权' }, actorSessionId: 'session-main-1' }))
    const conflict72 = ctx.conflictStore.findLatestByExecution(i72.execution.id)
    const i72Head = await git(i72.worktreePath, ['rev-parse', 'HEAD'], env)
    const remoteProduct = await git(ctx.remote, ['show', `${await tip()}:PRODUCT.md`], env)
    check('MC17', '产品/超授权冲突：相关合入标待决，零修改（tip 与 PRODUCT.md 不变、72 现场不动）',
      refusal72.code === 'CONFLICT_SUSPECTED' && conflict72 && conflict72.status === 'pending-decision' && await tip() === productTipBefore
        && remoteProduct === '官方口径 v1' && i72Head === i72.candidateCommit,
      { refusal: refusal72, status: conflict72?.status })
    const reentry72 = await refuse('issue-72-pending-decision', () => mergeIssue(i72))
    check('MC18', '待决期间重新入队被拒绝（MERGE_PENDING_DECISION），仍零写入',
      reentry72.code === 'MERGE_PENDING_DECISION' && reentry72.mergeCalls === 0 && !reentry72.tipMoved, reentry72)

    mark('scene C: resolution BEFORE the user decision is refused; only the coordination user decides')
    const resolution72 = await executorResolve(i72, { 'PRODUCT.md': '官方口径 v1\n补充说明（用户已裁定）\n' })
    const earlyResolve = await refuse('resolve-before-user-decision', () => resolveAndRecord(i72, ctx.conflictStore.findById(conflict72.id), resolution72, 'session-main-1', '抢跑解决'))
    check('MC19', '用户裁定前登记解决被拒绝（DECISION_MISSING）', earlyResolve.code === 'DECISION_MISSING', earlyResolve)
    const fakeUser = await refuse('non-main-user-decision', () => service.decide({
      conflictId: conflict72.id, bySessionId: 'session-executor-72', action: 'user-decision', note: '执行会话冒充用户裁定',
    }))
    check('MC20', '非协调主会话的用户裁定被拒绝（模型参数/任意 ID 不替代批准）', fakeUser.code === 'DECISION_UNTRUSTED', fakeUser)
    recordNativeEvent('session-main-1', 'user', `对冲突 ${conflict72.id} 裁定：同意继续并入。范围：PRODUCT.md 保留 v1 并补充说明`)
    await service.decide({
      conflictId: conflict72.id, bySessionId: 'session-main-1', action: 'user-decision', note: '用户裁定：v1 为官方口径，草稿作为补充说明并入',
    })
    await resolveAndRecord(i72, ctx.conflictStore.findById(conflict72.id), resolution72, 'session-main-1', '按用户裁定解决')
    reviewCandidate(i72, resolution72, ["grep -q '官方口径 v1' PRODUCT.md", "grep -q '补充说明' PRODUCT.md"])
    await syncLocalIntegrationBranch()
    await deliverPr(i72)
    const m72 = await mergeIssue(i72)
    check('MC21', '用户裁定并保留前序后 72 重新入队并真实合入', m72.merged === true, { mergeCommit: m72.record?.merge?.commit })

    // ---------------- Scene D: cross-repo interface -> both bound owners, unknown sources cannot decide ----------------
    mark('scene D: a cross-repo interface conflict coordinates BOTH bound repositories owners via explicit trusted association')
    const i81 = await prepareIssue({ number: 81, title: '接口基线', changes: { 'contracts/api.yaml': 'version: 1\n' }, tests: ["grep -q 'version: 1' contracts/api.yaml"] })
    const i82 = await prepareIssue({ number: 82, title: '接口升级', changes: { 'contracts/api.yaml': 'version: 2\n' }, tests: ['true'] })
    await deliverPr(i81)
    await deliverPr(i82)
    await mergeIssue(i81)
    const refusal82 = await refuse('issue-82-cross-repo-conflict', () => mergeIssue(i82, {
      conflictProposal: { kind: 'cross-repo', reason: 'contracts/api.yaml 是 service/lib 共享接口契约', associatedRepoKeys: ['github.com/acme-org/lib'] },
      actorSessionId: 'session-main-1',
    }))
    const conflict82 = ctx.conflictStore.findLatestByExecution(i82.execution.id)
    check('MC22', '跨仓接口冲突：按显式可信关联协调 service 与 lib 两仓负责人，两仓归属保留，零写入',
      refusal82.code === 'CONFLICT_SUSPECTED' && conflict82 && conflict82.status === 'awaiting-owner' && conflict82.route.kind === 'cross-repo'
        && [...conflict82.route.targetSessionIds].sort().join(',') === 'session-owner-lib,session-owner-service'
        && conflict82.ownership.associatedOwners.some(owner => owner.id === 'owner-lib'),
      { refusal: refusal82, route: conflict82?.route })
    const untrusted = await refuse('cross-repo-untrusted-association', () => mergeExecutionPr({
      space: ctx.space, intake: i82.intake, executionStore: ctx.executionStore, reviewStore: ctx.reviewStore,
      iterationStore: ctx.iterationStore, prStore: ctx.prStore, mergeStore: ctx.mergeStore,
      mergeAdapter: mergeAdapter(), exec: ctx.exec, env, conflictStore: openMergeConflictStore(path.join(stateDir, 'throwaway-conflicts.json')),
      conflictProposal: { kind: 'cross-repo', reason: 'x', associatedRepoKeys: ['github.com/evil/other'] },
    }))
    check('MC23', '未绑定在本空间内的“关联仓”被拒绝协调（可信关联核验），零写入', untrusted.code === 'CONFLICT_SUSPECTED' && untrusted.mergeCalls === 0, untrusted)
    const strangerDecide = await refuse('stranger-owner-decision', () => service.decide({
      conflictId: conflict82.id, bySessionId: 'session-owner-evil', action: 'owner-decision', note: '未知负责人裁定',
    }))
    check('MC24', '未知来源负责人裁定被拒绝（DECISION_UNTRUSTED）', strangerDecide.code === 'DECISION_UNTRUSTED', strangerDecide)
    const delivery82 = await service.deliver({ conflictId: conflict82.id })
    check('MC24b', '跨仓冲突通知分别实际投递给两仓负责人并被接受', delivery82.results.length === 2 && delivery82.results.every(entry => entry.receipt?.accepted === true))
    const noticeKeyOf = sessionId => delivery82.results.find(entry => entry.sessionId === sessionId).key
    recordNativeEvent('session-owner-lib', 'owner', `对冲突 ${conflict82.id} 回执：同意兼容 v1 读取。范围：contracts/api.yaml 保留 version 1、v2 字段并进`)
    await service.decide({
      conflictId: conflict82.id, bySessionId: 'session-owner-lib', action: 'owner-decision', note: 'lib 负责人：兼容 v1 读取，v2 新增字段可并进',
    })
    const i82Head = await git(i82.worktreePath, ['rev-parse', 'HEAD'], env)
    const i82Tip = await tip()
    const partialResolve = await refuse('cross-repo-resolve-with-one-owner', () => service.resolve({
      conflictId: conflict82.id, bySessionId: 'session-main-1', note: '只有一位负责人裁定就解决',
      verification: { ok: true, commit: i82Head, worktreePath: i82.worktreePath, preservedPrior: [], priorRerun: [], trialMerge: { ok: true, tip: i82Tip } },
    }))
    check('MC24c', '跨仓冲突只凭一位负责人裁定不能登记解决（保留各被要求负责人回执）', partialResolve.code === 'DECISION_MISSING', partialResolve)
    recordNativeEvent('session-owner-service', 'owner', `对冲突 ${conflict82.id} 回执：同意并进。范围：contracts/api.yaml 按 v1 基线并入 v2 兼容字段`)
    await service.decide({
      conflictId: conflict82.id, bySessionId: 'session-owner-service', action: 'owner-decision', note: 'service 负责人：同意并进',
    })
    const resolution82 = await executorResolve(i82, { 'contracts/api.yaml': 'version: 1\nrevision: v2-compatible\n' })
    await resolveAndRecord(i82, ctx.conflictStore.findById(conflict82.id), resolution82, 'session-main-1', '两仓负责人裁定后解决')
    reviewCandidate(i82, resolution82, ["grep -q 'version: 1' contracts/api.yaml"])
    await syncLocalIntegrationBranch()
    await deliverPr(i82)
    const m82 = await mergeIssue(i82)
    check('MC25', '两仓负责人裁定后 82 重新入队并真实合入', m82.merged === true, { mergeCommit: m82.record?.merge?.commit })

    const formalAfter = {
      serviceMain: await git(ctx.remote, ['rev-parse', 'refs/heads/main'], env),
      serviceDev: await git(ctx.remote, ['rev-parse', 'refs/heads/dev'], env),
      libMain: await git(libSeeded.remote, ['rev-parse', 'refs/heads/main'], env),
    }
    check('MC26', '正式分支绝不自动合入：main/dev/lib main 整轮前后一致',
      JSON.stringify(formalBefore) === JSON.stringify(formalAfter), { formalBefore, formalAfter })
    const libCalls = ghLog().filter(call => JSON.stringify(call).includes('lib'))
    check('MC26b', '合成 gh 从未对 lib 发起任何调用', libCalls.length === 0, { libCalls: libCalls.length })

    record('checks.json', checks)
    record('conflicts.json', ctx.conflictStore.list())
    record('merge-records.json', ctx.mergeStore.list())
    record('refusals.json', refusals)
    record('gh-calls.jsonl', fs.existsSync(fakeGhLog) ? fs.readFileSync(fakeGhLog, 'utf8') : '')

    const passed = checks.filter(item => item.pass).length
    exitCode = passed === checks.length ? 0 : 1
    for (const item of checks.filter(entry => !entry.pass)) mark(`FAIL ${item.id}: ${item.description}`)
    mark(`checks: ${passed}/${checks.length} passed, exit ${exitCode}`)
  } catch (error) {
    mark(`FATAL: ${error?.stack ?? error}`)
    exitCode = 1
  } finally {
    if (!keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  return exitCode
}

main().then(code => { process.exitCode = code }).catch(error => { process.stderr.write(`${error?.stack ?? error}\n`); process.exitCode = 1 })
