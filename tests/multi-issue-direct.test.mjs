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
import { startIndependentReview, deliverReviewBriefing, submitReviewRound } from '../plugin/dsh-ghost-hive/lib/review.js'
import { assertNativeReviewContextBound } from '../plugin/dsh-ghost-hive/lib/review/continuity.js'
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
  const reviewerEvents = []
  async function briefReviewer(record) {
    const receipt = await deliverReviewBriefing({
      reviewStore, reviewId: record.id,
      deliver: async ({ sessionId, deliveryId, issueKey, instruction }) => {
        assert.equal(sessionId, record.reviewer.sessionId)
        assert.equal(issueKey, record.issueKey)
        assert.ok(instruction.includes(record.currentCandidate.commit))
        assert.ok(!reviewerEvents.some(event => event.data.source.rpcId === deliveryId))
        reviewerEvents.push({ type: 'user/message', seq: reviewerEvents.length + 1, data: { source: { rpcId: deliveryId }, content: [{ type: 'text', text: instruction }] } })
        return { sessionId, outcome: 'observed' }
      },
    })
    assert.equal(receipt.commit, record.currentCandidate.commit)
    assert.equal(receipt.round, record.currentCandidate.round)
    const current = reviewStore.getById(record.id)
    if (reviewerEvents.length > 1) {
      const check = events => assertNativeReviewContextBound({ reviewStore, record: current, events })
      assert.throws(() => check(reviewerEvents.slice(0, -1)), { code: 'REVIEW_CONTEXT_UNCONSUMED' })
      assert.equal(check(reviewerEvents).nativeEventConfirmed, true)
    }
  }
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
    briefReviewer, root, remote, repo, worktree, base, space, intake, intakeStore, executionId, executionStore, reviewStore, releaseStore, finalMergeStore, sessionController, requirements, registry, issues, env, sceneExec,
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
      await briefReviewer(started.record)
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

function makeNativeAgent({ sessionId = 'session-main-1', cwd, events, header = {} } = {}) {
  return { session: { id: sessionId, header: { cwd, ...header }, readEvents: async () => events } }
}
function nativeEvents(text, { seq = 40, time = 1797869364687 } = {}) {
  return [
    { type: 'turn/start', seq: seq - 1, time: time - 10, data: {} },
    { type: 'user/message', seq, time, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'user/message', seq: seq + 1, time: time + 1, data: { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Current working directory: ...' }] } },
  ]
}

/** #181: register a SECOND independent issue in the SAME repo with its own worktree, branch, review and PR. */
async function addIssue(scene, t, { number = 39, branch = 'issue/39-release', startAt = 'dev', title = 'Second independent issue' } = {}) {
  const worktree = path.join(scene.root, 'worktree-' + number)
  await git(scene.repo, ['worktree', 'add', '-b', branch, worktree, startAt])
  const base = startAt === 'dev' ? await git(scene.repo, ['rev-parse', 'dev']) : await git(scene.repo, ['rev-parse', 'dev'])
  const intake = makeIntake({
    id: 'intake-' + number, number, title,
    url: 'https://github.com/acme-org/service/issues/' + number,
    labels: ['hive', 'release'],
    takeover: { ...scene.intake.takeover, issueKey: 'github.com/acme-org/service#' + number, number },
  })
  scene.intakeStore.takeOver({
    space: scene.space,
    ref: { repoKey: intake.repoKey, host: intake.host, owner: intake.owner, repo: intake.repo, number },
    issue: { url: intake.url, title: intake.title, state: 'OPEN', labels: intake.labels, bodyExcerpt: intake.bodyExcerpt, bodyTruncated: false, updatedAt: null },
    sessionId: 'session-main-1',
    startRequested: true,
  })
  const acquired = scene.executionStore.acquireSeat({ space: scene.space, intake, slot: { slotId: 'slot-' + number, status: 'granted', spaceId: scene.space.id, issueKey: intake.repoKey + '#' + number } })
  const executionId = acquired.record.id
  const executor = 'session-executor-' + number
  scene.executionStore.update(executionId, next => {
    next.worktreeId = 'worktree-' + number
    next.worktreePath = worktree
    next.branch = branch
    next.baseCommit = base
    next.status = 'settled'
    next.sessionId = executor
    next.originalSessionId = executor
    next.sessions = [{ sessionId: executor, openedAt: '2026-12-21T10:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-21T10:01:01.000Z', workspaceId: 'ws-1' }]
  })
  scene.executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })
  scene.issues.set(number, { number, state: 'open', title: intake.title, url: intake.url })
  const originalList = scene.sessionController.list
  scene.sessionController.list = async () => {
    const value = await originalList()
    return { items: [...value.items, { sessionId: executor, parentSessionId: undefined }] }
  }
  const requirements = {
    source: intake.url, title: intake.title,
    body: '第二个独立工单：与同仓另一张单同时打开，各自独立审查、直提与逐单精确批准；另一张单存在不构成拒绝理由。',
  }
  return {
    number, branch, worktree, intake, intakeStore: scene.intakeStore, executionId, executionStore: scene.executionStore, requirements, executor,
    async head() { return git(worktree, ['rev-parse', 'HEAD']) },
    async nativeRun(extra = {}) {
      const head = await this.head()
      return { sessionId: executor, seq: 300 + number, command: 'node --test', exitCode: 0, cwd: fs.realpathSync(worktree), head, headBefore: head, statusBefore: '', ...extra }
    },
    async passReviewAt() {
      const started = await startIndependentReview({
        space: scene.space, intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
        sessionController: scene.sessionController, executionId, reviewer: { sessionId: 'session-reviewer' }, requirements,
      })
      await scene.briefReviewer(started.record)
      const tests = [{ command: 'node --test' }]
      const result = await submitReviewRound({
        reviewStore: scene.reviewStore, reviewId: started.record.id, reviewerSessionId: 'session-reviewer',
        axes: completedAxes(), findings: [], tests, nativeTestRuns: [await this.nativeRun({ command: tests[0].command })], skills: ['simplify-design'],
      })
      assert.equal(result.round.verdict, 'pass', '第二张单的独立审查应通过')
      assert.equal(result.record.status, 'passed')
      return result.record
    },
    async deliver() {
      const result = await requestFinalPr({
        space: scene.space, intake, intakeStore: scene.intakeStore, executionStore: scene.executionStore,
        reviewStore: scene.reviewStore, releaseStore: scene.releaseStore,
        deliveryAdapter: makePrAdapter({ remote: path.join(scene.root, 'remote.git'), registry: scene.registry }),
        targetBranch: TARGET, evidenceGate: null, exec: scene.sceneExec,
      })
      assert.equal(result.record.status, 'created')
      return result.record
    },
    async approveNative(candidate, adapter, { seq = 700 + number } = {}) {
      const text = '批准合入 repo=github.com/acme-org/service target=main candidate=' + candidate
      return approveFinalMergeFromNative({
        agent: makeNativeAgent({ cwd: scene.repo, events: nativeEvents(text, { seq }) }),
        listSpaces: () => [scene.space],
        workspaceRegistry: { get: id => id === 'ws-1' ? { path: scene.repo, sessionIds: ['session-main-1'] } : null },
        intakeStore: scene.intakeStore, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
        releaseStore: scene.releaseStore, finalMergeStore: scene.finalMergeStore, mergeAdapter: adapter,
        evidenceGate: null, exec: scene.sceneExec,
      })
    },
    async merge(adapter) {
      return mergeApprovedFinal({
        space: scene.space, intake, intakeStore: scene.intakeStore, executionStore: scene.executionStore,
        reviewStore: scene.reviewStore, releaseStore: scene.releaseStore, finalMergeStore: scene.finalMergeStore,
        mergeAdapter: adapter, issueAdapter: adapter, targetBranch: TARGET, evidenceGate: null, exec: scene.sceneExec,
      })
    },
  }
}

test('MI-1 同仓两张独立单同时打开：各自直提、逐单精确批准不串用，先后合入并重核最新目标', async t => {
  const scene = await makeScene(t)
  const headA = await commitFile(scene.worktree, 'alpha.js', 'export const alpha = 1\n', 'feat: alpha')
  await scene.passReviewAt()
  const second = await addIssue(scene, t)
  const headB = await commitFile(second.worktree, 'beta.js', 'export const beta = 2\n', 'feat: beta')
  await second.passReviewAt()
  assert.notEqual(headA, headB)

  // 两张单同时打开且各自有活跃执行登记与最终 PR 登记：都不是拒绝理由
  const open = scene.intakeStore.listTakeovers().filter(item => item.repoKey === 'github.com/acme-org/service' && (item.issueState ?? 'OPEN') !== 'CLOSED')
  assert.deepEqual(open.map(item => item.number).sort(), [38, 39])
  const releaseA = await scene.deliverFinalPr()
  const releaseB = await second.deliver()
  assert.notEqual(releaseA.id, releaseB.id)
  assert.notEqual(releaseA.pullRequest.number, releaseB.pullRequest.number)
  assert.equal(releaseA.pullRequest.head, headA)
  assert.equal(releaseB.pullRequest.head, headB)
  assert.equal(scene.releaseStore.list().filter(item => item.status === 'created').length, 2)
  assert.equal(scene.executionStore.list().length, 2)

  const adapter = scene.adapterFor()
  scene.approveNative = async (candidate, mergeAdapter, { seq = 900 } = {}) => approveFinalMergeFromNative({
    agent: makeNativeAgent({ cwd: scene.repo, events: nativeEvents(scene.approveText(candidate), { seq }) }),
    listSpaces: () => [scene.space],
    workspaceRegistry: { get: id => id === 'ws-1' ? { path: scene.repo, sessionIds: ['session-main-1'] } : null },
    intakeStore: scene.intakeStore, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    releaseStore: scene.releaseStore, finalMergeStore: scene.finalMergeStore, mergeAdapter,
    evidenceGate: null, exec: scene.sceneExec,
  })
  // 批准 A 只能登记 A；B 仍未被授权合入
  const approvedA = await scene.approve(adapter)
  assert.equal(approvedA.record.issueKey, 'github.com/acme-org/service#38')
  assert.equal(approvedA.record.approval.candidateCommit, headA)
  assert.equal(approvedA.record.releaseId, releaseA.id)
  await assert.rejects(second.merge(adapter), error => error.code === 'APPROVAL_REQUIRED')
  assert.equal(adapter.calls.merge.length, 0)

  // 再次给 A 的候选：只复用 A，不落到 B
  const againA = await scene.approve(adapter)
  assert.equal(againA.reused, true)
  assert.equal(againA.record.id, approvedA.record.id)
  assert.equal(scene.finalMergeStore.list().filter(item => item.issueKey.endsWith('#39')).length, 0)

  // 模糊候选（无法唯一对应任何未关闭工单）：拒绝且零新增登记
  const before = scene.finalMergeStore.list().length
  const unknown = 'f'.repeat(40)
  await assert.rejects(scene.approveNative(unknown, adapter), error => error.code === 'APPROVAL_CANDIDATE_AMBIGUOUS')
  assert.equal(scene.finalMergeStore.list().length, before)

  // 批准 B 只能登记 B，不复用 A 的批准
  const approvedB = await second.approveNative(headB, adapter)
  assert.equal(approvedB.record.issueKey, 'github.com/acme-org/service#39')
  assert.equal(approvedB.record.approval.candidateCommit, headB)
  assert.equal(approvedB.record.releaseId, releaseB.id)
  assert.notEqual(approvedB.record.id, approvedA.record.id)
  assert.equal(scene.finalMergeStore.list().length, 2)

  // A 先合入：只动 A 的 PR 与工单；B 保持已批准但尚未合并
  const mergedA = await scene.merge(adapter)
  assert.equal(mergedA.merged, true)
  assert.equal(mergedA.record.issueKey, 'github.com/acme-org/service#38')
  assert.equal(scene.issues.get(38).state, 'closed')
  assert.equal(scene.issues.get(39).state, 'open')
  const mergeCommitA = await scene.remoteTargetHead()
  const afterA = scene.finalMergeStore.getActiveByIssue('github.com/acme-org/service', 39)
  assert.equal(afterA.status, 'approved', 'A 合入不消耗或替换 B 的批准')
  assert.equal(afterA.approval.candidateCommit, headB)
  assert.equal(scene.releaseStore.getActiveByIssue('github.com/acme-org/service', 39).status, 'created')
  assert.equal(adapter.calls.merge.length, 1)

  // B 合入前重核最新目标（已被 A 推进），干净合并并只关闭 B
  const mergedB = await second.merge(adapter)
  assert.equal(mergedB.merged, true)
  assert.equal(mergedB.record.issueKey, 'github.com/acme-org/service#39')
  assert.equal(mergedB.record.target.head, mergeCommitA, 'B 合入前必须重核到 A 合入后的最新目标')
  assert.equal(scene.issues.get(39).state, 'closed')
  assert.equal(adapter.calls.merge.length, 2)
  assert.notEqual(adapter.calls.merge[0].number, adapter.calls.merge[1].number)
  })

test('MI-2 第一张单合入后推进目标；第二张单与最新目标冲突：暂停且零合入写，批准与工单保留', async t => {
  const scene = await makeScene(t)
  const headA = await commitFile(scene.worktree, 'shared.txt', 'alpha version\n', 'feat: alpha edits shared')
  await scene.passReviewAt()
  const second = await addIssue(scene, t)
  const headB = await commitFile(second.worktree, 'shared.txt', 'beta version\n', 'feat: beta edits shared')
  await second.passReviewAt()
  const releaseA = await scene.deliverFinalPr()
  const releaseB = await second.deliver()
  const adapter = scene.adapterFor()
  const approvedA = await scene.approve(adapter)
  const approvedB = await second.approveNative(headB, adapter)
  assert.equal(approvedA.record.issueKey, 'github.com/acme-org/service#38')
  assert.equal(approvedB.record.issueKey, 'github.com/acme-org/service#39')

  const mergedA = await scene.merge(adapter)
  assert.equal(mergedA.merged, true)
  const targetAfterA = await scene.remoteTargetHead()
  assert.equal(adapter.calls.merge.length, 1)

  const heldB = await second.merge(adapter)
  assert.equal(heldB.merged, false)
  assert.equal(heldB.held, true)
  assert.equal(heldB.reason, 'TARGET_CONFLICT')
  assert.equal(adapter.calls.merge.length, 1, '冲突时 B 不得发起合入写')
  const recordB = scene.finalMergeStore.getActiveByIssue('github.com/acme-org/service', 39)
  assert.equal(recordB.status, 'approved')
  assert.equal(recordB.approval.candidateCommit, headB)
  assert.equal(recordB.holdReason.code, 'TARGET_CONFLICT')
  assert.equal(recordB.target.head, targetAfterA, '冲突前已重核最新目标')
  assert.equal(scene.issues.get(39).state, 'open')
  assert.equal(scene.releaseStore.getActiveByIssue('github.com/acme-org/service', 39).id, releaseB.id)
  assert.equal(scene.releaseStore.getActiveByIssue('github.com/acme-org/service', 38).id, releaseA.id)
})

test('MI-3 两张未关闭工单候选相同时：批准对象有歧义，拒绝且零登记零合入', async t => {
  const scene = await makeScene(t)
  const head = await commitFile(scene.worktree, 'same.js', 'export const same = true\n', 'feat: same candidate')
  await scene.passReviewAt()
  // 第二张单从同一个候选提交开出独立分支，形成合法但同 SHA 的两张未关闭工单
  const second = await addIssue(scene, t, { startAt: head })
  assert.equal(await second.head(), head)
  await second.passReviewAt()
  await scene.deliverFinalPr()
  await second.deliver()
  const adapter = scene.adapterFor()
  await assert.rejects(second.approveNative(head, adapter), error => error.code === 'APPROVAL_CANDIDATE_AMBIGUOUS')
  assert.equal(scene.finalMergeStore.list().length, 0)
  assert.equal(adapter.calls.merge.length, 0)
})
