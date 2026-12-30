import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseIssueReference, parseWorkReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openReviewStore } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openAdjudicationStore } from '../../plugin/dsh-ghost-hive/lib/adjudicate-store.js'
import { openReviewPool } from '../../plugin/dsh-ghost-hive/lib/scheduler.js'
import { resubmitForReview } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { adjudicationRepairContext } from '../../plugin/dsh-ghost-hive/lib/adjudicate.js'
import { evaluateIssuePlanContinuation } from '../../plugin/dsh-ghost-hive/lib/supervision/plan-continuation.js'
import {
  openWorkRecordStore,
  executeSyncIssuePlan,
  executeReadIssuePlan,
  recoverWorkRecords,
  parseIssuePlan,
  prepareIssuePlan,
  planSyncWorkKey,
} from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { evaluateStageReadiness } from '../../plugin/dsh-ghost-hive/lib/work-record/delivery-readiness.js'
import {
  openParticipationStore,
  assignPlanParticipants,
  reportParticipantResult,
  reconcileConfirmedParticipantReports,
} from '../../plugin/dsh-ghost-hive/lib/participation.js'

const REF1 = parseIssueReference('acme/example#1')
const REF2 = parseIssueReference('acme/example#2')

function initGitRepo(dir, viewer = 'alice') {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, '.ghswitch'), viewer + '\n')
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env: gitEnv })
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/example.git'], { cwd: dir, env: gitEnv })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, env: gitEnv })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, env: gitEnv })
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n')
  execFileSync('git', ['add', 'README.md', '.ghswitch'], { cwd: dir, env: gitEnv })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env: gitEnv })
  const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, env: gitEnv, encoding: 'utf8' }).trim()
  return { gitEnv, baseCommit }
}

function makeScene({ viewer = 'alice', linkChild = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join265-')))
  const wsDir = path.join(root, 'repo')
  const wtDir = path.join(root, 'wt-1')
  const { gitEnv, baseCommit } = initGitRepo(wsDir, viewer)
  execFileSync('git', ['worktree', 'add', '-b', 'task/1', wtDir, 'HEAD'], { cwd: wsDir, env: gitEnv })
  fs.writeFileSync(path.join(wtDir, '.ghswitch'), viewer + '\n')

  const stateDir = path.join(root, 'state')
  const hive = openHiveStore(path.join(stateDir, 'hive.json'))
  const createdSpace = hive.createSpace({ name: 'join265' })
  hive.bindWorkspace({
    spaceId: createdSpace.id,
    workspace: { id: 'ws-main', title: 'example', path: wsDir },
    repoFacts: {
      gitRoot: wsDir, repoName: 'example',
      remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' },
      devBranch: { name: 'main', source: 'remote', ref: 'refs/remotes/origin/main', remote: 'origin' },
      account: { status: 'verified', login: viewer, host: 'github.com' },
    },
  })
  hive.setManagerSession({ spaceId: createdSpace.id, sessionId: 'main-1' })
  hive.setOwnerSession({ spaceId: createdSpace.id, sessionId: 'owner-1', workspaceId: 'ws-main' })
  const space = hive.getSpace(createdSpace.id)
  const intakeStore = openIntakeStore(path.join(stateDir, 'intake.json'))
  const issue1 = { url: REF1.url, title: '主工单', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' }
  const issue2 = { url: REF2.url, title: '承接子单', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' }
  if (linkChild) {
    const planItems = [
      { key: REF1.key, repoKey: REF1.repoKey, owner: REF1.owner, repo: REF1.repo, number: 1, title: issue1.title, role: 'root', included: true, cancelled: false },
      { key: REF2.key, repoKey: REF2.repoKey, owner: REF2.owner, repo: REF2.repo, number: 2, title: issue2.title, role: 'child', parentKey: REF1.key, iterationKey: REF1.key, included: true, cancelled: false },
    ]
    intakeStore.takeOverPlan({
      space, rootRef: REF1, rootIssue: issue1,
      plan: { version: 1, generatedAt: '2026-12-29T00:00:00Z', items: planItems, truncated: false, ignored: [] },
      included: [{ ref: REF2, issue: issue2, item: planItems[1] }],
      sessionId: 'main-1', startRequested: true,
    })
  } else {
    intakeStore.takeOver({ space, ref: REF1, issue: issue1, sessionId: 'main-1', startRequested: true })
  }

  const execRecord = {
    id: 'exec-rec-1', spaceId: space.id, repoKey: REF1.repoKey, number: 1, issueKey: REF1.key,
    sessionId: 'exec-1', status: 'active', manualGate: null,
    worktreePath: wtDir, branch: 'task/1', baseCommit,
    sessions: [{ sessionId: 'exec-1', workspaceId: 'ws-wt' }],
    seats: [{ id: 'seat-1', status: 'held', sessionId: 'exec-1' }],
    deliveries: [{ id: 'del-1', sessionId: 'exec-1', status: 'observed', endKind: 'completed', at: '2026-12-29T00:00:00Z' }],
  }
  const executionStore = {
    list: () => [structuredClone(execRecord)],
    getById: id => id === execRecord.id ? structuredClone(execRecord) : undefined,
    getByIssue: (repoKey, n) => repoKey === REF1.repoKey && n === 1 ? structuredClone(execRecord) : undefined,
    getBySession: sid => sid === execRecord.sessionId ? structuredClone(execRecord) : undefined,
    hasSession: sid => sid === execRecord.sessionId,
  }
  const workStore = openWorkRecordStore(path.join(stateDir, 'work.json'))
  const participationStore = openParticipationStore(path.join(stateDir, 'part.json'))
  const inboxEvents = new Map()
  const makeLive = (id, cwd) => ({ id, header: { cwd }, snapshotEvents: () => inboxEvents.get(id) ?? [] })
  const sessionsMap = new Map([
    ['main-1', makeLive('main-1', wsDir)],
    ['owner-1', makeLive('owner-1', wsDir)],
    ['exec-1', makeLive('exec-1', wtDir)],
    ['part-a', makeLive('part-a', wsDir)],
    ['part-b', makeLive('part-b', wsDir)],
  ])
  const sessions = { get: id => sessionsMap.get(id) ?? null }
  const sessionController = {
    prompt: async req => {
      const list = inboxEvents.get(req.sessionId) ?? []
      list.push({ type: 'user/message', seq: list.length + 1, data: { source: { rpcId: req.requestId }, content: req.content } })
      inboxEvents.set(req.sessionId, list)
      return { accepted: true, userSeq: list.length }
    },
    readState: async () => ({ ok: true, state: { running: false } }),
    readEvents: async () => ({ ok: true, events: [] }),
    status: () => ({ running: false }),
  }
  const workspaces = [
    { id: 'ws-main', title: 'example', path: wsDir, sessionIds: ['main-1', 'owner-1', 'part-a', 'part-b'] },
    { id: 'ws-wt', title: 'wt-1', path: wtDir, sessionIds: ['exec-1'] },
  ]
  const workspaceRegistry = {
    list: () => workspaces.map(w => ({ ...w, sessionIds: [...w.sessionIds] })),
    get: id => workspaces.find(w => w.id === id) ?? null,
  }
  const workingDirectory = { get: session => session?.header?.cwd ?? null }
  const lookupIntakeByKey = refKey => {
    try {
      const parsed = parseWorkReference(refKey)
      return intakeStore.getTakeover({ repoKey: parsed.repoKey, number: parsed.number }) ?? null
    } catch { return null }
  }

  let nextId = 800
  const commentsByIssue = new Map([[1, []], [2, []]])
  const gh = {
    viewer,
    fail: { viewer: 0, issueApi: 0 },
    commentsFor: num => commentsByIssue.get(num),
    setExternalPlan(ref, plan) {
      const list = commentsByIssue.get(ref.number)
      const prepared = prepareIssuePlan(ref, plan)
      list[0].body = prepared.markdown
    },
    async exec(cmd, args = []) {
      if (cmd !== 'gh') throw Object.assign(new Error('not gh'), { code: 1 })
      if (args[0] === 'api' && args.includes('user')) {
        if (gh.fail.viewer > 0) { gh.fail.viewer -= 1; throw Object.assign(new Error('offline'), { code: 1 }) }
        return { stdout: gh.viewer + '\n' }
      }
      if (args[0] === 'api' && args.includes('PATCH')) {
        const endpoint = String(args.find(v => v.startsWith('repos/')) ?? '')
        const commentId = Number(endpoint.split('/').at(-1))
        const payload = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8'))
        for (const list of commentsByIssue.values()) {
          const hit = list.find(c => Number(c.id) === commentId)
          if (hit) {
            hit.body = payload.body
            return { stdout: JSON.stringify({ id: commentId, html_url: hit.url, user: { login: hit.author }, body: hit.body }) }
          }
        }
        throw Object.assign(new Error('missing'), { code: 4 })
      }
      if (args[0] === 'api') {
        const endpoint = String(args.find(v => v.startsWith('repos/')) ?? '')
        const tail = endpoint.slice('repos/acme/example'.length)
        if (tail === '') return { stdout: JSON.stringify({ full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } }) }
        if (gh.fail.issueApi > 0) { gh.fail.issueApi -= 1; throw Object.assign(new Error('issue offline'), { code: 1 }) }
        const numMatch = /\/issues\/(\d+)/.exec(tail)
        const num = numMatch ? Number(numMatch[1]) : 1
        const list = commentsByIssue.get(num) ?? []
        if (tail.includes('/comments')) {
          return { stdout: JSON.stringify([list.map(c => ({ id: c.id, url: 'https://api.github.com/repos/acme/example/issues/comments/' + c.id, html_url: c.url, user: { login: c.author }, body: c.body, created_at: c.createdAt, updated_at: c.createdAt }))]) }
        }
        return { stdout: JSON.stringify({ number: num, url: 'https://github.com/acme/example/issues/' + num, html_url: 'https://github.com/acme/example/issues/' + num, state: 'open', title: '测试工单', locked: false, body: '原始正文', comments: list.length }) }
      }
      if (args[0] === 'issue' && args[1] === 'comment') {
        const issueArg = args[args.indexOf('comment') + 1]
        const num = issueArg.endsWith('/2') || issueArg === '2' ? 2 : 1
        const body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8')
        const id = nextId++
        const comment = { id, author: gh.viewer, body, createdAt: '2026-12-29T01:00:00Z', url: 'https://github.com/acme/example/issues/' + num + '#issuecomment-' + id }
        commentsByIssue.get(num).push(comment)
        return { stdout: comment.url + '\n' }
      }
      throw new Error('unexpected gh args: ' + args.join(' '))
    },
  }
  const deps = {
    listSpaces: () => hive.listSpaces({ includeArchived: true }),
    workspaceRegistry,
    sessions,
    sessionController,
    intakeStore,
    executionStore,
    workStore,
    participationStore,
    reconcileParticipants: reconcileConfirmedParticipantReports,
    intakeLookup: lookupIntakeByKey,
    workingDirectory,
    exec: gh.exec,
    env: {},
  }
  const agent = (id, cwd) => ({ session: { id, header: { cwd } } })
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true })
  return { root, stateDir, wsDir, wtDir, baseCommit, space, intakeStore, executionStore, execRecord, workStore, participationStore, lookupIntakeByKey, gh, deps, agent, cleanup }
}

function indexById(steps) {
  const map = new Map()
  const walk = nodes => {
    for (const s of nodes ?? []) {
      map.set(s.id, s)
      if (s.children?.length) walk(s.children)
    }
  }
  walk(steps)
  return map
}

test('#258 参与者指派、在线写回与防弱化：完整保留 requirement/stage/blockerKind/responsibility', async () => {
  const s = makeScene()
  try {
    const initial = {
      goal: '跨模块阶段字段保护',
      steps: [
        {
          id: 'S1', title: '核心验证', status: 'in_progress', owner: '主执行者',
          children: [
            { id: 'S1.1', title: 'Android 联调', status: 'pending', requirement: 'required', stage: 'review', responsibility: 'delegated' },
            { id: 'S1.2', title: '真机阻塞项', status: 'blocked', requirement: 'required', stage: 'close', blockerKind: 'objective', responsibility: 'parent', blocker: '真机离线' },
          ],
        },
        { id: 'S2', title: '补充检查', status: 'pending', requirement: 'supplementary', stage: 'acceptance', responsibility: 'self' },
      ],
    }
    const created = await executeSyncIssuePlan({ ...s.deps, reference: REF1.key, action: 'create', plan: initial, agent: s.agent('exec-1', s.wtDir) })
    assert.equal(created.verified, true)

    // 1) assignPlanParticipants must preserve all 4 fields across the entire tree
    const assigned = await assignPlanParticipants({
      ...s.deps,
      reference: REF1.key,
      participants: [{ sessionId: 'part-a', label: 'Android', kind: 'participant', stepIds: ['S1.1', 'S1.2'], apps: ['android'] }],
      agent: s.agent('exec-1', s.wtDir),
    })
    assert.equal(assigned.verified, true)
    const afterAssign = parseIssuePlan(s.gh.commentsFor(1)[0].body, REF1.key)
    const mapAssign = indexById(afterAssign.steps)
    assert.deepEqual(
      { req: mapAssign.get('S1.1').requirement, stage: mapAssign.get('S1.1').stage, bk: mapAssign.get('S1.1').blockerKind, resp: mapAssign.get('S1.1').responsibility },
      { req: 'required', stage: 'review', bk: null, resp: 'delegated' },
    )
    assert.deepEqual(
      { req: mapAssign.get('S1.2').requirement, stage: mapAssign.get('S1.2').stage, bk: mapAssign.get('S1.2').blockerKind, resp: mapAssign.get('S1.2').responsibility },
      { req: 'required', stage: 'close', bk: 'objective', resp: 'parent' },
    )
    assert.deepEqual(
      { req: mapAssign.get('S2').requirement, stage: mapAssign.get('S2').stage, bk: mapAssign.get('S2').blockerKind, resp: mapAssign.get('S2').responsibility },
      { req: 'supplementary', stage: 'acceptance', bk: null, resp: 'self' },
    )

    // 2) Participant attempting to launder objective-blocked step to completed/failed is rejected
    await assert.rejects(
      () => reportParticipantResult({
        ...s.deps, reference: REF1.key, receiptId: 'r-bad-done',
        steps: [{ id: 'S1.2', status: 'completed' }],
        agent: s.agent('part-a', s.wsDir),
      }),
      err => err.code === 'PLAN_UNTESTED_NOT_COMPLETED',
    )
    await assert.rejects(
      () => reportParticipantResult({
        ...s.deps, reference: REF1.key, receiptId: 'r-bad-fail',
        steps: [{ id: 'S1.2', status: 'failed', blocker: '误标失败' }],
        agent: s.agent('part-a', s.wsDir),
      }),
      err => err.code === 'PLAN_OBJECTIVE_NOT_PRODUCT_FAILURE',
    )

    // 3) Online participant report (even passing bogus weakening fields) keeps all 4 fields intact
    const reported = await reportParticipantResult({
      ...s.deps, reference: REF1.key, receiptId: 'r-ok-1',
      steps: [
        { id: 'S1.1', status: 'completed', requirement: 'supplementary', stage: 'close', responsibility: 'self' },
        { id: 'S1.2', status: 'blocked', blocker: '仍在等待真机', blockerKind: 'product' },
      ],
      summary: 'Android 完成，真机仍客观阻塞',
      agent: s.agent('part-a', s.wsDir),
    })
    assert.equal(reported.verified, true)
    const readBack = await executeReadIssuePlan({ ...s.deps, reference: REF1.key, agent: s.agent('exec-1', s.wtDir) })
    const mapRead = indexById(readBack.plan.steps)
    assert.deepEqual(
      { status: mapRead.get('S1.1').status, req: mapRead.get('S1.1').requirement, stage: mapRead.get('S1.1').stage, resp: mapRead.get('S1.1').responsibility },
      { status: 'completed', req: 'required', stage: 'review', resp: 'delegated' },
    )
    assert.deepEqual(
      { status: mapRead.get('S1.2').status, req: mapRead.get('S1.2').requirement, stage: mapRead.get('S1.2').stage, bk: mapRead.get('S1.2').blockerKind, resp: mapRead.get('S1.2').responsibility, blocker: mapRead.get('S1.2').blocker },
      { status: 'blocked', req: 'required', stage: 'close', bk: 'objective', resp: 'parent', blocker: '仍在等待真机' },
    )
    assert.deepEqual(
      { req: mapRead.get('S2').requirement, stage: mapRead.get('S2').stage, resp: mapRead.get('S2').responsibility },
      { req: 'supplementary', stage: 'acceptance', resp: 'self' },
    )
  } finally {
    s.cleanup()
  }
})

test('#258 断网暂存 + 外部并发编辑 + 恢复三方合并：四项字段不丢失且冲突不覆盖远端', async () => {
  const s = makeScene()
  try {
    const initial = {
      goal: '断网合并阶段字段保真',
      steps: [
        { id: 'S1', title: 'Android 回归', status: 'pending', requirement: 'required', stage: 'review', responsibility: 'delegated' },
        { id: 'S2', title: '真机阻塞项', status: 'blocked', requirement: 'required', stage: 'close', blockerKind: 'objective', responsibility: 'parent', blocker: '真机离线' },
        { id: 'S3', title: '外部维护文档', status: 'pending', requirement: 'supplementary', stage: 'acceptance', responsibility: 'self' },
      ],
    }
    const created = await executeSyncIssuePlan({ ...s.deps, reference: REF1.key, action: 'create', plan: initial, agent: s.agent('exec-1', s.wtDir) })
    assert.equal(created.verified, true)
    await assignPlanParticipants({
      ...s.deps, reference: REF1.key,
      participants: [{ sessionId: 'part-a', label: 'Android', kind: 'participant', stepIds: ['S1'], apps: ['android'] }],
      agent: s.agent('exec-1', s.wtDir),
    })
    const liveBeforeOffline = parseIssuePlan(s.gh.commentsFor(1)[0].body, REF1.key)

    // Go offline and stage participant report
    s.gh.fail.viewer = 1
    const deferred = await reportParticipantResult({
      ...s.deps, reference: REF1.key, receiptId: 'r-off-1',
      steps: [{ id: 'S1', status: 'completed' }],
      summary: '离线完成 S1',
      agent: s.agent('part-a', s.wsDir),
    })
    assert.equal(deferred.status, 'deferred')

    // Meanwhile external edit marks unrelated S3 completed while preserving S1/S2
    const remotePlan = structuredClone(liveBeforeOffline)
    remotePlan.steps[2].status = 'completed'
    s.gh.setExternalPlan(REF1, remotePlan)

    // Recover and verify 3-way merge preserves all 4 fields on S1, S2, S3
    const rec = await recoverWorkRecords({ ...s.deps, reference: REF1.key, agent: s.agent('main-1', s.wsDir) })
    assert.equal(rec.results[0].status, 'merged')
    assert.equal(rec.results[0].verified, true)
    assert.equal(rec.results[0].participationReconciliation?.confirmed?.length, 1)
    const merged = parseIssuePlan(s.gh.commentsFor(1)[0].body, REF1.key)
    const mapMerged = indexById(merged.steps)
    assert.deepEqual(
      { status: mapMerged.get('S1').status, req: mapMerged.get('S1').requirement, stage: mapMerged.get('S1').stage, resp: mapMerged.get('S1').responsibility },
      { status: 'completed', req: 'required', stage: 'review', resp: 'delegated' },
    )
    assert.deepEqual(
      { status: mapMerged.get('S2').status, req: mapMerged.get('S2').requirement, stage: mapMerged.get('S2').stage, bk: mapMerged.get('S2').blockerKind, resp: mapMerged.get('S2').responsibility },
      { status: 'blocked', req: 'required', stage: 'close', bk: 'objective', resp: 'parent' },
    )
    assert.deepEqual(
      { status: mapMerged.get('S3').status, req: mapMerged.get('S3').requirement, stage: mapMerged.get('S3').stage, resp: mapMerged.get('S3').responsibility },
      { status: 'completed', req: 'supplementary', stage: 'acceptance', resp: 'self' },
    )
    const stageAfter = evaluateStageReadiness({ workStore: s.workStore, references: [REF1.key], spaceId: s.space.id, stage: 'close', intakeLookup: s.lookupIntakeByKey })
    assert.equal(stageAfter.stages.review.ready, true)
    assert.equal(stageAfter.stages.close.ready, false)
    assert.equal(stageAfter.reworkCount, 0)
    assert.equal(stageAfter.untested[0].blockerKind, 'objective')
    assert.equal(stageAfter.untested[0].responsibility, 'parent')

    // Conflict protection: divergent requirement/blockerKind stays conflict without overwriting remote
    const latestDigest = merged.digest
    const conflictRemote = structuredClone(merged)
    conflictRemote.steps[1].blockerKind = 'product'
    s.gh.setExternalPlan(REF1, conflictRemote)
    const localEdit = structuredClone(merged)
    localEdit.steps[1].blockerKind = null
    localEdit.steps[1].status = 'pending'
    const conflictRes = await executeSyncIssuePlan({
      ...s.deps, reference: REF1.key, action: 'update',
      expectedCommentDigest: latestDigest, basePlan: merged, plan: localEdit,
      agent: s.agent('exec-1', s.wtDir),
    })
    assert.equal(conflictRes.status, 'conflict')
    assert.equal(parseIssuePlan(s.gh.commentsFor(1)[0].body, REF1.key).steps[1].blockerKind, 'product')
  } finally {
    s.cleanup()
  }
})

test('#253 evaluateIssuePlanContinuation 读取计划时完整保留四项字段，客观阻塞仅等待不计失败', () => {
  const s = makeScene()
  try {
    const prepared = prepareIssuePlan(REF1, {
      goal: '续接读取保真',
      steps: [
        { id: 'S1', title: '真机阻塞', status: 'blocked', requirement: 'required', stage: 'review', blockerKind: 'objective', responsibility: 'delegated', blocker: '测试设备离线' },
        { id: 'S2', title: '等待前置', status: 'pending', dependsOn: ['S1'], requirement: 'required', stage: 'merge', responsibility: 'self' },
      ],
    })
    const parsed = parseIssuePlan(prepared.markdown, REF1.key)
    const settledRecord = { ...s.execRecord, status: 'settled', seats: [{ id: 'seat-1', status: 'released', sessionId: 'exec-1', releaseReason: 'settled:completed' }] }
    const waitEval = evaluateIssuePlanContinuation({
      issuePlan: { status: 'unique', plan: parsed, comment: { url: REF1.url, digest: parsed.digest } },
      record: settledRecord,
      intake: { issueState: 'OPEN' },
      evidence: { nativeRunning: false, queueLength: 0 },
    })
    assert.equal(waitEval.action, 'wait')
    assert.equal(waitEval.failedSteps.length, 0)
    assert.equal(waitEval.blockedSteps.length, 1)
    assert.deepEqual(
      {
        requirement: waitEval.blockedSteps[0].requirement,
        stage: waitEval.blockedSteps[0].stage,
        blockerKind: waitEval.blockedSteps[0].blockerKind,
        responsibility: waitEval.blockedSteps[0].responsibility,
      },
      { requirement: 'required', stage: 'review', blockerKind: 'objective', responsibility: 'delegated' },
    )
    assert.deepEqual(
      {
        requirement: waitEval.waitingSteps[0].requirement,
        stage: waitEval.waitingSteps[0].stage,
        responsibility: waitEval.waitingSteps[0].responsibility,
      },
      { requirement: 'required', stage: 'merge', responsibility: 'self' },
    )

    // With an independent ready step, continuation resumes only that step and preserves its fields
    const prepared2 = prepareIssuePlan(REF1, {
      goal: '独立步骤续接',
      steps: [
        { id: 'S1', title: '真机阻塞', status: 'blocked', requirement: 'required', stage: 'close', blockerKind: 'objective', responsibility: 'parent', blocker: '设备离线' },
        { id: 'S2', title: '独立文档', status: 'pending', requirement: 'supplementary', stage: 'review', responsibility: 'self' },
      ],
    })
    const parsed2 = parseIssuePlan(prepared2.markdown, REF1.key)
    const resumeEval = evaluateIssuePlanContinuation({
      issuePlan: { status: 'unique', plan: parsed2, comment: { url: REF1.url, digest: parsed2.digest } },
      record: settledRecord,
      intake: { issueState: 'OPEN' },
      evidence: { nativeRunning: false, queueLength: 0 },
    })
    assert.equal(resumeEval.action, 'resume')
    assert.equal(resumeEval.runnableSteps.length, 1)
    assert.deepEqual(
      {
        id: resumeEval.runnableSteps[0].id,
        requirement: resumeEval.runnableSteps[0].requirement,
        stage: resumeEval.runnableSteps[0].stage,
        responsibility: resumeEval.runnableSteps[0].responsibility,
      },
      { id: 'S2', requirement: 'supplementary', stage: 'review', responsibility: 'self' },
    )
  } finally {
    s.cleanup()
  }
})

test('#272 仲裁后定向修复复审沿用 #265 门禁：客观阻塞暂缓不计失败，解除后 retryDeferred + tick 正常复审', async () => {
  const s = makeScene()
  try {
    const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    const adjStore = openAdjudicationStore(path.join(s.stateDir, 'adjudications.json'))
    const revStore = openReviewStore(path.join(s.stateDir, 'reviews.json'))
    const axes = Object.fromEntries(['requirements', 'scope', 'acceptance-evidence', 'standards', 'duplicate-implementation', 'regression'].map(k => [k, { checked: true, evidence: 'checked' }]))
    const mkFail = (id, summary) => [{ id, category: 'requirement-omission', summary, evidence: 'repro', location: null }]
    const mkTest = (head, exitCode = 1) => [{ command: 'node --test', exitCode, summary: exitCode === 0 ? 'ok' : 'fail', native: { sessionId: 'exec-1', seq: 1, head, cwd: s.wtDir } }]

    // Build stopped review (3 formal failures) + returned adjudication (missed-fix)
    const commitAt = tag => {
      fs.writeFileSync(path.join(s.wtDir, 'round.txt'), tag + '\n')
      execFileSync('git', ['add', 'round.txt'], { cwd: s.wtDir, env: gitEnv })
      execFileSync('git', ['commit', '-m', tag], { cwd: s.wtDir, env: gitEnv })
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: s.wtDir, env: gitEnv, encoding: 'utf8' }).trim()
    }
    let roundCommit = commitAt('round-1')
    const stopped = revStore.start({
      space: s.space, intake: { repoKey: REF1.repoKey, number: 1, spaceId: s.space.id },
      executionId: s.execRecord.id, executorSessionId: 'exec-1',
      worktreePath: s.wtDir, branch: 'task/1', baseCommit: s.baseCommit,
      requirements: { source: REF1.url, title: '主工单', body: '验收' },
      reviewer: { sessionId: 'rev-1', workspacePath: s.wsDir }, candidateCommit: roundCommit,
    })
    for (let round = 1; round <= 3; round++) {
      revStore.recordBriefing(stopped.id, { commit: roundCommit, round, deliveryId: 'b-' + round, sessionId: 'rev-1', outcome: 'accepted' })
      revStore.submitRound(stopped.id, { reviewerSessionId: 'rev-1', axes, findings: mkFail('f-' + round, '遗漏校验'), tests: mkTest(roundCommit, 1) })
      if (round < 3) {
        revStore.recordFixAttempt(stopped.id, { deliveryId: 'fix-' + round, sessionId: 'exec-1', outcome: 'accepted' })
        roundCommit = commitAt('round-' + (round + 1))
        revStore.beginNextRound(stopped.id, { candidateCommit: roundCommit, ownerSessionId: 'exec-1' })
      }
    }
    assert.equal(revStore.getById(stopped.id).status, 'adjudication-required')
    const adj = adjStore.start({ space: s.space, review: revStore.getById(stopped.id), adjudicator: { sessionId: 'arb-1' } })
    adjStore.recordReturnAttempt(adj.id, { deliveryId: 'ret-1', sessionId: 'exec-1', outcome: 'accepted' })
    adjStore.submitConclusion(adj.id, {
      conclusion: 'missed-fix',
      items: [{ round: 3, findingId: 'f-3', summary: '遗漏校验', basis: '仍复现', established: true, requiredInIssue: true, blocking: true }],
      evidence: '独立复现确认漏修',
      delivery: { deliveryId: 'ret-1', outcome: 'accepted', sessionId: 'exec-1' },
    })

    // Commit targeted repair and open successor review (#272)
    fs.writeFileSync(path.join(s.wtDir, 'fix.txt'), 'repair v1\n')
    execFileSync('git', ['add', 'fix.txt'], { cwd: s.wtDir, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'targeted repair'], { cwd: s.wtDir, env: gitEnv })
    const repairCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: s.wtDir, env: gitEnv, encoding: 'utf8' }).trim()

    const successor = revStore.start({
      space: s.space, intake: { repoKey: REF1.repoKey, number: 1, spaceId: s.space.id },
      executionId: s.execRecord.id, executorSessionId: 'exec-1',
      worktreePath: s.wtDir, branch: 'task/1', baseCommit: s.baseCommit,
      requirements: { source: REF1.url, title: '主工单', body: '验收' },
      reviewer: { sessionId: 'rev-2', workspacePath: s.wsDir }, candidateCommit: repairCommit,
      getAdjudicationByReview: id => adjStore.getByReview(id),
    })
    revStore.recordBriefing(successor.id, { commit: repairCommit, round: 1, deliveryId: 'sb-1', sessionId: 'rev-2', outcome: 'accepted' })
    revStore.submitRound(successor.id, { reviewerSessionId: 'rev-2', axes, findings: mkFail('sf-1', '遗漏校验'), tests: mkTest(repairCommit, 1) })
    revStore.recordFixAttempt(successor.id, { deliveryId: 'sfix-1', sessionId: 'exec-1', outcome: 'accepted' })
    const repairCtx = adjudicationRepairContext({ adjudicationStore: adjStore, reviewStore: revStore, review: revStore.getById(successor.id) })
    assert.ok(repairCtx && repairCtx.adjudication.id === adj.id)

    // Seed review-stage objective blocker in workStore
    const syncedBlock = await executeSyncIssuePlan({
      ...s.deps, reference: REF1.key, action: 'create',
      plan: { steps: [{ id: 'R1', title: '复审前环境检查', status: 'blocked', requirement: 'required', stage: 'review', blockerKind: 'objective', blocker: '替身暂离线' }] },
      agent: s.agent('exec-1', s.wtDir),
    })
    assert.equal(syncedBlock.verified, true)

    const pool = openReviewPool({
      filePath: path.join(s.stateDir, 'pool.json'),
      start: async entry => {
        const current = revStore.getById(entry.payload.reviewId)
        const gate = evaluateStageReadiness({ workStore: s.workStore, references: [current.issueKey], spaceId: current.spaceId, stage: 'review', intakeLookup: s.lookupIntakeByKey })
        if (!gate.ready) return { accepted: false, deferred: true, reasonCode: 'REQUIRED_ACCEPTANCE_PENDING', reason: '客观阻塞未解除', detail: { stageReadiness: gate } }
        const next = await resubmitForReview({ reviewStore: revStore, reviewId: current.id, executionStore: s.executionStore, actorSessionId: 'exec-1' })
        return { accepted: true, reviewId: next.record.id, round: next.round }
      },
    })

    // Queue targeted re-review while objective blocker is active -> deferred, zero rounds added, reworkCount=0
    const workKey = 'review:' + REF1.key
    const deferredSub = await pool.submit({ workKey, kind: 're-review', spaceId: s.space.id, payload: { reviewId: successor.id } })
    assert.equal(deferredSub.entry.status, 'queued')
    assert.equal(deferredSub.entry.deferred, true)
    assert.equal(deferredSub.entry.deferReasonCode, 'REQUIRED_ACCEPTANCE_PENDING')
    assert.equal(deferredSub.entry.deferDetail.stageReadiness.reworkCount, 0)
    assert.equal(revStore.getById(successor.id).rounds.length, 1)

    // Unrelated reasonCode filter must NOT clear REQUIRED_ACCEPTANCE_PENDING
    assert.equal(pool.retryDeferred({ workKey, spaceId: s.space.id, reasonCode: 'reviewer-unavailable' }).cleared, 0)

    // Commit repair v2 and lift objective blocker via plan sync -> retryDeferred + tick advances re-review normally
    fs.writeFileSync(path.join(s.wtDir, 'fix.txt'), 'repair v2\n')
    execFileSync('git', ['add', 'fix.txt'], { cwd: s.wtDir, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'targeted repair v2'], { cwd: s.wtDir, env: gitEnv })
    const lifted = await executeSyncIssuePlan({
      ...s.deps, reference: REF1.key, action: 'update',
      expectedCommentDigest: syncedBlock.comment.digest,
      plan: { steps: [{ id: 'R1', title: '复审前环境检查', status: 'completed', requirement: 'required', stage: 'review' }] },
      agent: s.agent('exec-1', s.wtDir),
    })
    assert.equal(lifted.verified, true)
    assert.equal(pool.retryDeferred({ workKey, spaceId: s.space.id, reasonCode: 'REQUIRED_ACCEPTANCE_PENDING' }).cleared, 1)
    const tickRes = await pool.tick()
    assert.deepEqual(tickRes.started, [workKey], JSON.stringify(pool.snapshot()))
    const afterRev = revStore.getById(successor.id)
    assert.equal(afterRev.status, 'in-review')
    assert.equal(afterRev.currentCandidate.round, 2)
  } finally {
    s.cleanup()
  }
})

test('恢复与父子承接：recoverWorkRecords 传入 intakeLookup 后准确核实 delegated/parent 阶段就绪', async () => {
  const s = makeScene({ linkChild: true })
  try {
    // Child issue #2 tracks the required acceptance
    const childPlan = await executeSyncIssuePlan({
      ...s.deps, reference: REF2.key, action: 'create',
      plan: { steps: [{ id: 'C1', title: '真机验证', status: 'completed', requirement: 'required', stage: 'close', responsibility: 'self' }] },
      agent: s.agent('main-1', s.wsDir),
    })
    assert.equal(childPlan.verified, true)

    // Root issue #1 splits C1 to acme/example#2 with responsibility=delegated
    const childShortRef = 'acme/example#2'
    const rootPlan = await executeSyncIssuePlan({
      ...s.deps, reference: REF1.key, action: 'create',
      plan: { steps: [{ id: 'C1', title: '真机验证', status: 'split', link: childShortRef, requirement: 'required', stage: 'close', responsibility: 'delegated' }] },
      agent: s.agent('main-1', s.wsDir),
    })
    assert.equal(rootPlan.verified, true)
    assert.equal(rootPlan.stageReadiness.ready, true, JSON.stringify(rootPlan.stageReadiness.pending))

    // Offline update then recoverWorkRecords with intakeLookup must keep stageReadiness.ready === true
    s.gh.fail.viewer = 1
    const deferred = await executeSyncIssuePlan({
      ...s.deps, reference: REF1.key, action: 'update',
      expectedCommentDigest: rootPlan.comment.digest,
      plan: { steps: [{ id: 'C1', title: '真机验证', status: 'split', link: childShortRef, requirement: 'required', stage: 'close', responsibility: 'delegated' }, { id: 'D1', title: '补充说明', status: 'completed', requirement: 'supplementary' }] },
      agent: s.agent('main-1', s.wsDir),
    })
    assert.equal(deferred.status, 'deferred')
    const rec = await recoverWorkRecords({ ...s.deps, reference: REF1.key, agent: s.agent('main-1', s.wsDir) })
    assert.equal(rec.results[0].status, 'updated')
    assert.equal(rec.results[0].verified, true)
    assert.equal(rec.results[0].stageReadiness.ready, true)
    // Without intakeLookup, delegated split must fail closed
    const withoutLookup = evaluateStageReadiness({ workStore: s.workStore, references: [REF1.key], spaceId: s.space.id, stage: 'close', intakeLookup: null })
    assert.equal(withoutLookup.ready, false)
  } finally {
    s.cleanup()
  }
})
