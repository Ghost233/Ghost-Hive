import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openReleaseStore } from '../plugin/dsh-ghost-hive/lib/release-store.js'
import { openFinalMergeStore } from '../plugin/dsh-ghost-hive/lib/final-merge-store.js'
import { startIndependentReview, submitReviewRound } from '../plugin/dsh-ghost-hive/lib/review.js'
import { requestFinalPr } from '../plugin/dsh-ghost-hive/lib/release.js'
import { approveFinalMerge, approveFinalMergeFromNative, mergeApprovedFinal, finalMergeGate, parseApprovalInstruction, parseApprovalFields, readNativeApprovalTurn } from '../plugin/dsh-ghost-hive/lib/final-merge.js'
import { openStartAuthorizationStore } from '../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { createStartAuthorizationCommandHandler } from '../plugin/dsh-ghost-hive/lib/start/command.js'
import { evaluateMergePolicy, matchMergeAllowlist } from '../plugin/dsh-ghost-hive/lib/authorization/merge-policy.js'
import { createMergeModelAuthorizer } from '../plugin/dsh-ghost-hive/lib/authorization/merge-model.js'

const execFileAsync = promisify(execFile)
const BRANCH = 'issue/38-release'
const TARGET = 'main'
const ORIGIN_URL = 'https://github.com/acme-org/service.git'

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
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

function makeSpace(workspacePath, overrides = {}) {
  return {
    id: 'space-1',
    name: 'Alpha 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1',
      workspacePath,
      remote: { name: 'origin', url: ORIGIN_URL, host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: TARGET, source: 'local', ref: 'refs/heads/' + TARGET, remote: null },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
    },
    ...overrides,
  }
}

function makeIntake(overrides = {}) {
  return {
    id: 'intake-1',
    spaceId: 'space-1',
    spaceName: 'Alpha 单仓空间',
    mainSessionId: 'session-main-1',
    repoKey: 'github.com/acme-org/service',
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    repoName: 'service',
    number: 38,
    url: 'https://github.com/acme-org/service/issues/38',
    title: 'T37 deliver approved final candidate',
    bodyExcerpt: '完成后要求正式合入。', bodyTruncated: false,
    labels: ['hive', 'release'],
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T10:00:00.000Z', sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-21T10:00:01.000Z', sessionId: 'session-main-1', model: null },
    activity: [],
    ...overrides,
  }
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ' 已对照原需求与候选提交核对。' }]))
}

async function commitFile(worktree, name, content, message) {
  fs.writeFileSync(path.join(worktree, name), content)
  await git(worktree, ['add', name])
  await git(worktree, ['commit', '-m', message])
  return git(worktree, ['rev-parse', 'HEAD'])
}

function prSnapshot(entry) {
  return {
    number: entry.number,
    url: entry.url,
    state: entry.merged ? 'closed' : 'open',
    merged: Boolean(entry.merged),
    mergeCommitSha: entry.mergeCommitSha ?? null,
    mergeable: entry.mergeableNull ? null : (entry.merged ? true : (entry.mergeable ?? true)),
    base: { owner: 'acme-org', repo: 'service' },
    baseRefName: entry.baseRefName,
    head: { owner: 'acme-org', repo: 'service' },
    headRefName: entry.headRefName,
    headSha: entry.headSha,
  }
}
/**
 * Contract-shaped single-repo adapter. The merge performs a real
 * --no-ff merge of the pinned PR head into the bare remote's target branch,
 * so every confirmation must prove the merge commit's parents.
 */
function makeAdapter({ remote, registry, issues, login = 'alice', protection = {}, checks = [], failMerge = null, lagParents = false, mergeAdvancesTarget = false, failClose = null, lagCloseRead = false, failIssueReadOnce = false, closeAt = null, closeAppliesThenThrows = false, eventsOverride = null, eventsReadThrows = false, eventTimeMismatch = false, issueEvents = null, mergeableNull = false, onFirstStateRead = null, omit = [] } = {}) {
  const calls = { authenticate: [], readPr: [], readProtection: [], readCheckConclusions: [], readMergeParents: [], merge: [], closeIssue: [], readIssue: [], readIssueEvents: [], readIntegrationState: [] }
  const localEvents = issueEvents ?? []
  let laggedCloseRead = false
  const adapter = {
    calls,
    async authenticate() { calls.authenticate.push({ login }); return { login } },
    async readPr(request) {
      calls.readPr.push(request)
      const found = registry.find(item => item.number === request.number) ?? null
      if (found && mergeableNull) return { ...prSnapshot(found), mergeable: null }
      return found ? prSnapshot(found) : null
    },
    async readProtection(request) {
      calls.readProtection.push(request)
      if (protection instanceof Error) throw protection
      return protection
    },
    async readCheckConclusions(request) { calls.readCheckConclusions.push(request); return checks },
    async readMergeParents(request) {
      calls.readMergeParents.push(request)
      if (lagParents && calls.readMergeParents.length === 1) throw new Error('fixture: parents read lag')
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-parents-'))
      try {
        await execFileAsync('git', ['init', '--quiet', dir])
        await execFileAsync('git', ['-C', dir, 'fetch', '--quiet', remote, 'refs/heads/' + TARGET])
        const commit = request.sha ?? 'FETCH_HEAD'
        const stdout = (await execFileAsync('git', ['-C', dir, 'rev-parse', commit + '^1', commit + '^2'])).stdout.trim()
        return { parents: stdout.split('\n').map(item => item.trim()).filter(Boolean) }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    async merge(request) {
      calls.merge.push(request)
      if (failMerge) throw failMerge
      const pr = registry.find(item => item.number === request.number)
      if (!pr || pr.headSha !== request.candidateCommit || pr.merged) {
        throw Object.assign(new Error('fixture: merge sha rejected'), { code: 'MERGE_REJECTED' })
      }
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-merge-'))
      try {
        await execFileAsync('git', ['clone', remote, dir], { maxBuffer: 8 * 1024 * 1024 })
        await git(dir, ['config', 'user.email', 'hive@example.test'])
        await git(dir, ['config', 'user.name', 'Hive Test'])
        if (mergeAdvancesTarget) {
          // 模拟核对与实际合入之间正式目标被外部推进：REST 合的是新 tip，回执父节点与登记基准不一致。
          fs.writeFileSync(path.join(dir, 'raced.txt'), 'raced\n')
          await git(dir, ['add', '.'])
          await git(dir, ['commit', '-m', 'chore: raced advance'])
          await git(dir, ['push', 'origin', TARGET])
        }
        try {
          await execFileAsync('git', ['-C', dir, 'merge', '--no-ff', '--no-edit', request.candidateCommit], { maxBuffer: 8 * 1024 * 1024 })
        } catch (error) {
          throw Object.assign(new Error('fixture: 合入冲突 ' + (error?.stderr ?? '')), { code: 'MERGE_CONFLICT' })
        }
        await git(dir, ['push', 'origin', TARGET])
        const mergeCommit = await git(dir, ['rev-parse', 'HEAD'])
        pr.merged = true
        pr.mergeCommitSha = mergeCommit
        return { merged: true, sha: mergeCommit }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    async closeIssue(request) {
      calls.closeIssue.push(request)
      if (failClose) throw failClose
      const issue = issues.get(request.number) ?? { number: request.number, state: 'open', title: 'T37 deliver approved final candidate', url: 'https://github.com/acme-org/service/issues/38' }
      const closedAt = closeAt ?? new Date().toISOString()
      issue.state = 'closed'
      issue.closedAt = closedAt
      issues.set(request.number, issue)
      localEvents.push({ id: 'evt-' + localEvents.length, event: 'closed', actor: login, at: closedAt })
      if (closeAppliesThenThrows) throw Object.assign(new Error('fixture: 关单写入已生效但响应丢失'), { code: 'CLOSE_UNKNOWN' })
      // 真实 #42 createGhIntegrationSettleAdapter.closeIssue 返回形状：无 closedBy。
      return { number: issue.number, state: issue.state, closedAt }
    },
    async readIssue(request) {
      calls.readIssue.push(request)
      if (failIssueReadOnce && calls.readIssue.length === 1) throw new Error('fixture: issue read failed')
      if (lagCloseRead && calls.closeIssue.length > 0 && !laggedCloseRead) { laggedCloseRead = true; return { number: request.number, state: 'open', title: 'T37 deliver approved final candidate', url: 'https://github.com/acme-org/service/issues/38' } }
      const found = issues.get(request.number)
      return found ? { ...found } : { number: request.number, state: 'open', title: 'T37 deliver approved final candidate', url: 'https://github.com/acme-org/service/issues/38' }
    },
    async readIssueEvents(request) {
      calls.readIssueEvents.push(request)
      if (eventsReadThrows) throw new Error('fixture: events read failed')
      if (eventsOverride) return eventsOverride
      if (eventTimeMismatch) return localEvents.map(entry => ({ ...entry, at: new Date(Date.parse(entry.at) + 10000).toISOString() }))
      return localEvents.map(entry => ({ ...entry }))
    },
    // #42 readIntegrationState 语义的本地实现（真实裸仓）：包含性、恰好双亲、
    // 真实受影响路径与留存核对；onFirstStateRead 可在首次核对前改写正式分支
    // （rewrite=分支改写，revert=部分撤销）。
    async readIntegrationState(request) {
      calls.readIntegrationState ??= []
      calls.readIntegrationState.push(request)
      if (lagParents && calls.readIntegrationState.length === 1) throw new Error('fixture: integration state read lag')
      if (onFirstStateRead === 'rewrite') {
        onFirstStateRead = null
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-rewrite-'))
        try {
          await execFileAsync('git', ['clone', remote, dir], { maxBuffer: 8 * 1024 * 1024 })
          await git(dir, ['config', 'user.email', 'hive@example.test'])
          await git(dir, ['config', 'user.name', 'Hive Test'])
          await execFileAsync('git', ['-C', dir, 'reset', '--hard', request.baseTip], { maxBuffer: 8 * 1024 * 1024 })
          await execFileAsync('git', ['-C', dir, 'push', '-f', 'origin', request.branch], { maxBuffer: 8 * 1024 * 1024 })
        } finally {
          fs.rmSync(dir, { recursive: true, force: true })
        }
      } else if (onFirstStateRead === 'revert') {
        onFirstStateRead = null
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-partial-revert-'))
        try {
          await execFileAsync('git', ['clone', remote, dir], { maxBuffer: 8 * 1024 * 1024 })
          await git(dir, ['config', 'user.email', 'hive@example.test'])
          await git(dir, ['config', 'user.name', 'Hive Test'])
          await git(dir, ['rm', 'feature.js'])
          await git(dir, ['commit', '-m', 'chore: partial revert of candidate change'])
          await git(dir, ['push', 'origin', request.branch], { maxBuffer: 8 * 1024 * 1024 })
        } finally {
          fs.rmSync(dir, { recursive: true, force: true })
        }
      }
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-state-'))
      try {
        await execFileAsync('git', ['init', '--quiet', dir])
        await execFileAsync('git', ['-C', dir, 'fetch', '--quiet', remote, 'refs/heads/' + request.branch], { maxBuffer: 8 * 1024 * 1024 })
        const tip = (await execFileAsync('git', ['-C', dir, 'rev-parse', 'FETCH_HEAD'])).stdout.trim()
        const present = await execFileAsync('git', ['-C', dir, 'cat-file', '-e', request.mergeCommit]).then(() => true, error => error?.code === 1 ? false : Promise.reject(error))
        if (!present) return { tip, containsMerge: false, parents: [], affectedPaths: [], revertedPaths: [], modifiedPaths: [] }
        const containsMerge = await execFileAsync('git', ['-C', dir, 'merge-base', '--is-ancestor', request.mergeCommit, 'FETCH_HEAD']).then(() => true, error => error?.code === 1 ? false : Promise.reject(error))
        const parentsText = (await execFileAsync('git', ['-C', dir, 'rev-parse', request.mergeCommit + '^1', request.mergeCommit + '^2'], { maxBuffer: 64 * 1024 })).stdout.trim()
        const parents = parentsText.split('\n').map(item => item.trim()).filter(Boolean)
        const nameStatus = (await execFileAsync('git', ['-C', dir, 'diff', '-r', '-M', '--name-status', '-z', request.mergeCommit + '^1', request.mergeCommit], { maxBuffer: 64 * 1024 })).stdout
        const tokens = nameStatus.split('\0').filter(token => token !== '')
        const affectedPaths = []
        for (let i = 0; i < tokens.length; i += 1) {
          const status = tokens[i]
          if (status.startsWith('R') || status.startsWith('C')) { affectedPaths.push({ path: tokens[i + 2], prevPath: tokens[i + 1], status: status.startsWith('R') ? 'renamed' : 'copied' }); i += 2 }
          else affectedPaths.push({ path: tokens[i + 1], prevPath: null, status: status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'modified' }), i += 1
        }
        const revertedPaths = []
        const modifiedPaths = []
        for (const entry of affectedPaths) {
          const drifted = await execFileAsync('git', ['-C', dir, 'diff', '--quiet', request.mergeCommit, 'FETCH_HEAD', '--', entry.path]).then(() => false, error => error?.code === 1 ? true : Promise.reject(error))
          if (!drifted) continue
          const backToBase = await execFileAsync('git', ['-C', dir, 'diff', '--quiet', request.mergeCommit + '^1', 'FETCH_HEAD', '--', entry.path]).then(() => true, error => error?.code === 1 ? false : Promise.reject(error))
          if (backToBase) { revertedPaths.push(entry) } else { modifiedPaths.push(entry) }
        }
        return { tip, containsMerge, parents, affectedPaths, revertedPaths, modifiedPaths }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
  }
  for (const name of omit) delete adapter[name]
  return adapter
}

async function makeScene(t, { adapterOptions = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-final-merge-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const remote = path.join(root, 'remote.git')
  await execFileAsync('git', ['init', '--bare', '-b', 'main', remote], { maxBuffer: 8 * 1024 * 1024 })
  const repo = path.join(root, 'checkout')
  fs.mkdirSync(repo)
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'hive@example.test'])
  await git(repo, ['config', 'user.name', 'Hive Test'])
  await commitFile(repo, 'README.md', '# final-merge fixture\n', 'initial')
  await git(repo, ['remote', 'add', 'origin', remote])
  await git(repo, ['push', 'origin', 'main'])
  await git(repo, ['checkout', '-b', 'dev'])
  await commitFile(repo, 'dev.txt', 'dev base\n', 'dev base')
  await git(repo, ['push', 'origin', 'dev'])
  const worktree = path.join(root, 'worktree')
  await git(repo, ['worktree', 'add', '-b', BRANCH, worktree, 'dev'])
  const base = await git(worktree, ['rev-parse', 'HEAD'])
  await git(repo, ['remote', 'set-url', 'origin', ORIGIN_URL])
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' }
  const sceneExec = localFetchExec(remote, env)

  const space = makeSpace(repo)
  const intake = makeIntake()
  const intakeStore = openIntakeStore(path.join(root, 'state', 'intakes.json'))
  intakeStore.takeOver({
    space,
    ref: { repoKey: intake.repoKey, host: intake.host, owner: intake.owner, repo: intake.repo, number: intake.number },
    issue: { url: intake.url, title: intake.title, state: 'OPEN', labels: intake.labels, bodyExcerpt: intake.bodyExcerpt, bodyTruncated: false, updatedAt: null },
    sessionId: 'session-main-1',
    startRequested: true,
  })

  const executionStore = openExecutionStore(path.join(root, 'state', 'executions.json'))
  const acquired = executionStore.acquireSeat({ space, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: space.id, issueKey: intake.repoKey + '#' + intake.number } })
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
  const sessionController = {
    async list() {
      return { items: [
        { sessionId: 'session-executor', parentSessionId: undefined },
        { sessionId: 'session-reviewer', parentSessionId: undefined },
      ] }
    },
  }
  const requirements = {
    source: intake.url,
    title: intake.title,
    body: '用户明确批准后向指定正式分支交付精确候选，核对实际结果后关单；批准后候选移动拒绝夹带，目标新增冲突暂停并需重新批准。',
  }
  const releaseStore = openReleaseStore(path.join(root, 'state', 'releases.json'))
  const finalMergeStore = openFinalMergeStore(path.join(root, 'state', 'final-merges.json'))
  const registry = []
  const issues = new Map([[intake.number, { number: intake.number, state: 'open', title: intake.title, url: intake.url }]])
  const issueEvents = []

  let seq = 200
  const scene = {
    root, remote, repo, worktree, base, space, intake, intakeStore, executionId, executionStore, reviewStore, releaseStore, finalMergeStore, sessionController, requirements, registry, issues, env, sceneExec,
    async head() { return git(worktree, ['rev-parse', 'HEAD']) },
    async remoteTargetHead() { return git(remote, ['rev-parse', TARGET]) },
    async nativeRun(extra = {}) {
      seq += 1
      const head = await this.head()
      return { sessionId: 'session-executor', seq, command: 'node --test', exitCode: 0, cwd: fs.realpathSync(worktree), head, headBefore: head, statusBefore: '', ...extra }
    },
    async passReviewAt(extra = {}) {
      const started = await startIndependentReview({
        space, intake, executionStore, reviewStore, sessionController, executionId,
        reviewer: { sessionId: 'session-reviewer' }, requirements,
      })
      const tests = extra.tests ?? [{ command: 'node --test' }]
      const runs = 'nativeTestRuns' in extra ? extra.nativeTestRuns : [await this.nativeRun({ command: tests[0].command })]
      const result = await submitReviewRound({
        reviewStore, reviewId: started.record.id, reviewerSessionId: 'session-reviewer',
        axes: completedAxes(), findings: extra.findings ?? [], tests, nativeTestRuns: runs, skills: extra.skills ?? ['simplify-design'],
      })
      assert.equal(result.round.verdict, 'pass', 'fixture 审查轮次应通过')
      assert.equal(result.record.status, 'passed')
      return result.record
    },
    adapterFor(options = {}) { return makeAdapter({ remote, registry, issues, issueEvents, ...adapterOptions, ...options }) },
    async deliverFinalPr(adapter) {
      const delivery = makePrAdapter({ remote, registry })
      const result = await requestFinalPr({
        space, intake, intakeStore, executionStore, reviewStore, releaseStore,
        deliveryAdapter: delivery, targetBranch: TARGET, evidenceGate: null, exec: sceneExec,
      })
      assert.equal(result.record.status, 'created', 'fixture 最终 PR 应先确认创建')
      return result.record
    },
    approveText(candidate) { return '批准合入 repo=github.com/acme-org/service target=main candidate=' + candidate },
    async approve(adapter, extra = {}) {
      const candidate = extra.candidate ?? await this.head()
      const userTurn = extra.userTurn === null ? undefined : (extra.userTurn ?? {
        sessionId: extra.sessionId ?? 'session-main-1',
        seq: extra.seq ?? 900,
        at: '2026-12-22T04:00:00.000Z',
        text: extra.text ?? this.approveText(candidate),
      })
      return approveFinalMerge({
        space, intake, intakeStore, executionStore, reviewStore, releaseStore, finalMergeStore,
        mergeAdapter: adapter,
        userTurn,
        evidenceGate: extra.evidenceGate ?? null,
        exec: sceneExec,
        ...extra.overrides,
      })
    },
    async merge(adapter, extra = {}) {
      return mergeApprovedFinal({
        space, intake, intakeStore, executionStore, reviewStore, releaseStore, finalMergeStore,
        mergeAdapter: adapter,
        issueAdapter: extra.issueAdapter ?? adapter,
        targetBranch: extra.targetBranch ?? TARGET,
        evidenceGate: extra.evidenceGate ?? null,
        exec: sceneExec,
        ...extra.overrides,
      })
    },
    async advanceTarget(file, content, message) {
      const other = path.join(this.root, 'other-' + Math.random().toString(36).slice(2, 8))
      await execFileAsync('git', ['clone', this.remote, other], { maxBuffer: 8 * 1024 * 1024 })
      await git(other, ['config', 'user.email', 'hive@example.test'])
      await git(other, ['config', 'user.name', 'Hive Test'])
      await commitFile(other, file, content, message)
      await git(other, ['push', 'origin', 'main'])
      const head = await git(other, ['rev-parse', 'HEAD'])
      fs.rmSync(other, { recursive: true, force: true })
      return head
    },
  }
  return scene
}
/** Adapter for the #38 final-PR delivery path (separate from the merge contract). */
function makePrAdapter({ remote, registry }) {
  const calls = { create: [], read: [], find: [], pushHead: [] }
  return {
    calls,
    async create(request) {
      calls.create.push(request)
      await git(request.worktreePath, ['push', remote, request.candidateCommit + ':refs/heads/' + request.head])
      const number = 100 + registry.length + 1
      const entry = { number, url: 'https://github.com/acme-org/service/pull/' + number, headRefName: request.head, headSha: request.candidateCommit, baseRefName: request.base, state: 'open', merged: false }
      registry.push(entry)
      return { number, url: entry.url }
    },
    async read(request) {
      calls.read.push(request)
      const found = registry.find(item => item.number === request.number) ?? null
      return found ? prSnapshot(found) : null
    },
    async find(request) {
      calls.find.push(request)
      return registry.filter(item => item.headRefName === request.head && item.baseRefName === request.base).map(prSnapshot)
    },
    async pushHead(request) {
      calls.pushHead.push(request)
      await git(request.worktreePath, ['push', remote, request.candidateCommit + ':refs/heads/' + request.head])
      for (const item of registry) {
        if (item.headRefName === request.head) { item.headSha = request.candidateCommit; item.merged = false; item.mergeCommitSha = null }
      }
    },
  }
}
test('direct approval and merge always enforce the original deliverable', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor()
  for (const body of ['仅需 PR。', '仅需调研报告。', '禁止直接合入。', '']) {
    const overrides = { intake: { ...scene.intake, baseline: { body, bodyTruncated: false } } }
    const code = body ? 'MERGE_NOT_REQUIRED_BY_REQUIREMENT' : 'ORIGINAL_REQUIREMENT_UNREADABLE'
    await assert.rejects(scene.approve(adapter, { overrides }), { code })
    await assert.rejects(scene.merge(adapter, { overrides }), { code })
  }
  assert.equal(adapter.calls.merge.length, 0)
  assert.equal(adapter.calls.closeIssue.length, 0)
})

test('FM-1 明确批准绑定精确候选与正式目标（原生用户回合 + 已核实账号）；重复批准幂等复用', async t => {
  const scene = await makeScene(t)
  const candidate = await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  const release = await scene.deliverFinalPr()
  const adapter = scene.adapterFor()
  const first = await scene.approve(adapter)
  assert.equal(first.record.status, 'approved')
  assert.equal(first.record.approval.candidateCommit, candidate)
  assert.equal(first.record.approval.targetBranch, TARGET)
  assert.equal(first.record.releaseId, release.id)
  assert.equal(first.record.approval.approvedBy, 'alice')
  assert.equal(first.record.approval.source.sessionId, 'session-main-1')
  assert.equal(first.record.approval.source.seq, 900)
  assert.equal(first.record.mergeAuthorized, false)
  assert.equal(first.record.target.head, await scene.remoteTargetHead())
  const again = await scene.approve(adapter)
  assert.equal(again.reused, true)
  assert.equal(again.record.id, first.record.id)
  assert.equal(scene.finalMergeStore.list().filter(item => item.status === 'approved').length, 1)
  assert.equal(finalMergeGate(first.record).allowed, false)
})

test('FM-2 检查全部通过但没有用户明确批准：拒绝合入（APPROVAL_REQUIRED）', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor()
  await assert.rejects(scene.merge(adapter), error => error.code === 'APPROVAL_REQUIRED')
  assert.equal(adapter.calls.merge.length, 0)
  assert.equal(adapter.calls.closeIssue.length, 0)
})

test('FM-3 目标分支指令不明确：拒绝（TARGET_BRANCH_AMBIGUOUS）', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  await assert.rejects(scene.merge(scene.adapterFor(), { targetBranch: 'dev' }), error => error.code === 'TARGET_BRANCH_AMBIGUOUS')
  const approved = await scene.approve(scene.adapterFor())
  assert.equal(approved.record.status, 'approved')
  await assert.rejects(scene.merge(scene.adapterFor(), { targetBranch: 'dev' }), error => error.code === 'TARGET_BRANCH_AMBIGUOUS')
})

test('FM-4 批准后按精确候选合入正式分支（合并提交父节点证明），读回核实后关闭唯一工单', async t => {
  const scene = await makeScene(t)
  const candidate = await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const targetBefore = await scene.remoteTargetHead()
  const adapter = scene.adapterFor()
  await scene.approve(adapter)
  const result = await scene.merge(adapter)
  assert.equal(result.merged, true)
  assert.equal(result.closed, true)
  assert.equal(result.held, false)
  assert.equal(result.record.status, 'closed')
  assert.equal(result.record.merge.headBefore, targetBefore)
  assert.equal(result.record.mergeAuthorized, false)
  const mergeCommit = result.record.merge.headAfter
  assert.notEqual(mergeCommit, candidate, '应产生双父合并提交而非直接落在候选上')
  assert.equal(await scene.remoteTargetHead(), mergeCommit)
  await git(scene.repo, ['fetch', scene.remote, 'refs/heads/main:refs/remotes/origin/main'])
  const parents = (await execFileAsync('git', ['-C', scene.repo, 'rev-parse', mergeCommit + '^1', mergeCommit + '^2'])).stdout.trim().split('\n')
  assert.equal(parents[0], targetBefore)
  assert.equal(parents[1], candidate)
  assert.equal(scene.issues.get(38).state, 'closed')
  assert.equal(adapter.calls.merge.length, 1)
  assert.equal(adapter.calls.closeIssue.length, 1)
  assert.ok(adapter.calls.authenticate.length >= 2)
  assert.equal(adapter.calls.readProtection.length, 1)
  assert.equal(adapter.calls.readCheckConclusions.length, 0)
  assert.equal(finalMergeGate(result.record).allowed, false)
  assert.equal(scene.finalMergeStore.getActiveByIssue(scene.intake.repoKey, 38), undefined)
})

for (const change of ['commit', 'review']) {
  test('FM-232 写前归档期间现场变化阻止旧候选合入 ' + change, async t => {
    const scene = await makeScene(t)
    await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate A')
    await scene.passReviewAt()
    await scene.deliverFinalPr()
    const adapter = scene.adapterFor()
    await scene.approve(adapter)
    let usable = true
    const beforeMerge = async () => {
      if (change === 'commit') await commitFile(scene.worktree, 'feature.js', 'export const ok = 2\n', 'user update')
      else usable = false
      return { allow: true }
    }
    await assert.rejects(scene.merge(adapter, { overrides: { beforeMerge }, evidenceGate: () => ({ usable }) }),
      { code: change === 'commit' ? 'CANDIDATE_MOVED_BEFORE_WRITE' : 'EVIDENCE_NOT_USABLE' })
    assert.equal(adapter.calls.merge.length, 0)
    assert.equal(adapter.calls.closeIssue.length, 0)
  })
}

test('FM-5 批准 A 后源头前进为 B：拒绝合入，不夹带新候选', async t => {
  const scene = await makeScene(t)
  const candidateA = await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate A')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor()
  await scene.approve(adapter)
  const candidateB = await commitFile(scene.worktree, 'feature.js', 'export const ok = 2\n', 'feat: sneaky B')
  await assert.rejects(scene.merge(adapter), error => error.code === 'CANDIDATE_MOVED_SINCE_APPROVAL')
  assert.equal(adapter.calls.merge.length, 0)
  const active = scene.finalMergeStore.getActiveByIssue(scene.intake.repoKey, 38)
  assert.equal(active.approval.candidateCommit, candidateA)
  void candidateB
})

test('FM-6 受审候选不变但正式目标新增冲突：暂停合入（TARGET_CONFLICT），远端未被改写', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor()
  await scene.approve(adapter)
  const advanced = await scene.advanceTarget('feature.js', 'export const ok = "other"\n', 'feat: conflicting advance')
  const result = await scene.merge(adapter)
  assert.equal(result.held, true)
  assert.equal(result.reason, 'TARGET_CONFLICT')
  assert.equal(result.record.status, 'approved')
  assert.equal(result.record.target.head, advanced)
  assert.equal(await scene.remoteTargetHead(), advanced)
  assert.equal(adapter.calls.merge.length, 0)
  assert.equal(adapter.calls.closeIssue.length, 0)
})

test('FM-7 冲突解决产生候选 B：旧批准拒 B；更新证据并重新批准后 B 完成交付', async t => {
  const scene = await makeScene(t)
  const candidateA = await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate A')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor()
  await scene.approve(adapter, { seq: 901 })
  await scene.advanceTarget('feature.js', 'export const ok = "other"\n', 'feat: conflicting advance')
  const held = await scene.merge(adapter)
  assert.equal(held.reason, 'TARGET_CONFLICT')
  await execFileAsync('git', ['-C', scene.worktree, 'fetch', scene.remote, 'refs/heads/main:refs/remotes/origin/main'])
  try { await execFileAsync('git', ['-C', scene.worktree, 'merge', 'origin/main']) } catch { /* 冲突退出码 1 属预期 */ }
  fs.writeFileSync(path.join(scene.worktree, 'feature.js'), 'export const ok = "resolved"\n')
  await git(scene.worktree, ['add', '.'])
  await git(scene.worktree, ['commit', '-m', 'fix: resolve target conflict'])
  const candidateB = await scene.head()
  assert.notEqual(candidateB, candidateA)
  await assert.rejects(scene.merge(adapter), error => error.code === 'CANDIDATE_MOVED_SINCE_APPROVAL')
  await scene.passReviewAt()
  const delivery = makePrAdapter({ remote: scene.remote, registry: scene.registry })
  const updated = await requestFinalPr({
    space: scene.space, intake: scene.intake, intakeStore: scene.intakeStore, executionStore: scene.executionStore,
    reviewStore: scene.reviewStore, releaseStore: scene.releaseStore,
    deliveryAdapter: delivery, targetBranch: TARGET, evidenceGate: null, exec: scene.sceneExec,
  })
  assert.equal(updated.updated, true)
  const release = scene.releaseStore.getActiveByIssue(scene.intake.repoKey, 38)
  assert.equal(updated.record.pullRequest.number, release.pullRequest.number)
  const approvedB = await scene.approve(adapter, { seq: 902 })
  assert.equal(approvedB.record.approval.candidateCommit, candidateB)
  assert.equal(approvedB.superseded, true)
  const result = await scene.merge(adapter)
  assert.equal(result.merged, true)
  assert.equal(result.closed, true)
  assert.equal(scene.issues.get(38).state, 'closed')
  const all = scene.finalMergeStore.list()
  assert.equal(all.filter(item => item.status === 'closed').length, 1)
  assert.equal(all.filter(item => item.status === 'superseded').length, 1)
  assert.equal(all.find(item => item.status === 'superseded').approval.candidateCommit, candidateA)
})

test('FM-8 单仓普通分支无需必需检查即可合入', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor()
  const readPr = adapter.readPr.bind(adapter)
  adapter.readPr = async request => {
    const pr = await readPr(request)
    return { ...pr, base: { owner: 'Acme-Org', repo: 'Service' }, head: { owner: 'Acme-Org', repo: 'Service' } }
  }
  await scene.approve(adapter)
  const result = await scene.merge(adapter)
  assert.equal(result.merged, true)
  assert.equal(result.closed, true)
  assert.equal(adapter.calls.merge.length, 1)
  const repeated = await scene.merge(adapter)
  assert.equal(repeated.closed, true)
  assert.equal(adapter.calls.merge.length, 1)
  assert.equal(adapter.calls.closeIssue.length, 1)
})

test('FM-9 合入递交未知失败：封条保留，之后只读恢复，绝不重复写', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const failing = scene.adapterFor({ failMerge: Object.assign(new Error('fixture: timeout'), { code: 'MERGE_UNKNOWN' }) })
  await scene.approve(failing)
  const result = await scene.merge(failing)
  assert.equal(result.held, true)
  assert.equal(result.reason, 'MERGE_UNKNOWN')
  assert.equal(result.record.status, 'approved')
  assert.equal(result.record.receipts.at(-1).state, 'pending')
  assert.notEqual(result.record.pendingWrite, null, '未知窗口封条必须保留')
  assert.equal(result.record.mergeAuthorized, false)
  const retry = await scene.merge(failing)
  assert.equal(retry.held, true)
  assert.equal(retry.reason, 'MERGE_UNCONFIRMED')
  assert.equal(failing.calls.merge.length, 1, '封条存在时绝不再次合入写')
})

test('FM-10 核对与合入之间目标被外部推进：父节点证明未过，保持待核实，不重写远端', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor({ mergeAdvancesTarget: true })
  await scene.approve(adapter)
  const result = await scene.merge(adapter)
  assert.equal(result.held, true)
  assert.equal(result.reason, 'MERGE_PARENTS_MISMATCH')
  assert.equal(result.record.status, 'approved')
  assert.equal(result.record.receipts.at(-1).state, 'unmatched')
  assert.notEqual(result.record.pendingWrite, null)
  assert.equal(adapter.calls.merge.length, 1)
  assert.equal(adapter.calls.closeIssue.length, 0)
  assert.equal(scene.issues.get(38).state, 'open')
  // 恢复路径同样只读：父节点仍对不上登记基准，继续待核实，零重复写。
  const retry = await scene.merge(adapter)
  assert.equal(retry.held, true)
  assert.equal(retry.reason, 'MERGE_PARENTS_MISMATCH')
  assert.equal(adapter.calls.merge.length, 1)
})

test('FM-11 关单读回滞后：写入已落地、第一次读回不可见，只读恢复确认，零重复关单', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor({ lagCloseRead: true })
  await scene.approve(adapter)
  const first = await scene.merge(adapter)
  assert.equal(first.merged, true)
  assert.equal(first.closed, false)
  assert.equal(first.held, true)
  assert.equal(first.reason, 'CLOSE_UNCONFIRMED')
  assert.equal(first.record.status, 'merged')
  assert.notEqual(first.record.pendingWrite, null, '关单未知窗口封条保留')
  assert.equal(scene.issues.get(38).state, 'closed', '关单写入其实已落地')
  const second = await scene.merge(adapter)
  assert.equal(second.record.status, 'closed')
  assert.equal(second.closed, true)
  assert.equal(adapter.calls.closeIssue.length, 1, '零重复关单')
  const replay = await scene.merge(adapter)
  assert.equal(replay.reused, true)
  assert.deepEqual(replay.record, second.record)
  assert.equal(adapter.calls.merge.length, 1)
  assert.equal(adapter.calls.closeIssue.length, 1)
})

test('FM-12 批准来源与格式：缺回合/错会话/否定/只说批准/文本 SHA 与实际不符，全部零登记', async t => {
  const scene = await makeScene(t)
  const candidateA = await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate A')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor()
  await assert.rejects(scene.approve(adapter, { userTurn: null }), error => error.code === 'APPROVAL_SOURCE_REQUIRED')
  await assert.rejects(scene.approve(adapter, { sessionId: 'session-other' }), error => error.code === 'APPROVAL_SOURCE_SESSION_MISMATCH')
  await assert.rejects(scene.approve(adapter, { text: '先别批准合入 repo=github.com/acme-org/service target=main candidate=' + candidateA }), error => error.code === 'APPROVAL_NEGATED')
  await assert.rejects(scene.approve(adapter, { text: '批准' }), error => error.code === 'APPROVAL_FORMAT_INVALID')
  await assert.rejects(scene.approve(adapter, { text: '批准合入 repo=github.com/acme-org/service target=main candidate=' + '0'.repeat(40) }), error => error.code === 'APPROVAL_CANDIDATE_MISMATCH')
  await assert.rejects(scene.approve(adapter, { text: '批准合入 repo=github.com/other/repo target=main candidate=' + candidateA }), error => error.code === 'APPROVAL_REPO_MISMATCH')
  await assert.rejects(scene.approve(adapter, { text: '批准合入 repo=github.com/acme-org/service target=dev candidate=' + candidateA }), error => error.code === 'APPROVAL_TARGET_MISMATCH')
  const candidateB = await commitFile(scene.worktree, 'feature.js', 'export const ok = 2\n', 'feat: moved B')
  await assert.rejects(scene.approve(adapter, { candidate: candidateA }), error => error.code === 'APPROVAL_CANDIDATE_MISMATCH')
  assert.equal(scene.finalMergeStore.list().length, 0, '全部反例零登记')
  assert.equal(adapter.calls.merge.length, 0)
  void candidateB
})

test('FM-13 账号绑定：未核实账号或当前账号与批准登记不一致时拒绝', async t => {
  const scene = await makeScene(t)
  const candidate = await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const baseSpace = makeSpace(scene.repo)
  const unverifiedSpace = makeSpace(scene.repo, { repo: { ...baseSpace.repo, account: { status: 'unverified', login: null, host: 'github.com' } } })
  const turn = { sessionId: 'session-main-1', seq: 1, at: '2026-12-22T04:00:00.000Z', text: scene.approveText(candidate) }
  await assert.rejects(approveFinalMerge({
    space: unverifiedSpace, intake: scene.intake, intakeStore: scene.intakeStore, executionStore: scene.executionStore,
    reviewStore: scene.reviewStore, releaseStore: scene.releaseStore, finalMergeStore: scene.finalMergeStore,
    mergeAdapter: scene.adapterFor(), userTurn: turn, exec: scene.sceneExec,
  }), error => error.code === 'ACCOUNT_UNVERIFIED')
  const badLogin = scene.adapterFor({ login: 'mallory' })
  await assert.rejects(scene.approve(badLogin, { userTurn: turn }), error => error.code === 'ACCOUNT_MISMATCH')
  const adapter = scene.adapterFor()
  const approved = await scene.approve(adapter)
  assert.equal(approved.record.approval.approvedBy, 'alice')
  const drifted = scene.adapterFor({ login: 'alice-wrong' })
  await assert.rejects(scene.merge(drifted), error => error.code === 'ACCOUNT_MISMATCH')
  assert.equal(drifted.calls.merge.length, 0)
})

test('FM-14 缺合入适配器必需方法：整个交付拒绝', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const incomplete = scene.adapterFor({ omit: ['merge'] })
  await assert.rejects(scene.approve(incomplete), error => error.code === 'MERGE_ADAPTER_REQUIRED')
  assert.equal(scene.finalMergeStore.list().length, 0)
})

test('FM-15 人工同账号提前关单：不算 Hive 回执，零关单写、保持待核实', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor({ failIssueReadOnce: true })
  await scene.approve(adapter)
  const first = await scene.merge(adapter)
  assert.equal(first.record.status, 'merged')
  assert.equal(first.reason, 'ISSUE_UNREADABLE')
  assert.equal(first.record.pendingWrite, null, '关单前读失败不进入写窗口')
  // 窗口期间人工（同账号）关闭了工单。
  scene.issues.get(38).state = 'closed'
  const result = await scene.merge(adapter)
  assert.equal(result.held, true)
  assert.equal(result.reason, 'ISSUE_CLOSED_SOURCE_UNVERIFIED')
  assert.equal(adapter.calls.closeIssue.length, 0, '人工关单不算 Hive 回执，零关单写')
  assert.equal(scene.finalMergeStore.getActiveByIssue(scene.intake.repoKey, 38).status, 'merged')
})

test('FM-16 合入已落地但第一次父节点读回不可见：只读恢复确认，合入写零重复', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor({ lagParents: true })
  await scene.approve(adapter)
  const first = await scene.merge(adapter)
  assert.equal(first.held, true)
  assert.equal(first.reason, 'INTEGRATION_STATE_UNREADABLE')
  assert.equal(first.record.status, 'approved')
  assert.equal(adapter.calls.merge.length, 1, '合入写恰好一次')
  assert.notEqual(first.record.pendingWrite, null)
  const second = await scene.merge(adapter)
  assert.equal(second.record.status, 'merged', '只读恢复确认合入')
  assert.equal(adapter.calls.merge.length, 1, '恢复零重复合入写')
  const third = await scene.merge(adapter)
  assert.equal(third.record.status, 'closed')
})

test('FM-17 目标在合入后外部前进：合并提交须含于正式目标且父节点正确才确认', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor({ lagParents: true })
  await scene.approve(adapter)
  const first = await scene.merge(adapter)
  assert.equal(first.reason, 'INTEGRATION_STATE_UNREADABLE')
  const mergeCommit = await scene.remoteTargetHead()
  await scene.advanceTarget('after.txt', 'after\n', 'docs: after merge advance')
  const second = await scene.merge(adapter)
  assert.equal(second.record.status, 'merged', '目标前进后仍须证明合并提交包含于正式目标')
  assert.equal(second.record.merge.headAfter, mergeCommit)
  assert.notEqual(await scene.remoteTargetHead(), mergeCommit)
})

test('FM-18 登记持久化非法形态全部拒绝加载', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-fmstore-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'final-merges.json')
  const base = {
    version: 1,
    merges: [{
      id: 'final-merge-1',
      spaceId: 'space-1',
      issueKey: 'github.com/acme-org/service#38',
      repoKey: 'github.com/acme-org/service',
      number: 38,
      releaseId: 'release-1',
      approval: {
        candidateCommit: 'a'.repeat(40), targetBranch: 'main', approvedBy: 'alice', approvedAt: '2026-12-21T00:00:00.000Z', instruction: '批准合入',
        source: { kind: 'native-user-turn', sessionId: 'session-main-1', seq: 1, at: '2026-12-21T00:00:00.000Z' },
      },
      target: { branch: 'main', head: 'b'.repeat(40), verifiedAt: '2026-12-21T00:00:00.000Z' },
      status: 'approved',
      merge: null,
      close: null,
      closeAttempt: null,
      receipts: [],
      holdReason: null,
      pendingWrite: null,
      mergeAuthorized: false,
      createdAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z',
      supersededBy: null,
    }],
  }
  for (const mutate of [
    doc => { doc.merges[0].mergeAuthorized = true },
    doc => { doc.merges[0].status = 'closed' },
    doc => { doc.merges[0].approval.candidateCommit = 'not-a-sha' },
    doc => { doc.merges[0].approval.source = null },
    doc => { doc.merges[0].receipts = [{ state: 'confirmed', phase: 'merge', prNumber: 1, prUrl: 'u', head: 'c'.repeat(40), base: 'b'.repeat(40), receivedAt: '2026-12-21T00:00:00.000Z', detail: null }] },
    doc => { doc.merges[0].pendingWrite = { phase: 'merge', candidateCommit: 'd'.repeat(40), base: 'b'.repeat(40), prNumber: 1, at: '2026-12-21T00:00:00.000Z', watermark: null } },
    doc => { doc.merges[0].close = { at: '2026-12-21T00:00:00.000Z' } },
    doc => { doc.merges[0].closeAttempt = { number: 39, state: 'closed', closedAt: '2026-12-21T00:00:00.000Z', closedBy: 'alice', responseAt: '2026-12-21T00:00:00.000Z' } },
  ]) {
    const doc = structuredClone(base)
    mutate(doc)
    fs.writeFileSync(file, JSON.stringify(doc))
    assert.throws(() => openFinalMergeStore(file), /invalid final-merge store/, '非法形态应拒绝加载')
  }
})

test('FM-19 解析器单测：格式、否定与字段', async t => {
  const repoKey = 'github.com/acme-org/service'
  const sha = 'a'.repeat(40)
  assert.deepEqual(parseApprovalInstruction('批准合入 repo=' + repoKey + ' target=main candidate=' + sha, { repoKey, targetBranch: 'main' }), { candidateCommit: sha })
  assert.throws(() => parseApprovalInstruction('批准 repo=' + repoKey + ' target=main candidate=' + sha, { repoKey, targetBranch: 'main' }), error => error.code === 'APPROVAL_FORMAT_INVALID')
  assert.throws(() => parseApprovalInstruction('暂不批准合入 repo=' + repoKey + ' target=main candidate=' + sha, { repoKey, targetBranch: 'main' }), error => error.code === 'APPROVAL_NEGATED')
  assert.throws(() => parseApprovalInstruction('批准合入 repo=github.com/a/b target=main candidate=' + sha, { repoKey, targetBranch: 'main' }), error => error.code === 'APPROVAL_REPO_MISMATCH')
  assert.throws(() => parseApprovalInstruction('批准合入 repo=' + repoKey + ' target=dev candidate=' + sha, { repoKey, targetBranch: 'main' }), error => error.code === 'APPROVAL_TARGET_MISMATCH')
  assert.throws(() => parseApprovalInstruction('批准合入 repo=' + repoKey + ' target=main candidate=abc123', { repoKey, targetBranch: 'main' }), error => error.code === 'APPROVAL_FORMAT_INVALID')
})

test('FM-20 关单响应完全丢失且同账号人工已关闭：只报远端已关闭来源待核实，零重发不假装系统已关', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor({ closeAppliesThenThrows: true, closeAt: '2026-12-22T05:00:00.000Z' })
  await scene.approve(adapter)
  const first = await scene.merge(adapter)
  assert.equal(first.merged, true)
  assert.equal(first.closed, false)
  assert.equal(first.reason, 'CLOSE_UNKNOWN')
  assert.equal(first.record.status, 'merged')
  assert.equal(first.record.closeAttempt, null, '响应丢失时没有本次操作的归因回执')
  assert.notEqual(first.record.pendingWrite, null, '关单封条保留')
  assert.equal(scene.issues.get(38).state, 'closed', '同账号人工/外部已把工单关闭')
  const second = await scene.merge(adapter)
  assert.equal(second.closed, false)
  assert.equal(second.reason, 'ISSUE_CLOSED_SOURCE_UNVERIFIED')
  assert.equal(second.record.status, 'merged')
  assert.match(second.record.holdReason.detail, /远端已关闭，来源待核实/)
  const third = await scene.merge(adapter)
  assert.equal(third.reason, 'ISSUE_CLOSED_SOURCE_UNVERIFIED')
  assert.equal(adapter.calls.closeIssue.length, 1, '零重发关单')
})

test('FM-21 关单成功响应保留但首次读回滞后：回执持久保存并只读恢复确认；事件不匹配则来源待核实', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor({ lagCloseRead: true, closeAt: '2026-12-22T05:10:00.000Z' })
  await scene.approve(adapter)
  const first = await scene.merge(adapter)
  assert.equal(first.merged, true)
  assert.equal(first.closed, false)
  assert.equal(first.reason, 'CLOSE_UNCONFIRMED')
  assert.deepEqual({ number: first.record.closeAttempt.number, closedAt: first.record.closeAttempt.closedAt }, { number: 38, closedAt: '2026-12-22T05:10:00.000Z' })
  const second = await scene.merge(adapter)
  assert.equal(second.closed, true)
  assert.equal(second.record.status, 'closed')
  assert.equal(adapter.calls.closeIssue.length, 1, '零重复关单')
  assert.ok(second.record.receipts.at(-1).detail.includes('稳定关闭事件 id=evt-0'))
  assert.equal(second.record.mergeAuthorized, false)
})

test('FM-22 关单事件时间不匹配（同账号不同时间）或事件不可读：不算本次归因', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const mismatch = scene.adapterFor({ eventTimeMismatch: true, closeAt: '2026-12-22T05:20:00.000Z' })
  await scene.approve(mismatch)
  const first = await scene.merge(mismatch)
  assert.equal(first.closed, false)
  assert.equal(first.reason, 'ISSUE_CLOSED_SOURCE_UNVERIFIED')
  assert.equal(first.record.status, 'merged')
  assert.equal(mismatch.calls.closeIssue.length, 1)
  const again = await scene.merge(mismatch)
  assert.equal(again.reason, 'ISSUE_CLOSED_SOURCE_UNVERIFIED')
  assert.equal(mismatch.calls.closeIssue.length, 1, '归因不符时零重发')
  // 事件读取暂时不可用：水位预读失败即不写入（关单写零次）。
  const scene2 = await makeScene(t)
  await commitFile(scene2.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene2.passReviewAt()
  await scene2.deliverFinalPr()
  const evThrows = scene2.adapterFor({ eventsReadThrows: true })
  await scene2.approve(evThrows)
  const pendingEv = await scene2.merge(evThrows)
  assert.equal(pendingEv.closed, false)
  assert.equal(pendingEv.reason, 'ISSUE_EVENTS_UNREADABLE')
  assert.equal(pendingEv.record.pendingWrite, null, '水位不可读时不落写封条')
  assert.equal(evThrows.calls.closeIssue.length, 0, '水位不可读时零关单写')
  // 事件读取恢复（同一 fixtures）：首次关单写成功并完成归因确认，全程恰好一次写。
  const recovered = scene2.adapterFor()
  const done = await scene2.merge(recovered)
  assert.equal(done.closed, true)
  assert.equal(recovered.calls.closeIssue.length, 1)
})

test('FM-23 批准文本精确锚定：64 位 SHA 整串、不得截断为 40 位、尾随命令/转述/引用/问句皆非授权', async t => {
  const repoKey = 'github.com/acme-org/service'
  const sha40 = 'a'.repeat(40)
  const sha64 = 'b'.repeat(64)
  assert.deepEqual(parseApprovalFields('批准合入 repo=' + repoKey + ' target=main candidate=' + sha64), { repo: repoKey, target: 'main', candidateCommit: sha64 })
  const parsed = parseApprovalInstruction('  批准合入 repo=' + repoKey + ' target=main candidate=' + sha64 + '  ', { repoKey, targetBranch: 'main' })
  assert.equal(parsed.candidateCommit, sha64, '64 位 SHA 必须整串保留，不能只取前 40 位')
  assert.throws(() => parseApprovalFields('批准合入 repo=' + repoKey + ' target=main candidate=' + sha64 + 'x'), error => error.code === 'APPROVAL_FORMAT_INVALID')
  assert.throws(() => parseApprovalFields('批准合入 repo=' + repoKey + ' target=main candidate=' + sha40 + ' 并关闭 #38'), error => error.code === 'APPROVAL_FORMAT_INVALID')
  assert.throws(() => parseApprovalFields('批准合入 repo=' + repoKey + ' target=main candidate=' + sha40 + ' target=dev'), error => error.code === 'APPROVAL_FORMAT_INVALID')
  assert.throws(() => parseApprovalFields('用户说「批准合入 repo=' + repoKey + ' target=main candidate=' + sha40 + '」'), error => error.code === 'APPROVAL_FORMAT_INVALID')
  assert.throws(() => parseApprovalFields('转述：批准合入 repo=' + repoKey + ' target=main candidate=' + sha40), error => error.code === 'APPROVAL_FORMAT_INVALID')
  assert.throws(() => parseApprovalFields('批准合入 repo=' + repoKey + ' target=main candidate=' + sha40 + '？'), error => error.code === 'APPROVAL_FORMAT_INVALID')
})

function makeNativeAgent({ sessionId = 'session-main-1', cwd, events, header = {} } = {}) {
  return { session: { id: sessionId, header: { cwd, ...header }, readEvents: async () => events } }
}
function nativeEvents(text, { seq = 40, time = 1797869364687 } = {}) {
  return [
    { type: 'turn/start', seq: 39, time: time - 10, data: {} },
    { type: 'user/message', seq, time, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'user/message', seq: seq + 1, time: time + 1, data: { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Current working directory: ...' }] } },
    { type: 'user/message', seq: seq + 2, time: time + 2, data: { role: 'user', source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: 'catalog' }] } },
  ]
}

test('FM-24 原生事件读取：只认当前轮次真实用户消息；模型自拟/旧轮次/无事件皆不可批准', async t => {
  const canonical = '批准合入 repo=github.com/acme-org/service target=main candidate=' + 'a'.repeat(40)
  const ok = await readNativeApprovalTurn(makeNativeAgent({ cwd: '/tmp/x', events: nativeEvents(canonical) }))
  assert.deepEqual({ sessionId: ok.sessionId, seq: ok.seq, text: ok.text }, { sessionId: 'session-main-1', seq: 40, text: canonical })
  assert.equal(ok.at, new Date(1797869364687).toISOString())
  // 旧轮次：turn/end 先于任何用户消息被读到 → 拒绝
  const oldTurn = [
    { type: 'turn/start', seq: 1, time: 1000, data: {} },
    { type: 'user/message', seq: 2, time: 1001, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: canonical }] } },
    { type: 'assistant/message', seq: 3, time: 1002, data: { content: [{ type: 'text', text: 'done' }] } },
    { type: 'turn/end', seq: 4, time: 1003, data: {} },
    { type: 'turn/start', seq: 5, time: 1004, data: {} },
  ];
  await assert.rejects(readNativeApprovalTurn(makeNativeAgent({ cwd: '/tmp/x', events: oldTurn })), error => error.code === 'APPROVAL_SOURCE_REQUIRED')
  // 模型自拟文本（assistant）不进入当前用户回合读取；无用户消息即拒绝
  const modelOnly = [
    { type: 'turn/start', seq: 10, time: 2000, data: {} },
    { type: 'assistant/message', seq: 11, time: 2001, data: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: canonical }] } },
  ];
  await assert.rejects(readNativeApprovalTurn(makeNativeAgent({ cwd: '/tmp/x', events: modelOnly })), error => error.code === 'APPROVAL_SOURCE_REQUIRED')
  // 用户只说了别的：读回的是用户原话，不是被模型注入的批准文本
  const chatty = await readNativeApprovalTurn(makeNativeAgent({ cwd: '/tmp/x', events: nativeEvents('帮我看看现在交付到哪了') }))
  assert.equal(chatty.text, '帮我看看现在交付到哪了')
  assert.throws(() => parseApprovalFields(chatty.text), error => error.code === 'APPROVAL_FORMAT_INVALID')
  await assert.rejects(readNativeApprovalTurn({ session: { id: 's', readEvents: async () => null } }), error => error.code === 'APPROVAL_SOURCE_REQUIRED')
})

test('独立业务单从原工作区直提、精确批准和合入，不取得空间主管权限', async t => {
  const { classifyStandaloneTakeover } = await import('../plugin/dsh-ghost-hive/lib/standalone/model.js')
  const { resolveMainTarget } = await import('../plugin/dsh-ghost-hive/lib/main-target.js')
  const scene = await makeScene(t)
  const candidate = await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  const repo = scene.space.repo
  const space = { ...scene.space, multiRepoMode: true, repo: null, managerSessionId: 'coord-manager',
    coordinationRepo: { workspaceId: 'coord', workspacePath: scene.root }, businessRepos: [repo] }
  const intakeStore = openIntakeStore(path.join(scene.root, 'independent.json'))
  const issue = { ...scene.intake, state: 'OPEN', labels: [] }
  const standalone = classifyStandaloneTakeover({ space, repo, sessionId: 'session-main-1' })
  const { record: intake } = intakeStore.takeOver({ space, ref: scene.intake, issue, sessionId: 'session-main-1', claimMainSession: false, standalone, startRequested: true })
  const workspaceRegistry = { get: id => id === 'ws-1' ? { id, path: scene.repo, sessionIds: ['session-main-1', 'session-intruder'] } : null }
  const agentFor = sessionId => makeNativeAgent({ sessionId, cwd: scene.repo, events: nativeEvents(scene.approveText(candidate)) })
  const resolve = id => resolveMainTarget({ store: { getSpace: () => space }, intakeStore, workspaceRegistry, agent: agentFor(id), reference: intake.url, requirePlan: false })
  assert.throws(() => resolve('session-intruder'))
  assert.equal(resolve('session-main-1').repoBinding.workspaceId, 'ws-1')
  const request = value => requestFinalPr({ space, intake: value, intakeStore, executionStore: scene.executionStore, reviewStore: scene.reviewStore, releaseStore: scene.releaseStore,
    deliveryAdapter: makePrAdapter({ remote: scene.remote, registry: scene.registry }), targetBranch: TARGET, evidenceGate: null, exec: scene.sceneExec })
  await assert.rejects(request({ ...intake, parentKey: 'github.com/acme-org/coord#1' }))
  assert.equal((await request(intake)).record.status, 'created')
  const adapter = scene.adapterFor()
  const approve = id => approveFinalMergeFromNative({ agent: agentFor(id), listSpaces: () => [space], workspaceRegistry, intakeStore,
    executionStore: scene.executionStore, reviewStore: scene.reviewStore, releaseStore: scene.releaseStore,
    finalMergeStore: scene.finalMergeStore, mergeAdapter: adapter, evidenceGate: null, exec: scene.sceneExec })
  await assert.rejects(approve('session-intruder'), { code: 'MAIN_SESSION_MISMATCH' })
  const get = workspaceRegistry.get
  const authenticate = adapter.authenticate
  adapter.authenticate = async input => { workspaceRegistry.get = () => null; return authenticate(input) }
  await assert.rejects(approve('session-main-1'), { code: 'MAIN_SESSION_MISMATCH' })
  assert.equal(scene.finalMergeStore.getActiveByIssue(intake.repoKey, intake.number), undefined)
  workspaceRegistry.get = get
  adapter.authenticate = authenticate
  await approve('session-main-1')
  const result = await scene.merge(adapter, { overrides: { space, intake, intakeStore } })
  assert.equal(result.closed, true)
  assert.equal(intakeStore.listTakeovers()[0].mainSessionId, null)
  assert.equal(space.managerSessionId, 'coord-manager')
})

test('FM-25 原生入口：真实事件流 + 原生工作区成员 + 接管台账主会话才登记；非授权会话零登记', async t => {
  const scene = await makeScene(t)
  const candidate = await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const canonical = '批准合入 repo=github.com/acme-org/service target=main candidate=' + candidate
  const listSpaces = () => [scene.space]
  const registry = sessionIds => ({ get: id => id === 'ws-1' ? { path: scene.repo, sessionIds } : null })
  const native = (agent, overrides = {}) => approveFinalMergeFromNative({
    agent, listSpaces, workspaceRegistry: registry(['session-main-1']), intakeStore: scene.intakeStore,
    executionStore: scene.executionStore, reviewStore: scene.reviewStore, releaseStore: scene.releaseStore, finalMergeStore: scene.finalMergeStore,
    mergeAdapter: scene.adapterFor(), evidenceGate: null, exec: scene.sceneExec, ...overrides,
  })
  // 非工作区成员：拒绝
  await assert.rejects(native(makeNativeAgent({ cwd: scene.repo, events: nativeEvents(canonical) }), { workspaceRegistry: registry([]) }), error => error.code === 'WORKSPACE_MISMATCH')
  // 子代理/侧会话 header：拒绝
  await assert.rejects(native(makeNativeAgent({ cwd: scene.repo, events: nativeEvents(canonical), header: { origin: 'subagent' } })), error => error.code === 'MAIN_SESSION_REQUIRED')
  // 同一工作区但不是登记的空间主会话：拒绝
  await assert.rejects(native(makeNativeAgent({ sessionId: 'session-intruder', cwd: scene.repo, events: nativeEvents(canonical) }), { workspaceRegistry: registry(['session-main-1', 'session-intruder']) }), error => error.code === 'MAIN_SESSION_MISMATCH')
  // 模型自拟/旧轮次：零登记
  await assert.rejects(native(makeNativeAgent({ cwd: scene.repo, events: [{ type: 'turn/start', seq: 1, time: 1000, data: {} }, { type: 'assistant/message', seq: 2, time: 1001, data: { content: [{ type: 'text', text: canonical }] } }] })), error => error.code === 'APPROVAL_SOURCE_REQUIRED')
  await assert.rejects(native(makeNativeAgent({ cwd: scene.repo, events: nativeEvents('先别批准合入 repo=github.com/acme-org/service target=main candidate=' + candidate) })), error => error.code === 'APPROVAL_NEGATED')
  assert.equal(scene.finalMergeStore.list().length, 0, '全部非授权反例零登记')
  // 正向：真实事件形状 + 登记主会话 + 成员工作区 → 唯一登记，来源绑定事件 seq/time
  const result = await native(makeNativeAgent({ cwd: scene.repo, events: nativeEvents(canonical, { seq: 55, time: 1797869999000 }) }))
  assert.equal(result.record.status, 'approved')
  assert.equal(result.record.approval.candidateCommit, candidate)
  assert.deepEqual({ sessionId: result.record.approval.source.sessionId, seq: result.record.approval.source.seq, at: result.record.approval.source.at }, { sessionId: 'session-main-1', seq: 55, at: new Date(1797869999000).toISOString() })
  assert.equal(result.record.approval.approvedBy, 'alice')
})

test('FM-26 已合入后正式分支被改写：首次关单前复核拒绝（INTEGRATION_STATE_DRIFTED），零关单写', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const blocker = scene.adapterFor({ eventsReadThrows: true })
  await scene.approve(blocker)
  const merged = await scene.merge(blocker)
  assert.equal(merged.record.status, 'merged')
  assert.equal(blocker.calls.closeIssue.length, 0)
  const rewritten = scene.adapterFor({ onFirstStateRead: 'rewrite' })
  const drifted = await scene.merge(rewritten)
  assert.equal(drifted.held, true)
  assert.equal(drifted.reason, 'INTEGRATION_STATE_DRIFTED')
  assert.equal(drifted.record.status, 'merged')
  assert.equal(rewritten.calls.closeIssue.length, 0, '分支改写后首次关单不得写')
  const again = await scene.merge(rewritten)
  assert.equal(again.reason, 'INTEGRATION_STATE_DRIFTED')
  assert.equal(rewritten.calls.closeIssue.length, 0)
})

test('FM-27 已合入后候选改动被部分撤销：关单前复核拒绝（INTEGRATION_REVERTED），零关单写', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const blocker = scene.adapterFor({ eventsReadThrows: true })
  await scene.approve(blocker)
  const merged = await scene.merge(blocker)
  assert.equal(merged.record.status, 'merged')
  const reverted = scene.adapterFor({ onFirstStateRead: 'revert' })
  const drifted = await scene.merge(reverted)
  assert.equal(drifted.reason, 'INTEGRATION_STATE_DRIFTED')
  assert.equal(drifted.record.holdReason.code, 'INTEGRATION_STATE_DRIFTED')
  assert.match(drifted.record.holdReason.detail, /INTEGRATION_REVERTED/)
  assert.equal(reverted.calls.closeIssue.length, 0)
})

test('FM-29 同一 SHA 的另一份最终 PR 登记不能沿用旧批准', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  const delivered = await scene.deliverFinalPr()
  const adapter = scene.adapterFor()
  await scene.approve(adapter)
  const swapped = { ...delivered, id: 'different-final-release', pullRequest: { ...delivered.pullRequest, number: delivered.pullRequest.number + 1 } }
  const releaseStore = { ...scene.releaseStore, getActiveByIssue: () => swapped }
  await assert.rejects(scene.merge(adapter, { overrides: { releaseStore } }), error => error.code === 'RELEASE_CANDIDATE_MISMATCH')
  assert.equal(adapter.calls.readPr.length, 0)
  assert.equal(adapter.calls.merge.length, 0)
  assert.equal(adapter.calls.closeIssue.length, 0)
})

test('FM-28 PR mergeable 未知（null）必须明确 true 才写：未知零写', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const unknown = scene.adapterFor({ mergeableNull: true })
  await scene.approve(unknown)
  const held = await scene.merge(unknown)
  assert.equal(held.held, true)
  assert.equal(held.reason, 'PR_STATE_UNKNOWN')
  assert.equal(unknown.calls.merge.length, 0, 'mergeable 未知零写')
  const clear = scene.adapterFor()
  const result = await scene.merge(clear)
  assert.equal(result.merged, true)
  assert.equal(result.closed, true)
})

test('FM-30 必需检查失败或规则不可读时零写，通过后才合入', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const protection = { required_status_checks: { strict: false, contexts: ['ci'] } }
  const unreadable = scene.adapterFor({ protection: new Error('fixture: rules unavailable') })
  await scene.approve(unreadable)
  assert.equal((await scene.merge(unreadable)).reason, 'PROTECTION_UNPROVED')
  assert.equal(unreadable.calls.merge.length, 0)
  const failing = scene.adapterFor({ protection, checks: [{ name: 'ci', conclusion: 'failure' }] })
  assert.equal((await scene.merge(failing)).reason, 'PROTECTION_CHECK_UNSATISFIED')
  assert.equal(failing.calls.merge.length, 0)
  assert.equal(failing.calls.closeIssue.length, 0)
  const passing = scene.adapterFor({ protection, checks: [{ name: 'ci', conclusion: 'success' }] })
  assert.equal((await scene.merge(passing)).closed, true)
  assert.equal(passing.calls.merge.length, 1)
})

test('FM-31 重开、后续人工关单或候选前进时不会复用历史关单回执', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const events = []
  const adapter = scene.adapterFor({ issueEvents: events })
  await scene.approve(adapter)
  const { record } = await scene.merge(adapter)
  assert.equal((await scene.merge(adapter)).reused, true)
  const issue = scene.issues.get(scene.intake.number)
  scene.issues.set(scene.intake.number, { ...issue, state: 'open' })
  await assert.rejects(scene.merge(adapter), { code: 'APPROVAL_REQUIRED' })
  scene.issues.set(scene.intake.number, issue)
  events.push({ id: '999999', event: 'closed', actor: 'alice', at: new Date().toISOString() })
  await assert.rejects(scene.merge(adapter), { code: 'APPROVAL_REQUIRED' })
  events.pop()
  await commitFile(scene.worktree, 'feature.js', 'export const ok = false\n', 'feat: rework candidate')
  await assert.rejects(scene.merge(adapter), { code: 'APPROVAL_REQUIRED' })
  assert.equal(scene.finalMergeStore.list().at(-1).id, record.id)
  assert.equal(adapter.calls.merge.length, 1)
  assert.equal(adapter.calls.closeIssue.length, 1)
})


// —— #123: single independent issue delivery authorization by target branch and candidate ——
function policyHarness(scene) {
  const store = openStartAuthorizationStore({ filePath: path.join(scene.root, 'state', 'start-authorization.json') })
  const command = createStartAuthorizationCommandHandler({ store, authorization: { history: () => [], pending: () => [] } })
  const run = async rawInput => {
    const result = await command({ rawInput })
    return result
  }
  const ok = async rawInput => {
    const result = await run(rawInput)
    assert.equal(result.kind, 'success', result.text)
    return result
  }
  return { store, command, run, ok }
}

async function readyScene(t) {
  const scene = await makeScene(t)
  const candidate = await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: policy candidate')
  await scene.passReviewAt()
  const release = await scene.deliverFinalPr()
  return { scene, candidate, release, adapter: scene.adapterFor() }
}

const policyOverrides = (docs, extra = {}) => ({ authorizationStore: docs.store, ...extra })

test('#216 独立单：合入前必要记录待补时零合入，补齐后只合入一次', async t => {
  const { scene, adapter } = await readyScene(t)
  await scene.approve(adapter)
  let mergeGatePayload = null
  const blocked = await scene.merge(adapter, { overrides: { beforeMerge: async payload => { mergeGatePayload = payload; return { allow: false, reason: 'DELIVERY_RECORDS_MISSING', readiness: { ready: false, pending: [{ kind: 'work-record', node: 'review', status: 'deferred' }] } } } } })
  assert.equal(mergeGatePayload.intake.repoKey + '#' + mergeGatePayload.intake.number, 'github.com/acme-org/service#38')
  assert.equal(blocked.merged, false); assert.equal(blocked.held, true); assert.equal(blocked.reason, 'DELIVERY_RECORDS_MISSING'); assert.equal(blocked.readiness.ready, false)
  assert.equal(blocked.record.status, 'approved'); assert.equal(blocked.record.pendingWrite, null)
  assert.equal(adapter.calls.merge.length, 0); assert.equal(adapter.calls.closeIssue.length, 0)
  const completed = await scene.merge(adapter, { overrides: { beforeMerge: async () => ({ allow: true }) } })
  assert.equal(completed.merged, true); assert.equal(completed.closed, true); assert.equal(adapter.calls.merge.length, 1); assert.equal(adapter.calls.closeIssue.length, 1)
})

test('#216 独立单：合入后回执待补保留成功事实，只补回执后再关单且绝不重放合入', async t => {
  const { scene, adapter } = await readyScene(t)
  await scene.approve(adapter)
  let closeGatePayload = null
  const merged = await scene.merge(adapter, { overrides: { beforeClose: async payload => { closeGatePayload = payload; return { allow: false, reason: 'DELIVERY_ARCHIVE_PENDING', readiness: { ready: false, archive: { ready: false, status: 'deferred' } } } } } })
  assert.equal(closeGatePayload.intake.repoKey + '#' + closeGatePayload.intake.number, 'github.com/acme-org/service#38')
  assert.equal(closeGatePayload.record.id, merged.record.id)
  assert.equal(merged.merged, true); assert.equal(merged.closed, false); assert.equal(merged.held, true); assert.equal(merged.reason, 'DELIVERY_ARCHIVE_PENDING'); assert.equal(merged.record.status, 'merged')
  assert.equal(adapter.calls.merge.length, 1); assert.equal(adapter.calls.closeIssue.length, 0)
  assert.equal((await scene.finalMergeStore.list())[0].status, 'merged')
  const resumed = await scene.merge(adapter, { overrides: { beforeClose: async () => ({ allow: true }) } })
  assert.equal(resumed.merged, true); assert.equal(resumed.closed, true); assert.equal(resumed.record.status, 'closed'); assert.equal(adapter.calls.merge.length, 1); assert.equal(adapter.calls.closeIssue.length, 1)
  const again = await scene.merge(adapter)
  assert.equal(again.closed, true); assert.equal(again.reused, true); assert.equal(adapter.calls.merge.length, 1); assert.equal(adapter.calls.closeIssue.length, 1)
})

test('FM-P1 manual 档：预设策略为默认人工确认，没有真人逐候选批准不得合入；真人批准仍有效', async t => {
  const { scene, adapter } = await readyScene(t)
  const docs = policyHarness(scene)
  assert.equal(docs.store.policy().global.mode, 'manual')
  await assert.rejects(scene.merge(adapter, { overrides: policyOverrides(docs) }), error => error.code === 'APPROVAL_REQUIRED')
  assert.equal(adapter.calls.merge.length, 0)
  assert.equal(adapter.calls.closeIssue.length, 0)
  assert.equal(scene.finalMergeStore.list().length, 0)
  const approved = await scene.approve(adapter)
  assert.equal(approved.record.approval.source.kind, 'native-user-turn')
  const merged = await scene.merge(adapter, { overrides: policyOverrides(docs) })
  assert.equal(merged.merged, true)
  assert.equal(merged.closed, true)
  assert.equal(adapter.calls.merge.length, 1)
})

test('FM-P2 allowlist 精确到仓与目标分支：关页后产生的候选凭有效预设策略自动核权、合入并核实回执，不伪造用户发言', async t => {
  const { scene, candidate, release, adapter } = await readyScene(t)
  const docs = policyHarness(scene)
  await docs.ok('/hive-start-auth set global merge allowlist')
  await docs.ok('/hive-start-auth allow global merge github.com/acme-org/service@main')
  assert.deepEqual(docs.store.policy().global.actions.merge.allowlist, ['github.com/acme-org/service@main'])
  const targetBefore = await scene.remoteTargetHead()
  const result = await scene.merge(adapter, { overrides: policyOverrides(docs) })
  assert.equal(result.merged, true)
  assert.equal(result.closed, true)
  assert.equal(result.held, false)
  assert.equal(result.record.mergeAuthorized, false)
  assert.equal(result.record.approval.candidateCommit, candidate)
  assert.equal(result.record.approval.targetBranch, TARGET)
  assert.equal(result.record.approval.source.kind, 'preset-policy')
  assert.equal(result.record.approval.source.policyRevision, docs.store.revision())
  assert.equal(result.record.approval.source.mode, 'allowlist')
  assert.equal(result.record.approval.source.reason, 'allowlist-hit')
  assert.equal(result.record.approval.source.allowlistMatch.matched, 'github.com/acme-org/service@main')
  assert.equal(result.record.approval.source.sessionId, undefined, '预设策略授权不得伪装成用户回合')
  assert.equal(result.record.approval.source.seq, undefined)
  assert.equal(result.record.approval.source.evidence.releaseId, release.id)
  assert.equal(result.record.approval.source.evidence.prNumber, release.pullRequest.number)
  assert.match(result.record.approval.source.evidence.reviewId, /^review-/)
  assert.equal(result.record.approval.approvedBy, 'alice')
  const mergeCommit = result.record.merge.headAfter
  assert.notEqual(mergeCommit, candidate)
  assert.equal(await scene.remoteTargetHead(), mergeCommit)
  await git(scene.repo, ['fetch', scene.remote, 'refs/heads/main:refs/remotes/origin/main'])
  const parents = (await execFileAsync('git', ['-C', scene.repo, 'rev-parse', mergeCommit + '^1', mergeCommit + '^2'])).stdout.trim().split('\n')
  assert.deepEqual(parents, [targetBefore, candidate])
  assert.equal(scene.issues.get(scene.intake.number).state, 'closed')
  assert.equal(adapter.calls.merge.length, 1)
  assert.equal(adapter.calls.closeIssue.length, 1)
  assert.ok(result.record.receipts.some(item => item.phase === 'merge' && item.state === 'confirmed' && item.head === mergeCommit))
  assert.ok(result.record.receipts.some(item => item.phase === 'close' && item.state === 'confirmed'))
  assert.equal(finalMergeGate(result.record).allowed, false)
})

test('FM-P3 allowlist 不串用：其他分支、裸仓名、任务键、相似仓名都不命中；分支目标只接受 merge 动作', async t => {
  const { scene, adapter } = await readyScene(t)
  const docs = policyHarness(scene)
  assert.equal((await docs.run('/hive-start-auth allow global start github.com/acme-org/service@main')).kind, 'error', 'start 动作不接受分支限定白名单')
  assert.equal((await docs.run('/hive-start-auth allow global merge github.com/acme-org/service')).kind, 'error', 'merge 动作必须有目标分支')
  assert.equal((await docs.run('/hive-start-auth allow global merge github.com/acme-org/service@main@extra')).kind, 'error')
  assert.throws(() => docs.store.addAllow({ scope: 'global' }, 'github.com/acme-org/service', { action: 'merge' }), error => error.code === 'START_POLICY_ALLOW_INVALID')
  const repoKey = scene.intake.repoKey
  const allowlist = [repoKey, repoKey + '#38', 'github.com/acme-org/service@release', 'github.com/acme-org/other@main', 'github.com/acme-org/service@mainline', 'github.com/acme-org/service-other@main']
  assert.deepEqual(matchMergeAllowlist(repoKey, 'main', allowlist), { hit: false, matched: null, kind: null })
  assert.deepEqual(matchMergeAllowlist(repoKey, 'main', [...allowlist, 'github.com/acme-org/service@main']), { hit: true, matched: 'github.com/acme-org/service@main', kind: 'branch' })
  await docs.ok('/hive-start-auth set global merge allowlist')
  await docs.ok('/hive-start-auth allow global merge github.com/acme-org/service@release')
  const cross = await evaluateMergePolicy({ store: docs.store, repoKey, issueKey: repoKey + '#38', spaceId: scene.space.id, targetBranch: 'main', candidateCommit: await scene.head() })
  assert.equal(cross.effect, 'confirm')
  assert.equal(cross.reason, 'allowlist-miss')
  assert.equal(cross.evidence.allowlistMatch.hit, false)
  const release = await evaluateMergePolicy({ store: docs.store, repoKey, issueKey: repoKey + '#38', spaceId: scene.space.id, targetBranch: 'release', candidateCommit: await scene.head() })
  assert.equal(release.effect, 'allow', '同仓另一目标分支的精确规则只匹配自己的分支')
  assert.equal(release.reason, 'allowlist-hit')
  await assert.rejects(scene.merge(adapter, { overrides: policyOverrides(docs) }), error => error.code === 'APPROVAL_REQUIRED')
  assert.equal(adapter.calls.merge.length, 0)
  assert.equal(adapter.calls.closeIssue.length, 0)
  assert.equal(scene.finalMergeStore.list().length, 0)
})

test('FM-P4 model 档：白名单命中不调模型；未命中由合并授权模型判断，允许才合入、拒绝/不确定/故障交人工', async t => {
  {
    const { scene, adapter } = await readyScene(t)
    const docs = policyHarness(scene)
    await docs.ok('/hive-start-auth set global merge model')
    const calls = []
    const authorizeMergeModel = async input => { calls.push(input); return { decision: 'allow', reason: 'candidate reviewed', provider: 'fixture', model: 'merge-judge' } }
    const result = await scene.merge(adapter, { overrides: policyOverrides(docs, { authorizeMergeModel }) })
    assert.equal(result.merged, true)
    assert.equal(result.closed, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].repoKey, scene.intake.repoKey)
    assert.equal(calls[0].targetBranch, TARGET)
    assert.equal(calls[0].candidateCommit, result.record.approval.candidateCommit)
    assert.equal(calls[0].policy.mode, 'model')
    assert.equal(calls[0].evidence.reviewId !== null, true)
    assert.equal(result.record.approval.source.kind, 'preset-policy')
    assert.equal(result.record.approval.source.mode, 'model')
    assert.equal(result.record.approval.source.reason, 'model-approved')
    assert.deepEqual({ decision: result.record.approval.source.model.decision, provider: result.record.approval.source.model.provider }, { decision: 'allow', provider: 'fixture' })
  }
  for (const [name, reply, expectedCode] of [['deny', { decision: 'deny', reason: 'unsafe' }, 'MERGE_POLICY_DENIED'], ['uncertain', { decision: 'uncertain', reason: 'need human' }, 'APPROVAL_REQUIRED'], ['throw', Object.assign(new Error('model broken'), { code: 'llm-error' }), 'APPROVAL_REQUIRED']]) {
    const { scene, adapter } = await readyScene(t)
    const docs = policyHarness(scene)
    await docs.ok('/hive-start-auth set global merge model')
    const authorizeMergeModel = async () => { if (reply instanceof Error) throw reply; return reply }
    await assert.rejects(scene.merge(adapter, { overrides: policyOverrides(docs, { authorizeMergeModel }) }), error => error.code === expectedCode, name)
    assert.equal(adapter.calls.merge.length, 0, name + ' 不得写远端合入')
    assert.equal(adapter.calls.closeIssue.length, 0, name + ' 不得关单')
    assert.equal(scene.finalMergeStore.list().length, 0, name + ' 不得登记为已授权')
  }
  {
    const { scene, adapter } = await readyScene(t)
    const docs = policyHarness(scene)
    await docs.ok('/hive-start-auth set global merge model')
    await docs.ok('/hive-start-auth allow global merge github.com/acme-org/service@main')
    let called = 0
    const authorizeMergeModel = async () => { called += 1; return { decision: 'deny', reason: 'must not be called' } }
    const result = await scene.merge(adapter, { overrides: policyOverrides(docs, { authorizeMergeModel }) })
    assert.equal(called, 0)
    assert.equal(result.record.approval.source.reason, 'allowlist-hit')
    assert.equal(result.closed, true)
  }
})

test('FM-P5 full 档自动核权，但明确禁止优先且人工确认不能覆盖；其他动作许可与命令白名单都不授予合入权', async t => {
  {
    const { scene, adapter } = await readyScene(t)
    const docs = policyHarness(scene)
    await docs.ok('/hive-start-auth set global merge full')
    let called = 0
    const result = await scene.merge(adapter, { overrides: policyOverrides(docs, { authorizeMergeModel: async () => { called += 1; return { decision: 'deny' } } }) })
    assert.equal(called, 0)
    assert.equal(result.merged, true)
    assert.equal(result.closed, true)
    assert.equal(result.record.approval.source.reason, 'full-authorization')
    assert.equal(result.record.approval.source.mode, 'full')
  }
  {
    const { scene, adapter } = await readyScene(t)
    const docs = policyHarness(scene)
    const approved = await scene.approve(adapter)
    assert.equal(approved.record.approval.source.kind, 'native-user-turn')
    await docs.ok('/hive-start-auth set global merge full')
    await docs.ok('/hive-start-auth forbid global merge')
    await assert.rejects(scene.merge(adapter, { overrides: policyOverrides(docs) }), error => error.code === 'MERGE_FORBIDDEN_BY_POLICY')
    assert.equal(adapter.calls.merge.length, 0)
    assert.equal(adapter.calls.closeIssue.length, 0)
  }
  {
    const { scene, adapter } = await readyScene(t)
    const docs = policyHarness(scene)
    await docs.ok('/hive-start-auth set global merge full')
    await docs.ok('/hive-start-auth forbid global merge')
    await assert.rejects(scene.approve(adapter, { overrides: policyOverrides(docs) }), error => error.code === 'MERGE_FORBIDDEN_BY_POLICY')
    assert.equal(scene.finalMergeStore.list().length, 0, '禁止时不得登记人工批准')
    await assert.rejects(scene.merge(adapter, { overrides: policyOverrides(docs) }), error => error.code === 'MERGE_FORBIDDEN_BY_POLICY')
    assert.equal(adapter.calls.merge.length, 0)
  }
  {
    const { scene, adapter } = await readyScene(t)
    const docs = policyHarness(scene)
    await docs.ok('/hive-start-auth set global start full')
    const denied = await scene.merge(adapter, { overrides: policyOverrides(docs, { commandAllowlist: ['git merge', 'gh pr merge'], commandPolicy: { merge: 'allowed' }, commandApproval: { allowed: true } }) })
      .then(() => null, error => error)
    assert.equal(denied?.code, 'APPROVAL_REQUIRED')
    assert.equal(adapter.calls.merge.length, 0)
  }
})

test('FM-P6 提交变化废止旧批准：先拒绝夹带，补验并更新最终 PR 后按当前预设策略重新评估；仍为 manual 则继续要真人批准', async t => {
  const scene = await makeScene(t)
  const docs = policyHarness(scene)
  const candidateA = await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate A')
  await scene.passReviewAt()
  await scene.deliverFinalPr()
  const adapter = scene.adapterFor()
  const approvedA = await scene.approve(adapter, { seq: 910 })
  assert.equal(approvedA.record.approval.candidateCommit, candidateA)
  const candidateB = await commitFile(scene.worktree, 'feature.js', 'export const ok = 2\n', 'feat: candidate B')
  assert.notEqual(candidateB, candidateA)
  await assert.rejects(scene.merge(adapter, { overrides: policyOverrides(docs) }), error => ['CANDIDATE_MOVED_SINCE_APPROVAL', 'EVIDENCE_NOT_USABLE', 'REVIEW_CANDIDATE_MISMATCH'].includes(error.code))
  assert.equal(adapter.calls.merge.length, 0)
  assert.equal(scene.finalMergeStore.getActiveByIssue(scene.intake.repoKey, 38).approval.candidateCommit, candidateA)
  await scene.passReviewAt()
  const delivery = makePrAdapter({ remote: scene.remote, registry: scene.registry })
  const updated = await requestFinalPr({
    space: scene.space, intake: scene.intake, intakeStore: scene.intakeStore, executionStore: scene.executionStore,
    reviewStore: scene.reviewStore, releaseStore: scene.releaseStore,
    deliveryAdapter: delivery, targetBranch: TARGET, evidenceGate: null, exec: scene.sceneExec,
  })
  assert.equal(updated.updated, true)
  const moved = await scene.merge(adapter, { overrides: policyOverrides(docs) }).then(() => null, error => error)
  assert.equal(moved?.code, 'CANDIDATE_MOVED_SINCE_APPROVAL', 'manual 下新候选不能沿用旧批准')
  assert.equal(adapter.calls.merge.length, 0)
  await docs.ok('/hive-start-auth set global merge allowlist')
  await docs.ok('/hive-start-auth allow global merge github.com/acme-org/service@main')
  const result = await scene.merge(adapter, { overrides: policyOverrides(docs) })
  assert.equal(result.merged, true)
  assert.equal(result.closed, true)
  assert.equal(result.record.approval.candidateCommit, candidateB)
  assert.equal(result.record.approval.source.kind, 'preset-policy')
  const records = scene.finalMergeStore.list()
  const old = records.find(item => item.id === approvedA.record.id)
  assert.equal(old.status, 'superseded')
  assert.equal(old.approval.candidateCommit, candidateA)
  assert.equal(old.supersededBy, result.record.id)
  assert.equal(adapter.calls.merge.length, 1)
})

test('FM-P7 写入前复核：策略在检查期间收紧立即阻止合入（零写），恢复精确许可后才成功', async t => {
  const { scene, adapter } = await readyScene(t)
  const docs = policyHarness(scene)
  await docs.ok('/hive-start-auth set global merge full')
  const realReadProtection = adapter.readProtection.bind(adapter)
  let changed = false
  adapter.readProtection = async request => {
    if (!changed) { changed = true; await docs.ok('/hive-start-auth set global merge manual') }
    return realReadProtection(request)
  }
  await assert.rejects(scene.merge(adapter, { overrides: policyOverrides(docs) }), error => error.code === 'PRESET_AUTHORITY_REVOKED')
  assert.equal(adapter.calls.merge.length, 0, '策略收紧后不得进入远端合入写入')
  assert.equal(adapter.calls.closeIssue.length, 0)
  const active = scene.finalMergeStore.getActiveByIssue(scene.intake.repoKey, 38)
  assert.equal(active.status, 'approved')
  assert.equal(active.pendingWrite, null)
  assert.equal(active.approval.source.kind, 'preset-policy')
  await assert.rejects(scene.merge(adapter, { overrides: policyOverrides(docs) }), error => error.code === 'PRESET_AUTHORITY_REVOKED')
  assert.equal(adapter.calls.merge.length, 0)
  await docs.ok('/hive-start-auth forbid global merge')
  await assert.rejects(scene.merge(adapter, { overrides: policyOverrides(docs) }), error => error.code === 'MERGE_FORBIDDEN_BY_POLICY')
  assert.equal(adapter.calls.merge.length, 0)
  await docs.ok('/hive-start-auth unforbid global merge')
  await docs.ok('/hive-start-auth set global merge allowlist')
  await docs.ok('/hive-start-auth allow global merge github.com/acme-org/service@main')
  const result = await scene.merge(adapter, { overrides: policyOverrides(docs) })
  assert.equal(result.merged, true)
  assert.equal(result.closed, true)
  assert.equal(adapter.calls.merge.length, 1)
})

test('FM-P8 full 档下审查失败（测试失败）与检查/保护失败均不合入；通过后才写并核实回执', async t => {
  {
    const scene = await makeScene(t)
    const candidate = await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: failing-test candidate')
    const started = await startIndependentReview({
      space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
      sessionController: scene.sessionController, executionId: scene.executionId,
      reviewer: { sessionId: 'session-reviewer' }, requirements: scene.requirements,
    })
    const failedRun = await scene.nativeRun({ exitCode: 1, command: 'node --test' })
    const failed = await submitReviewRound({
      reviewStore: scene.reviewStore, reviewId: started.record.id, reviewerSessionId: 'session-reviewer',
      axes: completedAxes(), findings: [], tests: [{ command: 'node --test' }], nativeTestRuns: [failedRun], skills: [],
    })
    assert.equal(failed.round.verdict, 'fail')
    assert.notEqual(failed.record.status, 'passed')
    const delivery = makePrAdapter({ remote: scene.remote, registry: scene.registry })
    await assert.rejects(requestFinalPr({
      space: scene.space, intake: scene.intake, intakeStore: scene.intakeStore, executionStore: scene.executionStore,
      reviewStore: scene.reviewStore, releaseStore: scene.releaseStore,
      deliveryAdapter: delivery, targetBranch: TARGET, evidenceGate: null, exec: scene.sceneExec,
    }))
    assert.equal(scene.registry.length, 0, '测试失败不得创建最终 PR')
    assert.equal(scene.releaseStore.getActiveByIssue(scene.intake.repoKey, scene.intake.number), undefined)
    void candidate
  }
  {
    const { scene, adapter } = await readyScene(t)
    void adapter
    const docs = policyHarness(scene)
    await docs.ok('/hive-start-auth set global merge full')
    const protection = { required_status_checks: { strict: false, contexts: ['ci'] } }
    const unreadable = scene.adapterFor({ protection: new Error('fixture: rules unavailable') })
    const heldUnreadable = await scene.merge(unreadable, { overrides: policyOverrides(docs) })
    assert.equal(heldUnreadable.reason, 'PROTECTION_UNPROVED')
    assert.equal(unreadable.calls.merge.length, 0)
    const failing = scene.adapterFor({ protection, checks: [{ name: 'ci', conclusion: 'failure' }] })
    const heldChecks = await scene.merge(failing, { overrides: policyOverrides(docs) })
    assert.equal(heldChecks.reason, 'PROTECTION_CHECK_UNSATISFIED')
    assert.equal(failing.calls.merge.length, 0)
    assert.equal(failing.calls.closeIssue.length, 0)
    const passing = scene.adapterFor({ protection, checks: [{ name: 'ci', conclusion: 'success' }] })
    const done = await scene.merge(passing, { overrides: policyOverrides(docs) })
    assert.equal(done.merged, true)
    assert.equal(done.closed, true)
    assert.equal(passing.calls.merge.length, 1)
    assert.ok(done.record.receipts.some(item => item.phase === 'merge' && item.state === 'confirmed'))
    assert.ok(done.record.receipts.some(item => item.phase === 'close' && item.state === 'confirmed'))
  }
})

test('FM-P9 合并授权模型适配器：只判断精确仓/目标/候选，返回 allow/deny/uncertain；不可用或畸形回执失败关闭', async () => {
  const reqs = []
  const reply = { text: '{"decision":"allow","reason":"reviewed evidence"}' }
  const client = {
    async *stream(request) {
      reqs.push(request)
      yield { type: 'text-delta', text: reply.text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const authorizer = createMergeModelAuthorizer({ llm: () => client, getSelection: () => ({ provider: 'fixture-provider', model: 'fixture-model' }) })
  const input = {
    repoKey: 'github.com/acme-org/service', issueKey: 'github.com/acme-org/service#38', spaceId: 'space-1',
    targetBranch: 'main', candidateCommit: 'a'.repeat(40),
    policy: { mode: 'model', modeSource: 'global', modeSourceRule: 'global:action' },
    evidence: { reviewId: 'review-1', reviewRound: 1, releaseId: 'release-1', prNumber: 12, targetHead: 'b'.repeat(40) },
  }
  const allowed = await authorizer(input)
  assert.equal(allowed.decision, 'allow')
  assert.equal(allowed.provider, 'fixture-provider')
  assert.equal(allowed.model, 'fixture-model')
  assert.equal(reqs.length, 1)
  assert.match(reqs[0].system, /MERGE/i)
  assert.equal(reqs[0].provider, 'fixture-provider')
  assert.equal(reqs[0].model, 'fixture-model')
  const prompt = reqs[0].messages[0].content[0].text
  assert.match(prompt, /github\.com\/acme-org\/service/)
  assert.match(prompt, /"targetBranch":"main"/)
  assert.match(prompt, /"candidateCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"/)
  reply.text = '{"decision":"uncertain","reason":"insufficient evidence"}'
  assert.equal((await authorizer(input)).decision, 'uncertain')
  reply.text = String.fromCharCode(96).repeat(3) + 'json\n{"decision":"deny","reason":"policy mismatch"}\n' + String.fromCharCode(96).repeat(3)
  assert.equal((await authorizer(input)).decision, 'deny')
  reply.text = 'not-json'
  assert.deepEqual([(await authorizer(input)).decision, (await authorizer(input)).reason], ['uncertain', 'invalid-response'])
  const unavailable = createMergeModelAuthorizer({ llm: () => null, getSelection: () => null })
  const off = await unavailable(input)
  assert.deepEqual([off.decision, off.reason], ['uncertain', 'model-unavailable'])
})


test('#216 核档期间禁止合入时不写封条也不发起合入', async t => {
  const { scene, adapter } = await readyScene(t)
  const docs = policyHarness(scene)
  await docs.ok('/hive-start-auth set global merge full')
  const beforeMerge = async () => {
    await docs.ok('/hive-start-auth forbid global merge')
    return { allow: true }
  }
  await assert.rejects(scene.merge(adapter, { overrides: policyOverrides(docs, { beforeMerge }) }), error => error.code === 'MERGE_FORBIDDEN_BY_POLICY')
  assert.equal(adapter.calls.merge.length, 0)
  assert.equal(adapter.calls.closeIssue.length, 0)
  assert.equal(scene.finalMergeStore.getActiveByIssue(scene.intake.repoKey, 38)?.pendingWrite ?? null, null)
})

test('FM-P10 模型判定调用中策略被收紧：过期 allow 不得复用，最后一个 await 后同步复核并零远端写入', async t => {
  const { scene, adapter } = await readyScene(t)
  const docs = policyHarness(scene)
  await docs.ok('/hive-start-auth set global merge model')
  const remoteBefore = await scene.remoteTargetHead()
  const realReadProtection = adapter.readProtection.bind(adapter)
  let bumped = false
  adapter.readProtection = async request => {
    if (!bumped) {
      bumped = true
      // 保持 merge=model 不变，只改动策略修订：迫使写前复核重新调用模型。
      await docs.ok('/hive-start-auth forbid global merge')
      await docs.ok('/hive-start-auth unforbid global merge')
    }
    return realReadProtection(request)
  }
  const calls = []
  const authorizeMergeModel = async input => {
    calls.push(input)
    if (calls.length === 2) await docs.ok('/hive-start-auth set global merge manual')
    return { decision: 'allow', reason: calls.length === 1 ? 'first allow' : 'stale allow', provider: 'fixture', model: 'merge-judge' }
  }
  await assert.rejects(scene.merge(adapter, { overrides: policyOverrides(docs, { authorizeMergeModel }) }), error => error.code === 'PRESET_AUTHORITY_REVOKED')
  assert.equal(calls.length, 2, '写前复核应重新调用模型，但撤销后的过期 allow 不得被复用')
  assert.equal(adapter.calls.merge.length, 0, '策略收紧后不得写远端合入')
  assert.equal(adapter.calls.closeIssue.length, 0, '策略收紧后不得关单')
  assert.equal(await scene.remoteTargetHead(), remoteBefore, '远端目标分支不得变化')
  assert.equal(scene.issues.get(scene.intake.number).state, 'open')
  assert.equal(scene.finalMergeStore.getActiveByIssue(scene.intake.repoKey, 38)?.pendingWrite ?? null, null, '不得留下合入写封条')
  await assert.rejects(scene.merge(adapter, { overrides: policyOverrides(docs, { authorizeMergeModel }) }), error => error.code === 'PRESET_AUTHORITY_REVOKED')
  assert.equal(adapter.calls.merge.length, 0)
})

test('FM-P11 最后一次 Git 读候选期间策略被撤销：写前同步复核禁止与修订，零远端写入', async t => {
  for (const [name, command, expectedCode] of [
    ['收紧为 manual', '/hive-start-auth set global merge manual', 'PRESET_AUTHORITY_REVOKED'],
    ['明确禁止', '/hive-start-auth forbid global merge', 'MERGE_FORBIDDEN_BY_POLICY'],
  ]) {
    const { scene, adapter } = await readyScene(t)
    const docs = policyHarness(scene)
    await docs.ok('/hive-start-auth set global merge full')
    const remoteBefore = await scene.remoteTargetHead()
    const baseExec = scene.sceneExec
    let headReads = 0
    const revokingExec = async (file, args, options) => {
      if (file === 'git' && args.includes('rev-parse') && args.includes('HEAD')) {
        headReads += 1
        if (headReads === 3) await docs.ok(command)
      }
      return baseExec(file, args, options)
    }
    await assert.rejects(scene.merge(adapter, { overrides: policyOverrides(docs, { exec: revokingExec }) }),
      error => error.code === expectedCode, name + ' 应以 ' + expectedCode + ' 拒绝')
    assert.equal(headReads, 3, name + ' 必须在最后一次读候选 HEAD 期间撤销')
    assert.equal(adapter.calls.merge.length, 0, name + ' 不得写远端合入')
    assert.equal(adapter.calls.closeIssue.length, 0, name + ' 不得关单')
    assert.equal(await scene.remoteTargetHead(), remoteBefore, name + ' 远端目标分支不得变化')
    assert.equal(scene.issues.get(scene.intake.number).state, 'open')
    assert.equal(scene.finalMergeStore.getActiveByIssue(scene.intake.repoKey, 38)?.pendingWrite ?? null, null, name + ' 不得留下合入写封条')
  }
})
