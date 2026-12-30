import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openWorkRecordStore, executeSyncIssuePlan, recoverWorkRecords, recoverWorkRecordsAutomatically, parseIssuePlan, prepareIssuePlan, planSyncWorkKey, hasUncertainWrite } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { evaluatePlanSyncReadiness } from '../../plugin/dsh-ghost-hive/lib/work-record/delivery-readiness.js'
import { openParticipationStore, assignPlanParticipants, reportParticipantResult, inspectPlanParticipation, reconcileConfirmedParticipantReports } from '../../plugin/dsh-ghost-hive/lib/participation.js'
import { handoverIssueExecution, HandoverError } from '../../plugin/dsh-ghost-hive/lib/handover/handover.js'

const REF = parseIssueReference('acme/example#1')

function makeCrossScene({ viewer = 'alice' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join251-')))
  const wsDir = path.join(root, 'repo')
  const wtDir = path.join(root, 'wt-1')
  fs.mkdirSync(wsDir, { recursive: true })
  fs.writeFileSync(path.join(wsDir, '.ghswitch'), viewer + '\n')
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  execFileSync('git', ['init', '-b', 'main'], { cwd: wsDir, env: gitEnv })
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/example.git'], { cwd: wsDir, env: gitEnv })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: wsDir, env: gitEnv })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: wsDir, env: gitEnv })
  fs.writeFileSync(path.join(wsDir, 'README.md'), 'init\n')
  execFileSync('git', ['add', 'README.md'], { cwd: wsDir, env: gitEnv })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: wsDir, env: gitEnv })
  const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wsDir, env: gitEnv, encoding: 'utf8' }).trim()
  execFileSync('git', ['worktree', 'add', '-b', 'task/1', wtDir, 'HEAD'], { cwd: wsDir, env: gitEnv })
  fs.writeFileSync(path.join(wtDir, '.ghswitch'), viewer + '\n')

  const stateDir = path.join(root, 'state')
  const hive = openHiveStore(path.join(stateDir, 'hive.json'))
  const createdSpace = hive.createSpace({ name: 'join251' })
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
  intakeStore.takeOver({
    space, ref: REF,
    issue: { url: REF.url, title: '交叉集成测试工单', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
    sessionId: 'main-1', startRequested: true,
  })
  const intake = intakeStore.getTakeover(REF)
  const execRecord = {
    id: 'exec-rec-1',
    spaceId: space.id,
    repoKey: REF.repoKey,
    number: REF.number,
    issueKey: REF.key,
    sessionId: 'exec-1',
    status: 'active',
    manualGate: null,
    deliveries: [],
    worktreePath: wtDir,
    branch: 'task/1',
    baseCommit,
    sessions: [{ sessionId: 'exec-1', workspaceId: 'ws-wt' }],
    seats: [{ id: 'seat-1', status: 'held' }],
  }
  const executionStore = {
    list: () => [structuredClone(execRecord)],
    getById: id => id === execRecord.id ? structuredClone(execRecord) : undefined,
    getByIssue: (repoKey, n) => repoKey === REF.repoKey && n === REF.number ? structuredClone(execRecord) : undefined,
    getBySession: sid => sid === execRecord.sessionId ? structuredClone(execRecord) : undefined,
    hasSession: sid => sid === execRecord.sessionId,
  }
  const workStore = openWorkRecordStore(path.join(stateDir, 'work.json'))
  const participationStore = openParticipationStore(path.join(stateDir, 'part.json'))

  const inboxEvents = new Map()
  const makeLive = (id, cwd, extra = {}) => ({
    id,
    header: { cwd, ...extra },
    snapshotEvents: () => inboxEvents.get(id) ?? [],
  })
  const sessionsMap = new Map([
    ['main-1', makeLive('main-1', wsDir)],
    ['owner-1', makeLive('owner-1', wsDir)],
    ['exec-1', makeLive('exec-1', wtDir)],
    ['part-android', makeLive('part-android', wsDir)],
    ['part-ios', makeLive('part-ios', wsDir)],
    ['exec-2', makeLive('exec-2', wtDir)],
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
    { id: 'ws-main', title: 'example', path: wsDir, sessionIds: ['main-1', 'owner-1', 'part-android', 'part-ios'] },
    { id: 'ws-wt', title: 'wt-1', path: wtDir, sessionIds: ['exec-1', 'exec-2'] },
  ]
  const workspaceRegistry = {
    list: () => workspaces.map(w => ({ ...w, sessionIds: [...w.sessionIds] })),
    get: id => workspaces.find(w => w.id === id) ?? null,
  }
  const workingDirectory = { get: session => session?.header?.cwd ?? null }

  let nextId = 500
  let inFlight = 0
  let maxConcurrentWrites = 0
  const gh = {
    viewer,
    comments: [],
    posts: 0,
    patches: 0,
    fail: { viewer: 0, issueApi: 0 },
    patchModes: [],
    onPatch: null,
    body: '原始正文：不得修改。',
    setExternalPlan(plan) {
      const prepared = prepareIssuePlan(REF, plan)
      gh.comments[0].body = prepared.markdown
    },
    async exec(cmd, args = []) {
      if (cmd !== 'gh') throw Object.assign(new Error('no git'), { code: 1 })
      if (args[0] === 'api' && args.includes('user')) {
        if (gh.fail.viewer > 0) { gh.fail.viewer -= 1; throw Object.assign(new Error('offline'), { code: 1 }) }
        return { stdout: gh.viewer + '\n' }
      }
      if (args[0] === 'api' && args.includes('PATCH')) {
        inFlight += 1
        maxConcurrentWrites = Math.max(maxConcurrentWrites, inFlight)
        try {
          const endpoint = String(args.find(v => v.startsWith('repos/')) ?? '')
          const commentId = Number(endpoint.split('/').at(-1))
          const payload = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8'))
          const mode = gh.patchModes.shift() ?? 'normal'
          gh.patches += 1
          if (gh.onPatch) await gh.onPatch(gh.patches)
          const hit = gh.comments.find(c => Number(c.id) === commentId)
          if (!hit) throw Object.assign(new Error('missing'), { code: 4 })
          if (mode === 'throw-before-update') throw Object.assign(new Error('conn reset'), { code: 1 })
          hit.body = payload.body
          if (mode === 'drop-receipt-read-fail') {
            gh.fail.issueApi += 1
            throw Object.assign(new Error('timeout after patch'), { code: 1 })
          }
          return { stdout: JSON.stringify({ id: commentId, html_url: hit.url, user: { login: hit.author }, body: hit.body }) }
        } finally {
          inFlight -= 1
        }
      }
      if (args[0] === 'api') {
        const endpoint = String(args.find(v => v.startsWith('repos/')) ?? '')
        const tail = endpoint.slice('repos/acme/example'.length)
        if (tail === '') return { stdout: JSON.stringify({ full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } }) }
        if (gh.fail.issueApi > 0) { gh.fail.issueApi -= 1; throw Object.assign(new Error('issue offline'), { code: 1 }) }
        if (tail.includes('/comments')) {
          return { stdout: JSON.stringify([gh.comments.map(c => ({ id: c.id, url: 'https://api.github.com/repos/acme/example/issues/comments/' + c.id, html_url: c.url, user: { login: c.author }, body: c.body, created_at: c.createdAt, updated_at: c.createdAt }))]) }
        }
        return { stdout: JSON.stringify({ number: 1, url: 'https://api.github.com/repos/acme/example/issues/1', html_url: 'https://github.com/acme/example/issues/1', state: 'open', title: '测试工单', locked: false, body: gh.body, comments: gh.comments.length }) }
      }
      if (args[0] === 'issue' && args[1] === 'comment') {
        const body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8')
        const id = nextId++
        gh.posts += 1
        const comment = { id, author: gh.viewer, body, createdAt: '2026-12-29T01:00:00Z', url: 'https://github.com/acme/example/issues/1#issuecomment-' + id }
        gh.comments.push(comment)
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
    workingDirectory,
    exec: gh.exec,
    env: {},
  }
  const agent = (id, cwd) => ({ session: { id, header: { cwd } } })
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true })
  const reopenStores = () => ({
    workStore: openWorkRecordStore(path.join(stateDir, 'work.json')),
    participationStore: openParticipationStore(path.join(stateDir, 'part.json')),
  })
  return { stateDir, deps, gh, hive, space, intake, intakeStore, executionStore, execRecord, workStore, participationStore, sessionController, workspaceRegistry, wtDir, wsDir, agent, cleanup, reopenStores, getMaxConcurrentWrites: () => maxConcurrentWrites }
}

const INITIAL_PLAN = {
  goal: '交叉集成验证',
  steps: [
    {
      id: 'S1', title: '多端联调', status: 'in_progress', owner: '主执行者',
      children: [
        { id: 'S1.1', title: 'Android 验证', status: 'pending' },
        { id: 'S1.2', title: 'iOS 验证', status: 'pending' },
      ],
    },
    { id: 'S2', title: '主责收尾检查', status: 'pending', owner: '主执行者' },
  ],
}

test('参与者写计划与主责共锁：并发写入串行化且不互相覆盖，workStore 基线同步刷新', async () => {
  const s = makeCrossScene()
  try {
    const created = await executeSyncIssuePlan({ ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key, action: 'create', plan: INITIAL_PLAN })
    assert.equal(created.status, 'created')

    const assigned = await assignPlanParticipants({
      ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key,
      participants: [{ sessionId: 'part-android', label: 'Android验证员', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
    })
    assert.equal(assigned.status, 'assigned')
    const afterAssign = s.workStore.get(REF.key, planSyncWorkKey(s.space.id, REF.key))
    assert.equal(afterAssign.status, 'verified')
    assert.equal(afterAssign.baseline.plan.steps[0].children[0].owner, 'Android验证员（参与）')

    s.gh.onPatch = async () => { await new Promise(r => setTimeout(r, 25)) }
    const leadPlan = structuredClone(afterAssign.baseline.plan)
    leadPlan.steps[1].status = 'in_progress'
    const [pRes, lRes] = await Promise.all([
      reportParticipantResult({
        ...s.deps, agent: s.agent('part-android', s.wsDir), reference: REF.key,
        assignmentId: assigned.assignments[0].assignmentId, receiptId: 'lock-p1',
        steps: [{ id: 'S1.1', status: 'completed' }],
      }),
      executeSyncIssuePlan({
        ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key, action: 'update',
        expectedCommentDigest: afterAssign.baseline.comment.digest,
        basePlan: afterAssign.baseline.plan,
        plan: leadPlan,
      }),
    ])
    assert.equal(s.getMaxConcurrentWrites(), 1)
    assert.equal(pRes.status, 'reported')
    assert.equal(lRes.verified, true)

    const live = parseIssuePlan(s.gh.comments[0].body, REF.key)
    assert.equal(live.steps[0].children[0].status, 'completed')
    assert.equal(live.steps[0].children[0].owner, 'Android验证员（参与）')
    assert.equal(live.steps[1].status, 'in_progress')
    assert.equal(s.gh.comments.length, 1)
    const latestLedger = s.workStore.get(REF.key, planSyncWorkKey(s.space.id, REF.key))
    assert.equal(latestLedger.status, 'verified')
    assert.equal(latestLedger.baseline.plan.steps[0].children[0].status, 'completed')
    assert.equal(latestLedger.baseline.plan.steps[1].status, 'in_progress')
  } finally { s.cleanup() }
})

test('参与者断网回报暂存待同步并阻断交接；外部编辑其他步骤后恢复三方合并不丢双方结果', async () => {
  const s = makeCrossScene()
  try {
    await executeSyncIssuePlan({ ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key, action: 'create', plan: INITIAL_PLAN })
    const assigned = await assignPlanParticipants({
      ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key,
      participants: [{ sessionId: 'part-android', label: 'Android验证员', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
    })
    assert.equal(assigned.status, 'assigned')

    // Go offline when participant reports S1.1 completed
    s.gh.fail.viewer = 1
    const deferred = await reportParticipantResult({
      ...s.deps, agent: s.agent('part-android', s.wsDir), reference: REF.key,
      assignmentId: assigned.assignments[0].assignmentId, receiptId: 'off-p1',
      steps: [{ id: 'S1.1', status: 'completed' }],
    })
    assert.equal(deferred.status, 'deferred')
    assert.equal(deferred.verified, false)
    assert.equal(deferred.wrote, false)

    // Handover must check pending sync and refuse while deferred
    assert.equal(evaluatePlanSyncReadiness({ workStore: s.workStore, references: [REF.key], spaceId: s.space.id }).ready, false)
    await assert.rejects(() => handoverIssueExecution({
      space: s.space, intake: s.intake, intakeStore: s.intakeStore, executionStore: s.executionStore,
      workStore: s.workStore, sessionController: s.sessionController, workspaceRegistry: s.workspaceRegistry,
      targetSessionId: 'exec-2', kind: 'user-designated',
    }), e => e instanceof HandoverError && e.code === 'HANDOVER_SYNC_REQUIRED')
    assert.equal(s.executionStore.getByIssue(REF.repoKey, REF.number).sessionId, 'exec-1')

    // External human/agent updates S1.2 (iOS) while participant is deferred
    const remotePlan = parseIssuePlan(s.gh.comments[0].body, REF.key)
    remotePlan.steps[0].children[1].status = 'completed'
    s.gh.setExternalPlan(remotePlan)

    // Recovery merges participant offline result (S1.1) and external edit (S1.2)
    const confirmedEvents = []
    const recovered = await recoverWorkRecords({
      ...s.deps,
      agent: s.agent('exec-1', s.wtDir),
      reference: REF.key,
      reconcileParticipants: reconcileConfirmedParticipantReports,
      onParticipationConfirmed: event => { confirmedEvents.push(event) },
    })
    assert.equal(recovered.summary.verified, 1)
    assert.equal(s.gh.comments.length, 1)
    const merged = parseIssuePlan(s.gh.comments[0].body, REF.key)
    assert.equal(merged.steps[0].children[0].status, 'completed')
    assert.equal(merged.steps[0].children[0].owner, 'Android验证员（参与）')
    assert.equal(merged.steps[0].children[1].status, 'completed')
    assert.equal(merged.steps[0].status, 'completed')
    assert.equal(evaluatePlanSyncReadiness({ workStore: s.workStore, references: [REF.key], spaceId: s.space.id }).ready, true)

    // Verified recovery must backfill participationStore and clear pending receipts
    const aid = assigned.assignments[0].assignmentId
    const partAfter = s.participationStore.getIssue(REF.key).assignments.find(a => a.assignmentId === aid)
    assert.equal(partAfter.status, 'reported')
    assert.equal(partAfter.lastReport?.receiptId, 'off-p1')
    assert.deepEqual(partAfter.lastReport?.steps, [{ id: 'S1.1', status: 'completed' }])
    assert.ok(partAfter.receipts?.['off-p1']?.payloadDigest)
    assert.equal(s.workStore.get(REF.key, planSyncWorkKey(s.space.id, REF.key)).pendingParticipantReports, undefined)
    assert.equal(confirmedEvents.length, 1)
    assert.deepEqual(confirmedEvents[0].assignmentIds, [aid])

    const inspected = await inspectPlanParticipation({ ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key })
    assert.equal(inspected.allAssignedStepsReported, true)
    assert.deepEqual(inspected.missingResults, [])

    // Participant replaying the same receiptId after recovery is idempotent (0 extra PATCH/callback)
    const patchesAfter = s.gh.patches
    const replay = await reportParticipantResult({
      ...s.deps, agent: s.agent('part-android', s.wsDir), reference: REF.key,
      assignmentId: aid, receiptId: 'off-p1', steps: [{ id: 'S1.1', status: 'completed' }],
      onParticipationConfirmed: event => { confirmedEvents.push(event) },
    })
    assert.equal(replay.status, 'unchanged')
    assert.equal(replay.duplicate, true)
    assert.equal(replay.wrote, false)
    assert.equal(s.gh.patches, patchesAfter)
    assert.equal(confirmedEvents.length, 1)
  } finally { s.cleanup() }
})

test('后续 PATCH 丢回执不被旧 receipt 掩盖：阻断覆盖写入与交接，外部并发变更转为 conflict', async () => {
  const s = makeCrossScene()
  try {
    await executeSyncIssuePlan({ ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key, action: 'create', plan: INITIAL_PLAN })
    const assigned = await assignPlanParticipants({
      ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key,
      participants: [{ sessionId: 'part-android', label: 'Android验证员', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
    })
    assert.equal(assigned.status, 'assigned')
    const before = s.workStore.get(REF.key, planSyncWorkKey(s.space.id, REF.key))
    assert.ok(before.receipt)

    // Drop PATCH receipt and fail immediate readback
    s.gh.patchModes.push('drop-receipt-read-fail')
    const dropped = await reportParticipantResult({
      ...s.deps, agent: s.agent('part-android', s.wsDir), reference: REF.key,
      assignmentId: assigned.assignments[0].assignmentId, receiptId: 'drop-p1',
      steps: [{ id: 'S1.1', status: 'completed' }],
    })
    assert.equal(dropped.status, 'unverified')
    const mid = s.workStore.get(REF.key, planSyncWorkKey(s.space.id, REF.key))
    assert.equal(hasUncertainWrite(mid), true)
    assert.equal(evaluatePlanSyncReadiness({ workStore: s.workStore, references: [REF.key], spaceId: s.space.id }).ready, false)

    // Participant / lead cannot blindly overwrite while receipt is unconfirmed
    const patchesBefore = s.gh.patches
    const blockedAssign = await assignPlanParticipants({
      ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key,
      participants: [{ sessionId: 'part-ios', label: 'iOS验证员', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] }],
    })
    assert.equal(blockedAssign.status, 'unverified')
    assert.equal(s.gh.patches, patchesBefore)

    // Handover must block on unverified participant write
    await assert.rejects(() => handoverIssueExecution({
      space: s.space, intake: s.intake, intakeStore: s.intakeStore, executionStore: s.executionStore,
      workStore: s.workStore, sessionController: s.sessionController, workspaceRegistry: s.workspaceRegistry,
      targetSessionId: 'exec-2', kind: 'user-designated',
    }), e => e instanceof HandoverError && e.code === 'HANDOVER_SYNC_REQUIRED')

    // Case A: remote was additionally changed during unknown receipt -> must become conflict, not overwrite
    const remoteDuring = parseIssuePlan(s.gh.comments[0].body, REF.key)
    remoteDuring.steps[0].children[1].status = 'blocked'
    remoteDuring.steps[0].children[1].blocker = '等待证书'
    s.gh.setExternalPlan(remoteDuring)

    const rec = await recoverWorkRecords({ ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key })
    assert.equal(rec.results[0].status, 'conflict')
    assert.equal(s.gh.patches, patchesBefore)
    assert.equal(s.workStore.get(REF.key, planSyncWorkKey(s.space.id, REF.key)).status, 'needs-decision')
    const liveAfter = parseIssuePlan(s.gh.comments[0].body, REF.key)
    assert.equal(liveAfter.steps[0].children[0].status, 'completed')
    assert.equal(liveAfter.steps[0].children[1].status, 'blocked')
    // On conflict, participant assignment must NOT be falsely marked reported
    const aid = assigned.assignments[0].assignmentId
    const partAfterConflict = s.participationStore.getIssue(REF.key).assignments.find(a => a.assignmentId === aid)
    assert.equal(partAfterConflict.status, 'assigned')
    assert.equal(partAfterConflict.lastReport, null)
  } finally { s.cleanup() }
})

test('多个离线回报（含临时协助）重启后由自动恢复读回并全部回填，离线重复幂等与冲突保护', async () => {
  const s = makeCrossScene()
  try {
    const planWithHelper = {
      goal: '多端+协助离线恢复',
      steps: [
        {
          id: 'S1', title: '多端联调', status: 'in_progress', owner: '主执行者',
          children: [
            { id: 'S1.1', title: 'Android 验证', status: 'pending' },
            { id: 'S1.2', title: 'iOS 验证', status: 'pending' },
            { id: 'S1.3', title: '日志汇总', status: 'pending' },
          ],
        },
        { id: 'S2', title: '外部独立步骤', status: 'pending', owner: '主执行者' },
      ],
    }
    await executeSyncIssuePlan({ ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key, action: 'create', plan: planWithHelper })
    const assigned = await assignPlanParticipants({
      ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key,
      participants: [
        { sessionId: 'part-android', label: 'Android验证员', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
        { sessionId: 'part-ios', label: 'iOS验证员', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
        { label: '临时日志助手', kind: 'temporary_helper', stepIds: ['S1.3'], apps: ['web'] },
      ],
    })
    const aAndroid = assigned.assignments.find(a => a.label === 'Android验证员')
    const aIos = assigned.assignments.find(a => a.label === 'iOS验证员')
    const aHelper = assigned.assignments.find(a => a.kind === 'temporary_helper')

    // All three report offline
    s.gh.fail.viewer = 3
    const rA = await reportParticipantResult({ ...s.deps, agent: s.agent('part-android', s.wsDir), reference: REF.key, assignmentId: aAndroid.assignmentId, receiptId: 'multi-a', summary: 'Android OK', steps: [{ id: 'S1.1', status: 'completed' }] })
    const rI = await reportParticipantResult({ ...s.deps, agent: s.agent('part-ios', s.wsDir), reference: REF.key, assignmentId: aIos.assignmentId, receiptId: 'multi-i', summary: 'iOS blocked', steps: [{ id: 'S1.2', status: 'blocked', blocker: '证书待续' }] })
    const rH = await reportParticipantResult({ ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key, assignmentId: aHelper.assignmentId, receiptId: 'multi-h', summary: '日志已汇总', steps: [{ id: 'S1.3', status: 'completed' }] })
    assert.equal(rA.status, 'deferred')
    assert.equal(rI.status, 'deferred')
    assert.equal(rH.status, 'deferred')

    // Offline duplicate retry is idempotent; conflicting payload rejects
    const dup = await reportParticipantResult({ ...s.deps, agent: s.agent('part-android', s.wsDir), reference: REF.key, assignmentId: aAndroid.assignmentId, receiptId: 'multi-a', summary: 'Android OK', steps: [{ id: 'S1.1', status: 'completed' }] })
    assert.equal(dup.status, 'deferred')
    assert.equal(dup.duplicate, true)
    await assert.rejects(() => reportParticipantResult({ ...s.deps, agent: s.agent('part-android', s.wsDir), reference: REF.key, assignmentId: aAndroid.assignmentId, receiptId: 'multi-a', summary: '不同内容', steps: [{ id: 'S1.1', status: 'completed' }] }), e => e.code === 'RECEIPT_CONFLICT')

    // External edit on unrelated step S2
    const remotePlan = parseIssuePlan(s.gh.comments[0].body, REF.key)
    remotePlan.steps[1].status = 'completed'
    s.gh.setExternalPlan(remotePlan)

    // Simulate process restart by reopening both durable stores from disk
    const reopened = s.reopenStores()
    assert.equal(reopened.workStore.get(REF.key, planSyncWorkKey(s.space.id, REF.key)).pendingParticipantReports.length, 3)
    const confirmedEvents = []
    const auto = await recoverWorkRecordsAutomatically({
      ...s.deps,
      workStore: reopened.workStore,
      participationStore: reopened.participationStore,
      reconcileParticipants: reconcileConfirmedParticipantReports,
      onParticipationConfirmed: event => { confirmedEvents.push(event) },
    })
    assert.equal(auto.summary.verified, 1)
    assert.equal(s.gh.comments.length, 1)
    const merged = parseIssuePlan(s.gh.comments[0].body, REF.key)
    assert.equal(merged.steps[0].children[0].status, 'completed')
    assert.equal(merged.steps[0].children[1].status, 'blocked')
    assert.equal(merged.steps[0].children[1].blocker, '证书待续')
    assert.equal(merged.steps[0].children[2].status, 'completed')
    assert.equal(merged.steps[1].status, 'completed')

    const saved = reopened.participationStore.getIssue(REF.key).assignments
    for (const [id, recId] of [[aAndroid.assignmentId, 'multi-a'], [aIos.assignmentId, 'multi-i'], [aHelper.assignmentId, 'multi-h']]) {
      const a = saved.find(item => item.assignmentId === id)
      assert.equal(a.status, 'reported')
      assert.equal(a.lastReport?.receiptId, recId)
      assert.ok(a.receipts?.[recId])
    }
    assert.equal(confirmedEvents.length, 1)
    assert.deepEqual(confirmedEvents[0].assignmentIds.sort(), [aAndroid.assignmentId, aIos.assignmentId, aHelper.assignmentId].sort())
    assert.equal(reopened.workStore.get(REF.key, planSyncWorkKey(s.space.id, REF.key)).pendingParticipantReports, undefined)
    const inspected = await inspectPlanParticipation({ ...s.deps, workStore: reopened.workStore, participationStore: reopened.participationStore, agent: s.agent('exec-1', s.wtDir), reference: REF.key })
    assert.equal(inspected.allAssignedStepsReported, true)
    assert.deepEqual(inspected.missingResults, [])
  } finally { s.cleanup() }
})

test('PATCH 丢回执重启后自动恢复零重复写入回填；落库中断可在 verified 后自愈', async () => {
  const s = makeCrossScene()
  try {
    await executeSyncIssuePlan({ ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key, action: 'create', plan: INITIAL_PLAN })
    const assigned = await assignPlanParticipants({
      ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key,
      participants: [{ sessionId: 'part-android', label: 'Android验证员', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
    })
    const aid = assigned.assignments[0].assignmentId
    s.gh.patchModes.push('drop-receipt-read-fail')
    const dropped = await reportParticipantResult({
      ...s.deps, agent: s.agent('part-android', s.wsDir), reference: REF.key,
      assignmentId: aid, receiptId: 'lost-r1', summary: 'Android OK', steps: [{ id: 'S1.1', status: 'completed' }],
    })
    assert.equal(dropped.status, 'unverified')
    const patchesBefore = s.gh.patches

    // Simulate restart AND fail participationStore.saveIssue once to exercise crash-window healing
    const reopened = s.reopenStores()
    const prePart = reopened.participationStore.getIssue(REF.key).assignments.find(a => a.assignmentId === aid)
    assert.equal(prePart.status, 'assigned')
    assert.equal(reopened.workStore.get(REF.key, planSyncWorkKey(s.space.id, REF.key)).pendingParticipantReports.length, 1)

    let failOnce = true
    const flakyParticipationStore = {
      getIssue: key => reopened.participationStore.getIssue(key),
      hasSession: id => reopened.participationStore.hasSession(id),
      saveIssue: entry => {
        if (failOnce) { failOnce = false; throw new Error('simulated crash before participation save') }
        return reopened.participationStore.saveIssue(entry)
      },
    }
    const confirmedEvents = []
    const rec1 = await recoverWorkRecordsAutomatically({
      ...s.deps,
      workStore: reopened.workStore,
      participationStore: flakyParticipationStore,
      onParticipationConfirmed: event => { confirmedEvents.push(event) },
    })
    assert.equal(rec1.summary.verified, 1)
    assert.equal(s.gh.patches, patchesBefore)
    assert.equal(confirmedEvents.length, 0)
    assert.equal(reopened.workStore.get(REF.key, planSyncWorkKey(s.space.id, REF.key)).status, 'verified')
    assert.equal(reopened.workStore.get(REF.key, planSyncWorkKey(s.space.id, REF.key)).pendingParticipantReports.length, 1)

    // Second recovery tick heals verified record with 0 extra GitHub writes
    const patchesAfterRec1 = s.gh.patches
    const rec2 = await recoverWorkRecordsAutomatically({
      ...s.deps,
      workStore: reopened.workStore,
      participationStore: reopened.participationStore,
      onParticipationConfirmed: event => { confirmedEvents.push(event) },
    })
    assert.equal(rec2.summary.verified, 1)
    assert.equal(s.gh.patches, patchesAfterRec1)
    assert.equal(confirmedEvents.length, 1)
    assert.deepEqual(confirmedEvents[0].assignmentIds, [aid])
    const finalPart = reopened.participationStore.getIssue(REF.key).assignments.find(a => a.assignmentId === aid)
    assert.equal(finalPart.status, 'reported')
    assert.equal(finalPart.lastReport?.receiptId, 'lost-r1')
    assert.equal(reopened.workStore.get(REF.key, planSyncWorkKey(s.space.id, REF.key)).pendingParticipantReports, undefined)
  } finally { s.cleanup() }
})

test('取消、换人、回执冲突、步骤或负责人不一致时拒绝误回填与误释放回调', async () => {
  const s = makeCrossScene()
  try {
    await executeSyncIssuePlan({ ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key, action: 'create', plan: INITIAL_PLAN })
    const assigned = await assignPlanParticipants({
      ...s.deps, agent: s.agent('exec-1', s.wtDir), reference: REF.key,
      participants: [
        { sessionId: 'part-android', label: 'Android验证员', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
        { sessionId: 'part-ios', label: 'iOS验证员', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
      ],
    })
    const aAndroid = assigned.assignments.find(a => a.label === 'Android验证员')
    const aIos = assigned.assignments.find(a => a.label === 'iOS验证员')

    // Both report offline
    s.gh.fail.viewer = 2
    await reportParticipantResult({ ...s.deps, agent: s.agent('part-android', s.wsDir), reference: REF.key, assignmentId: aAndroid.assignmentId, receiptId: 'guard-a', steps: [{ id: 'S1.1', status: 'completed' }] })
    await reportParticipantResult({ ...s.deps, agent: s.agent('part-ios', s.wsDir), reference: REF.key, assignmentId: aIos.assignmentId, receiptId: 'guard-i', steps: [{ id: 'S1.2', status: 'completed' }] })

    // Mutate live assignments before recovery: cancel Android, reassign iOS session
    const issueRec = s.participationStore.getIssue(REF.key)
    issueRec.assignments.find(a => a.assignmentId === aAndroid.assignmentId).status = 'cancelled'
    issueRec.assignments.find(a => a.assignmentId === aIos.assignmentId).sessionId = 'part-ios-replacement'
    s.participationStore.saveIssue(issueRec)

    const confirmedEvents = []
    const rec = await recoverWorkRecordsAutomatically({
      ...s.deps,
      reconcileParticipants: reconcileConfirmedParticipantReports,
      onParticipationConfirmed: event => { confirmedEvents.push(event) },
    })
    assert.equal(rec.summary.verified, 1)
    assert.equal(confirmedEvents.length, 0)
    const reasons = rec.results[0].participationReconciliation.rejected.map(item => item.reason).sort()
    assert.deepEqual(reasons, ['assignment-cancelled', 'assignment-session-mismatch'])
    const after = s.participationStore.getIssue(REF.key).assignments
    assert.equal(after.find(a => a.assignmentId === aAndroid.assignmentId).lastReport, null)
    assert.equal(after.find(a => a.assignmentId === aIos.assignmentId).status, 'assigned')
    assert.equal(after.find(a => a.assignmentId === aIos.assignmentId).lastReport, null)
    assert.equal(s.workStore.get(REF.key, planSyncWorkKey(s.space.id, REF.key)).pendingParticipantReports, undefined)

    // Also directly verify payload-digest-mismatch, owner-mismatch, step-mismatch and receipt-conflict guards
    const fakePlan = parseIssuePlan(s.gh.comments[0].body, REF.key)
    const baseIssue = s.participationStore.getIssue(REF.key)
    const target = baseIssue.assignments.find(a => a.assignmentId === aIos.assignmentId)
    target.status = 'assigned'
    target.sessionId = 'part-ios'
    target.receipts = { 'guard-i': { payloadDigest: 'different-digest', comment: null, reportedAt: '2026-12-29T00:00:00Z' } }
    s.participationStore.saveIssue(baseIssue)
    const makeDigest = entry => createHash('sha256').update(JSON.stringify({ assignmentId: entry.assignmentId, steps: entry.steps, summary: entry.summary, evidence: entry.evidence })).digest('hex')
    const baseEntry = {
      assignmentId: aIos.assignmentId, spaceId: s.space.id, issueKey: REF.key, kind: 'participant',
      sessionId: 'part-ios', reportedBySessionId: 'part-ios', reportedByKind: 'participant',
      receiptId: 'guard-i', steps: [{ id: 'S1.2', status: 'completed' }],
      summary: '', evidence: [], expectedOwners: { 'S1.2': 'iOS验证员（参与）' }, reportedAt: '2026-12-29T00:00:00Z',
    }
    const validDigest = makeDigest(baseEntry)
    const digestMismatchRes = await reconcileConfirmedParticipantReports({
      participationStore: s.participationStore, ref: REF, spaceId: s.space.id,
      pendingReports: [{ ...baseEntry, payloadDigest: 'mismatch' }], comment: { digest: 'abc', url: REF.url }, plan: fakePlan,
      onParticipationConfirmed: event => { confirmedEvents.push(event) },
    })
    assert.equal(digestMismatchRes.confirmed.length, 0)
    assert.equal(digestMismatchRes.rejected[0].reason, 'payload-digest-mismatch')

    const ownerMismatchRes = await reconcileConfirmedParticipantReports({
      participationStore: s.participationStore, ref: REF, spaceId: s.space.id,
      pendingReports: [{ ...baseEntry, payloadDigest: validDigest, expectedOwners: { 'S1.2': '别人（参与）' } }],
      comment: { digest: 'abc', url: REF.url }, plan: fakePlan,
      onParticipationConfirmed: event => { confirmedEvents.push(event) },
    })
    assert.equal(ownerMismatchRes.confirmed.length, 0)
    assert.equal(ownerMismatchRes.rejected[0].reason, 'owner-mismatch')

    const stepMismatchEntry = { ...baseEntry, steps: [{ id: 'S1.2', status: 'blocked', blocker: '不同阻塞' }] }
    const stepMismatchRes = await reconcileConfirmedParticipantReports({
      participationStore: s.participationStore, ref: REF, spaceId: s.space.id,
      pendingReports: [{ ...stepMismatchEntry, payloadDigest: makeDigest(stepMismatchEntry) }],
      comment: { digest: 'abc', url: REF.url }, plan: fakePlan,
      onParticipationConfirmed: event => { confirmedEvents.push(event) },
    })
    assert.equal(stepMismatchRes.confirmed.length, 0)
    assert.equal(stepMismatchRes.rejected[0].reason, 'step-mismatch')

    const directRes = await reconcileConfirmedParticipantReports({
      participationStore: s.participationStore, ref: REF, spaceId: s.space.id,
      pendingReports: [{ ...baseEntry, payloadDigest: validDigest }], comment: { digest: 'abc', url: REF.url }, plan: fakePlan,
      onParticipationConfirmed: event => { confirmedEvents.push(event) },
    })
    assert.equal(directRes.confirmed.length, 0)
    assert.equal(confirmedEvents.length, 0)
    assert.equal(directRes.rejected[0].reason, 'receipt-conflict')
  } finally { s.cleanup() }
})
