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
import { startIndependentReview, submitReviewRound } from '../plugin/dsh-ghost-hive/lib/review.js'
import { requestFinalPr, releaseMergeGate } from '../plugin/dsh-ghost-hive/lib/release.js'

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

function makeSpace(worktreePath, overrides = {}) {
  return {
    id: 'space-1',
    name: 'Alpha 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1',
      workspacePath: worktreePath,
      remote: { name: 'origin', url: ORIGIN_URL, host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: TARGET, source: 'local', ref: 'refs/heads/' + TARGET, remote: null },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
    },
    ...overrides,
  }
}

function makeRef(number) {
  return { repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', number }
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
    title: 'T32a single-repo final PR',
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

/**
 * Contract-shaped fixture adapter: create pushes the exact SHA to the bare
 * remote then records the PR; find mimics the paginated GET (state=all,
 * head/base filtered by the caller); read returns the #40 normalized snapshot
 * shape (base/head repo objects included); pushHead updates an existing PR
 * head (never opens a second PR).
 */
function makeAdapter({ remote, registry, failCreate = null, loseCreate = false, lagFirstRead = false, replies = null } = {}) {
  const calls = { create: [], read: [], find: [], pushHead: [] }
  return {
    calls,
    async create(request) {
      calls.create.push(request)
      if (failCreate) throw failCreate
      if (replies?.create?.length) return replies.create.shift()
      if (remote) await git(request.worktreePath, ['push', remote, request.candidateCommit + ':refs/heads/' + request.head])
      const number = 100 + registry.length + 1
      const entry = { number, url: 'https://github.com/acme-org/service/pull/' + number, headRefName: request.head, headSha: request.candidateCommit, baseRefName: request.base, state: 'open' }
      registry.push(entry)
      if (loseCreate) {
        const error = new Error('gh api result unknown (fixture: PR created server-side, receipt lost)')
        error.code = 'PR_CREATE_UNKNOWN'
        error.phase = 'create'
        throw error
      }
      return { number, url: entry.url }
    },
    async read(request) {
      calls.read.push(request)
      if (lagFirstRead && calls.read.length === 1) {
        return { ...snapshotOf({ number: request.number, url: 'https://github.com/acme-org/service/pull/' + request.number, baseRefName: TARGET, headRefName: BRANCH, headSha: '0'.repeat(40), state: 'open' }) }
      }
      if (replies?.read?.length) return replies.read.shift()
      const found = registry.find(item => item.number === request.number) ?? null
      return found ? snapshotOf(found) : null
    },
    async find(request) {
      calls.find.push(request)
      if (replies?.find) return replies.find.shift()
      return registry
        .filter(item => item.headRefName === request.head && item.baseRefName === request.base)
        .map(snapshotOf)
    },
    async pushHead(request) {
      calls.pushHead.push(request)
      if (remote) await git(request.worktreePath, ['push', remote, request.candidateCommit + ':refs/heads/' + request.head])
      for (const item of registry) {
        if (item.headRefName === request.head) item.headSha = request.candidateCommit
      }
    },
  }
}

async function makeScene(t, { spaceOverrides = {}, adapterOptions = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-release-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const remote = path.join(root, 'remote.git')
  await execFileAsync('git', ['init', '--bare', '-b', 'main', remote], { maxBuffer: 8 * 1024 * 1024 })
  const repo = path.join(root, 'checkout')
  fs.mkdirSync(repo)
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'hive@example.test'])
  await git(repo, ['config', 'user.name', 'Hive Test'])
  await commitFile(repo, 'README.md', '# release fixture\n', 'initial')
  await git(repo, ['remote', 'add', 'origin', remote])
  await git(repo, ['push', 'origin', 'main'])
  await git(repo, ['checkout', '-b', 'dev'])
  await commitFile(repo, 'dev.txt', 'dev base\n', 'dev base')
  await git(repo, ['push', 'origin', 'dev'])
  const worktree = path.join(root, 'worktree')
  await git(repo, ['worktree', 'add', '-b', BRANCH, worktree, 'dev'])
  const base = await git(worktree, ['rev-parse', 'HEAD'])
  // 绑定身份面向 https 远端；真实传输经 exec 拦截进裸夹具远端。
  await git(repo, ['remote', 'set-url', 'origin', ORIGIN_URL])
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' }
  const sceneExec = localFetchExec(remote, env)

  const space = makeSpace(repo, spaceOverrides)
  const intake = makeIntake()
  const intakeStore = openIntakeStore(path.join(root, 'state', 'intakes.json'))
  intakeStore.takeOver({
    space,
    ref: makeRef(38),
    issue: { url: intake.url, title: intake.title, state: 'OPEN', labels: intake.labels, bodyExcerpt: '', bodyTruncated: false, updatedAt: null },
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
    source: 'https://github.com/acme-org/service/issues/38',
    title: 'T32a single-repo final PR',
    body: '测试和独立审查通过后只创建一个最终 PR，注明目标、工单、变更、证据和风险；不创建中间集成分支或二次 PR；目标前进冲突时处理冲突并按影响复验。',
  }
  const releaseStore = openReleaseStore(path.join(root, 'state', 'releases.json'))
  const registry = []

  let seq = 100
  const scene = {
    root, remote, repo, worktree, base, space, intake, intakeStore, executionId, executionStore, reviewStore, releaseStore, sessionController, requirements, registry, env, sceneExec,
    async head() { return git(worktree, ['rev-parse', 'HEAD']) },
    async nativeRun(extra = {}) {
      seq += 1
      const head = await this.head()
      return { sessionId: 'session-executor', seq, command: 'node --test', exitCode: 0, cwd: fs.realpathSync(worktree), head, headBefore: head, statusBefore: '', ...extra }
    },
    async passReviewAt(candidateCommit, extra = {}) {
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
    adapterFor(options = {}) {
      return makeAdapter({ remote, registry, ...adapterOptions, ...options })
    },
    async request(extra = {}) {
      const adapter = extra.deliveryAdapter ?? this.adapterFor()
      const result = await requestFinalPr({
        space: extra.space ?? space,
        intake: extra.intake ?? intake,
        intakeStore: extra.intakeStore ?? intakeStore,
        executionStore, reviewStore, releaseStore,
        deliveryAdapter: adapter,
        targetBranch: extra.targetBranch ?? TARGET,
        iterationStore: extra.iterationStore ?? null,
        evidenceGate: extra.evidenceGate ?? null,
        exec: extra.exec ?? sceneExec,
        ...extra.overrides,
      })
      return { ...result, adapter }
    },
    async advanceTarget(file, content, message) {
      const other = path.join(this.root, 'other-' + Math.random().toString(36).slice(2, 8))
      await execFileAsync('git', ['clone', this.remote, other], { maxBuffer: 8 * 1024 * 1024 })
      await git(other, ['config', 'user.email', 'hive@example.test'])
      await git(other, ['config', 'user.name', 'Hive Test'])
      await commitFile(other, file, content, message)
      await git(other, ['push', 'origin', 'main'])
      return { other, head: await git(other, ['rev-parse', 'HEAD']) }
    },
  }
  return scene
}

test('R-PR1 测试与独立审查通过后只创建一个最终 PR，正文含目标/工单/变更/证据/风险（#76 门禁默认放行）', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  const head = await scene.head()
  const review = await scene.passReviewAt(head)
  const adapter = scene.adapterFor()
  const { record, created } = await scene.request({ deliveryAdapter: adapter })
  assert.equal(created, true)
  assert.equal(record.status, 'created')
  assert.equal(record.pullRequest.number, 101)
  assert.equal(record.mergeAuthorized, false)
  assert.equal(record.lastWritePhase, null)
  assert.equal(adapter.calls.create.length, 1)
  const req = adapter.calls.create[0]
  assert.equal(req.base, TARGET)
  assert.equal(req.candidateCommit, head)
  assert.equal(req.head, BRANCH)
  assert.ok(req.worktreePath && req.host === 'github.com' && req.owner === 'acme-org' && req.repo === 'service')
  for (const section of ['## 目标', '## 工单', '## 变更', '## 证据', '## 风险']) {
    assert.ok(req.body.includes(section), 'PR 正文应包含 ' + section)
  }
  assert.ok(req.body.includes('feature.js'))
  assert.ok(req.body.includes('node --test'))
  assert.ok(req.body.includes(review.id))
  assert.equal(record.receipts.at(-1).state, 'confirmed')
  const gate = releaseMergeGate(record)
  assert.equal(gate.allowed, false)
  const again = await scene.request({ deliveryAdapter: adapter })
  assert.equal(again.created, false)
  assert.equal(again.record.id, record.id)
  assert.equal(adapter.calls.create.length, 1)
  assert.equal(scene.releaseStore.list().filter(item => item.status === 'created').length, 1)
})

test('R-PR2 已创建后目标前进无冲突：复用同一 PR（targetAdvanced），不重递', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  const head = await scene.head()
  await scene.passReviewAt(head)
  const adapter = scene.adapterFor()
  const first = await scene.request({ deliveryAdapter: adapter })
  assert.equal(first.created, true)
  await scene.advanceTarget('unrelated.md', 'unrelated\n', 'docs: unrelated advance')
  const second = await scene.request({ deliveryAdapter: adapter })
  assert.equal(second.held, false)
  assert.equal(second.reused, true)
  assert.equal(second.targetAdvanced, true)
  assert.equal(second.record.id, first.record.id)
  assert.equal(adapter.calls.create.length, 1)
})

test('R-PR3 目标前进产生冲突：保持待处理；复验后新候选取代旧登记并直提', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const a = 1\n', 'feat: candidate A')
  const headA = await scene.head()
  await scene.passReviewAt(headA)
  await scene.advanceTarget('feature.js', 'export const a = 2\n', 'feat: conflicting advance')
  const conflicted = await scene.request()
  assert.equal(conflicted.held, true)
  assert.equal(conflicted.reason, 'TARGET_CONFLICT')
  assert.equal(conflicted.record.status, 'pending')
  assert.equal(conflicted.record.holdReason.code, 'TARGET_CONFLICT')
  assert.equal(conflicted.adapter.calls.create.length, 0)
  await git(scene.worktree, ['fetch', scene.remote, 'refs/heads/main:refs/remotes/origin/main'])
  await assert.rejects(execFileAsync('git', ['-C', scene.worktree, 'merge', 'origin/' + TARGET]), error => error.code === 1)
  fs.writeFileSync(path.join(scene.worktree, 'feature.js'), 'export const a = 3\n')
  await git(scene.worktree, ['add', 'feature.js'])
  await git(scene.worktree, ['commit', '-m', 'fix: merge target advance'])
  const headB = await scene.head()
  assert.notEqual(headB, headA)
  await scene.passReviewAt(headB)
  const retried = await scene.request()
  assert.equal(retried.created, true)
  assert.equal(retried.superseded, true)
  assert.notEqual(retried.record.id, conflicted.record.id)
  assert.equal(retried.record.candidate.commit, headB)
  const all = scene.releaseStore.list()
  const stale = all.find(item => item.id === conflicted.record.id)
  assert.equal(stale.status, 'superseded')
  assert.equal(stale.supersededBy, retried.record.id)
  assert.equal(all.filter(item => item.status === 'created' || item.status === 'pending').length, 1)
})

test('R-PR4 回执路径：push 阶段失败同 SHA 重推；create 阶段丢失只读恢复；有号未匹配绝不重递', async t => {
  {
    const scene = await makeScene(t)
    await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
    const head = await scene.head()
    await scene.passReviewAt(head)
    const failPush = new Error('push result uncertain')
    failPush.code = 'PUSH_FAILED'
    failPush.phase = 'push'
    const adapter1 = scene.adapterFor({ failCreate: failPush })
    const first = await scene.request({ deliveryAdapter: adapter1 })
    assert.equal(first.created, false)
    assert.equal(first.record.receipts.at(-1).phase, 'push')
    assert.equal(first.record.lastWritePhase, null, 'push 阶段失败应清除写封条')
    const adapter2 = scene.adapterFor({ replies: { find: [[]] } })
    const second = await scene.request({ deliveryAdapter: adapter2 })
    assert.equal(second.created, true)
    assert.equal(second.record.id, first.record.id)
    assert.equal(adapter2.calls.create.length, 1)
  }
  {
    const scene = await makeScene(t)
    await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
    const head = await scene.head()
    await scene.passReviewAt(head)
    const adapter1 = scene.adapterFor({ loseCreate: true })
    const first = await scene.request({ deliveryAdapter: adapter1 })
    assert.equal(first.held, true)
    assert.equal(first.record.receipts.at(-1).phase, 'create')
    assert.equal(first.record.lastWritePhase, 'create', 'create 阶段未知保留写封条')
    const adapter2 = scene.adapterFor({ replies: { find: [[]] } })
    const waiting = await scene.request({ deliveryAdapter: adapter2 })
    assert.equal(waiting.held, true)
    assert.equal(waiting.reason, 'DELIVERY_UNCERTAIN')
    assert.equal(waiting.adapter.calls.create.length, 0)
    const adapter3 = scene.adapterFor()
    const recovered = await scene.request({ deliveryAdapter: adapter3 })
    assert.equal(recovered.record.status, 'created')
    assert.equal(recovered.record.pullRequest.number, 101)
    assert.equal(recovered.adapter.calls.create.length, 0)
  }
  {
    const scene = await makeScene(t)
    await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
    const head = await scene.head()
    await scene.passReviewAt(head)
    const adapter1 = scene.adapterFor({ lagFirstRead: true })
    const first = await scene.request({ deliveryAdapter: adapter1 })
    assert.equal(first.created, false)
    assert.equal(first.record.receipts.at(-1).state, 'unmatched')
    assert.equal(first.record.receipts.at(-1).prNumber, 101)
    const adapter2 = scene.adapterFor()
    const second = await scene.request({ deliveryAdapter: adapter2 })
    assert.equal(second.record.status, 'created')
    assert.equal(second.record.pullRequest.number, 101)
    assert.equal(adapter2.calls.create.length, 0)
  }
})

test('R-PR5 门禁拒绝与有效历史放行', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  const head = await scene.head()
  await scene.passReviewAt(head)

  await assert.rejects(scene.request({ intake: makeIntake({ number: 99 }) }), error => error.code === 'TRUSTED_INTAKE_REQUIRED')
  fs.writeFileSync(path.join(scene.worktree, 'dirty.txt'), 'not committed\n')
  await assert.rejects(scene.request(), error => error.code === 'WORKTREE_DIRTY')
  fs.rmSync(path.join(scene.worktree, 'dirty.txt'))
  await assert.rejects(scene.request({ space: makeSpace(scene.repo, { multiRepoMode: true }) }), error => error.code === 'SPACE_NOT_SINGLE_REPO')
  await assert.rejects(requestFinalPr({ space: scene.space, intake: scene.intake, intakeStore: scene.intakeStore, executionStore: scene.executionStore, reviewStore: scene.reviewStore, releaseStore: scene.releaseStore, deliveryAdapter: null, targetBranch: TARGET, exec: scene.sceneExec }), error => error.code === 'ADAPTER_REQUIRED')
  await assert.rejects(scene.request({ targetBranch: 'dev' }), error => error.code === 'TARGET_BRANCH_AMBIGUOUS')
  await assert.rejects(scene.request({ targetBranch: '' }), error => error.code === 'TARGET_BRANCH_AMBIGUOUS')
  const unbound = makeSpace(scene.repo)
  delete unbound.repo.devBranch
  await assert.rejects(scene.request({ space: unbound }), error => error.code === 'TARGET_BRANCH_AMBIGUOUS')
  const foreign = makeIntake({ repoKey: 'github.com/other/thing', owner: 'other', repo: 'thing', url: 'https://github.com/other/thing/issues/38' })
  await assert.rejects(scene.request({ intake: foreign }), error => error.code === 'ISSUE_REPO_MISMATCH')
  assert.equal(scene.releaseStore.list().length, 0)

  // 有效历史不挡新独立单：已关闭的第二张接管 + 已停稳的其他执行均不拒绝
  scene.intakeStore.takeOver({
    space: scene.space,
    ref: makeRef(39),
    issue: { url: 'https://github.com/acme-org/service/issues/39', title: 'closed second', state: 'CLOSED', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: null },
    sessionId: 'session-main-1',
    startRequested: false,
  })
  const intake39 = makeIntake({ id: 'intake-39', number: 39, url: 'https://github.com/acme-org/service/issues/39', title: 'closed second' })
  const acquired = scene.executionStore.acquireSeat({ space: scene.space, intake: intake39, slot: { slotId: 'slot-2', status: 'granted', spaceId: scene.space.id, issueKey: intake39.repoKey + '#39' } })
  scene.executionStore.update(acquired.record.id, next => { next.status = 'settled' })
  scene.executionStore.releaseSeat(acquired.record.id, { reason: 'settled' })
  const ok = await scene.request()
  assert.equal(ok.created, true)

  // 多单（未关闭）：另一张未关闭工单存在不构成拒绝理由
  const scene2 = await makeScene(t)
  await commitFile(scene2.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  const head2 = await scene2.head()
  await scene2.passReviewAt(head2)
  scene2.intakeStore.takeOver({
    space: scene2.space,
    ref: makeRef(39),
    issue: { url: 'https://github.com/acme-org/service/issues/39', title: 'open second', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: null },
    sessionId: 'session-main-1',
    startRequested: false,
  })
  const siblingOpen = await scene2.request()
  assert.equal(siblingOpen.created, true)

  // 并行执行登记：同仓其他工单的执行在途也不构成拒绝理由
  const scene3 = await makeScene(t)
  await commitFile(scene3.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  const head3 = await scene3.head()
  await scene3.passReviewAt(head3)
  scene3.executionStore.acquireSeat({ space: scene3.space, intake: makeIntake({ id: 'intake-39', number: 39 }), slot: { slotId: 'slot-2', status: 'granted', spaceId: scene3.space.id, issueKey: 'github.com/acme-org/service#39' } })
  const siblingLane = await scene3.request()
  assert.equal(siblingLane.created, true)
})

test('R-PR6 候选在审查放行后移动：拒绝直提，不复用失效证据', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const a = 1\n', 'feat: candidate A')
  const headA = await scene.head()
  await scene.passReviewAt(headA)
  await commitFile(scene.worktree, 'feature.js', 'export const a = 2\n', 'feat: candidate A amended')
  const headB = await scene.head()
  assert.notEqual(headA, headB)
  await assert.rejects(scene.request(), error => error.code === 'REVIEW_CANDIDATE_MISMATCH')
  assert.equal(scene.releaseStore.list().length, 0)
})

test('R-PR7 登记持久化校验：写封条/pendingUpdate/历史链非法形态全部拒绝', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-release-store-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'releases.json')
  const seed = openReleaseStore(file)
  const intake = makeIntake()
  const record = seed.begin({
    spaceId: 'space-1', intake, executionId: 'exec-1', reviewId: 'review-1',
    worktreePath: '/tmp/wt', branch: BRANCH, baseCommit: 'a'.repeat(40),
    candidate: { commit: 'b'.repeat(40), submittedAt: '2026-12-21T10:00:00.000Z' },
    target: { branch: TARGET, head: 'c'.repeat(40), verifiedAt: '2026-12-21T10:00:01.000Z' },
  })
  assert.equal(record.status, 'pending')

  const mutate = fn => {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    fn(doc)
    fs.writeFileSync(file, JSON.stringify(doc))
  }
  const reopen = () => openReleaseStore(file)

  mutate(doc => { doc.releases[0].mergeAuthorized = true })
  assert.throws(() => reopen(), /merge authority/)
  mutate(doc => { doc.releases[0].mergeAuthorized = false })

  mutate(doc => {
    doc.releases[0].receipts.push({ state: 'confirmed', phase: null, prNumber: 1, prUrl: 'https://example.test/pr/1', head: 'b'.repeat(40), base: 'c'.repeat(40), detail: null, receivedAt: '2026-12-21T10:01:00.000Z' })
    doc.releases[0].status = 'created'
    doc.releases[0].pullRequest = { number: 1, url: 'https://example.test/pr/1', head: 'b'.repeat(40), base: 'c'.repeat(40), createdAt: '2026-12-21T10:01:00.000Z' }
    doc.releases[0].holdReason = null
  })
  const confirmed = reopen()
  assert.equal(confirmed.getById(record.id).status, 'created')

  mutate(doc => { doc.releases[0].receipts.at(-1).head = 'd'.repeat(40) })
  assert.throws(() => reopen(), /created receipt candidate mismatch/)
  mutate(doc => { doc.releases[0].receipts.at(-1).head = 'b'.repeat(40) })

  const updated = confirmed.updateCandidateSamePr(record.id, { candidateCommit: 'e'.repeat(40), base: 'c'.repeat(40) })
  assert.equal(updated.candidateHistory.length, 1)
  assert.equal(updated.pendingUpdate, null)
  mutate(doc => { doc.releases[0].candidateHistory[0].to = 'f'.repeat(40) })
  assert.throws(() => reopen(), /candidate history head/)
  mutate(doc => { doc.releases[0].candidateHistory[0].to = 'e'.repeat(40) })

  // 写封条：待处理登记可标记 create；落到 created 后封条必须已清除
  const store2 = reopen()
  const pending2 = store2.begin({
    spaceId: 'space-1', intake: makeIntake({ number: 40 }), executionId: 'exec-1', reviewId: 'review-1',
    worktreePath: '/tmp/wt', branch: BRANCH, baseCommit: 'a'.repeat(40),
    candidate: { commit: 'b1bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'.slice(0, 40), submittedAt: '2026-12-21T10:00:00.000Z' },
    target: { branch: TARGET, head: 'c'.repeat(40), verifiedAt: '2026-12-21T10:00:01.000Z' },
  })
  const sealed = store2.markWritePhase(pending2.id, 'create')
  assert.equal(sealed.lastWritePhase, 'create')
  const cleared = store2.markWritePhase(pending2.id, null)
  assert.equal(cleared.lastWritePhase, null)
  mutate(doc => { doc.releases.find(item => item.id === record.id).lastWritePhase = 'create' })
  assert.throws(() => reopen(), /write seal on non-pending/)
  mutate(doc => { doc.releases.find(item => item.id === record.id).lastWritePhase = null })

  // pendingUpdate 只能挂 created 且不得等于当前候选
  const withPending = confirmed.markPendingUpdate(record.id, 'f'.repeat(40))
  assert.equal(withPending.pendingUpdate.candidateCommit, 'f'.repeat(40))
  mutate(doc => { doc.releases[0].pendingUpdate.candidateCommit = 'e'.repeat(40) })
  assert.throws(() => reopen(), /pending update no-op/)
})

test('R-PR8 PR 正文随证据构造：六轴、测试、目标前进风险提示', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  const head = await scene.head()
  const review = await scene.passReviewAt(head, { skills: ['simplify-design', 'dsh-doc'] })
  await scene.advanceTarget('unrelated.md', 'unrelated\n', 'docs: advance target')
  const { record, adapter } = await scene.request()
  assert.equal(record.status, 'created')
  const body = adapter.calls.create[0].body
  assert.ok(body.includes('simplify-design, dsh-doc'))
  assert.ok(body.includes('| \`node --test\` | 0 |'))
  assert.ok(body.includes('已前进到'))
  assert.ok(adapter.calls.create[0].title.includes('service#38'))
  assert.ok(review.id)
})

test('R-PR9 已创建后目标冲突：PR 保持原样，保持待处置，不回退不关闭不重递', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  const head = await scene.head()
  await scene.passReviewAt(head)
  const adapter = scene.adapterFor()
  const first = await scene.request({ deliveryAdapter: adapter })
  assert.equal(first.created, true)
  const creates = adapter.calls.create.length
  const pushes = adapter.calls.pushHead.length
  await scene.advanceTarget('feature.js', 'export const ok = "other"\n', 'feat: conflicting advance')
  const conflicted = await scene.request({ deliveryAdapter: adapter })
  assert.equal(conflicted.held, true)
  assert.equal(conflicted.reason, 'TARGET_CONFLICT')
  assert.equal(conflicted.reused, true)
  assert.equal(conflicted.record.status, 'created')
  assert.equal(conflicted.record.pullRequest.number, first.record.pullRequest.number)
  assert.equal(adapter.calls.create.length, creates)
  assert.equal(adapter.calls.pushHead.length, pushes)
})

test('R-PR10 新候选按同 PR 更新：记录待核实候选、读回落定；推送丢失可证时重推；不僵死', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const a = 1\n', 'feat: candidate A')
  const headA = await scene.head()
  await scene.passReviewAt(headA)
  const adapter = scene.adapterFor()
  const first = await scene.request({ deliveryAdapter: adapter })
  assert.equal(first.created, true)
  await scene.advanceTarget('unrelated.md', 'unrelated\n', 'docs: unrelated advance')
  await git(scene.worktree, ['fetch', scene.remote, 'refs/heads/main:refs/remotes/origin/main'])
  await execFileAsync('git', ['-C', scene.worktree, 'merge', 'origin/' + TARGET]).catch(() => {})
  const headB = await scene.head()
  assert.notEqual(headB, headA)
  await scene.passReviewAt(headB)
  const updated = await scene.request({ deliveryAdapter: adapter })
  assert.equal(updated.updated, true)
  assert.equal(updated.record.pullRequest.number, first.record.pullRequest.number)
  assert.equal(updated.record.candidate.commit, headB)
  assert.equal(updated.record.candidateHistory.length, 1)
  assert.equal(updated.record.pendingUpdate, null)
  assert.equal(adapter.calls.create.length, 1)
  assert.equal(adapter.calls.pushHead.length, 1)

  // 推送失败 → 记录待核实候选；重试先只读，不重复推；读回新 SHA 落定
  const scene2 = await makeScene(t)
  await commitFile(scene2.worktree, 'feature.js', 'export const a = 1\n', 'feat: candidate A')
  const s2headA = await scene2.head()
  await scene2.passReviewAt(s2headA)
  const okAdapter = scene2.adapterFor()
  const s2first = await scene2.request({ deliveryAdapter: okAdapter })
  assert.equal(s2first.created, true)
  await scene2.advanceTarget('unrelated.md', 'unrelated\n', 'docs: unrelated advance')
  await git(scene2.worktree, ['fetch', scene2.remote, 'refs/heads/main:refs/remotes/origin/main'])
  await execFileAsync('git', ['-C', scene2.worktree, 'merge', 'origin/' + TARGET]).catch(() => {})
  const s2headB = await scene2.head()
  await scene2.passReviewAt(s2headB)
  const failAdapter = scene2.adapterFor()
  const failPush = new Error('push result uncertain')
  failPush.code = 'PUSH_FAILED'
  failPush.phase = 'push'
  failAdapter.pushHead = async request => {
    failAdapter.calls.pushHead.push(request)
    // 服务端其实已推上（服务端成功、回执丢失），随后回报不确定
    for (const item of scene2.registry) {
      if (item.headRefName === request.head) item.headSha = request.candidateCommit
    }
    throw failPush
  }
  const failed = await scene2.request({ deliveryAdapter: failAdapter })
  assert.equal(failed.held, true)
  assert.equal(failed.reason, 'PUSH_UNCONFIRMED')
  assert.equal(failed.record.pendingUpdate.candidateCommit, s2headB)
  // 重试：先只读；新 SHA 已推上 → 直接落定，不重复推
  const settleAdapter = scene2.adapterFor()
  const settled = await scene2.request({ deliveryAdapter: settleAdapter })
  assert.equal(settled.updated, true)
  assert.equal(settled.record.candidate.commit, s2headB)
  assert.equal(settleAdapter.calls.pushHead.length, 0, '读回落定时不得重复推送')
})

test('R-PR11 远端身份前置核对：远端替换与 pushurl 重定向零 fetch/写拒绝', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  const head = await scene.head()
  await scene.passReviewAt(head)
  await git(scene.worktree, ['remote', 'set-url', 'origin', 'https://github.com/evil-org/other.git'])
  await assert.rejects(scene.request(), error => error.code === 'REMOTE_MISMATCH')
  await git(scene.worktree, ['remote', 'set-url', 'origin', ORIGIN_URL])
  await git(scene.worktree, ['config', 'remote.origin.pushurl', 'https://github.com/evil-org/push-target.git'])
  await assert.rejects(scene.request(), error => error.code === 'PUSH_URL_MISMATCH')
  assert.equal(scene.releaseStore.list().length, 0)
})

test('R-PR12 证据门禁：#76 默认门禁拒绝待复验证据；注入门禁可覆盖', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const ok = true\n', 'feat: candidate')
  const head = await scene.head()
  await scene.passReviewAt(head)
  await assert.rejects(
    scene.request({ evidenceGate: () => ({ usable: false, reason: '审查已标记待复验（remote）' }) }),
    error => error.code === 'EVIDENCE_NOT_USABLE',
  )
  const ok = await scene.request({ evidenceGate: record => ({ usable: record.status === 'passed', reason: 'ok' }) })
  assert.equal(ok.created, true)
  // 默认门禁（不传 evidenceGate）：审查通过且无漂移 → 放行（R-PR1 已覆盖正向）
})

test('R-PR13 创建未知时候选移动：绝不取代重建第二张（写封条只读等待）', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const a = 1\n', 'feat: candidate A')
  const headA = await scene.head()
  await scene.passReviewAt(headA)
  const adapter1 = scene.adapterFor({ loseCreate: true })
  const first = await scene.request({ deliveryAdapter: adapter1 })
  assert.equal(first.held, true)
  assert.equal(first.record.lastWritePhase, 'create')
  // 候选移动 + 新审查通过：仍不得取代重建
  await scene.advanceTarget('unrelated.md', 'unrelated\n', 'docs: unrelated advance')
  await git(scene.worktree, ['fetch', scene.remote, 'refs/heads/main:refs/remotes/origin/main'])
  await execFileAsync('git', ['-C', scene.worktree, 'merge', 'origin/' + TARGET]).catch(() => {})
  const headB = await scene.head()
  assert.notEqual(headB, headA)
  await scene.passReviewAt(headB)
  // 一次调用内：先只读落定原记录（候选 A 的 PR 其实已建），再按同 PR 更新到新候选——不开第二张
  const moved = await scene.request({ deliveryAdapter: scene.adapterFor() })
  assert.equal(moved.updated, true)
  assert.equal(moved.record.id, first.record.id, '不得为移动后的候选新建登记')
  assert.equal(moved.record.candidate.commit, headB)
  assert.equal(moved.adapter.calls.create.length, 0)
  assert.equal(moved.adapter.calls.pushHead.length, 1)
  assert.equal(moved.record.candidateHistory.length, 1)
  assert.equal(scene.releaseStore.list().filter(item => item.status === 'created' || item.status === 'pending').length, 1)
})
