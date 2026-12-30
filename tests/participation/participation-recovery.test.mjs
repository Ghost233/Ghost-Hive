import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'

import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { prepareIssuePlan, readIssuePlan } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'
import { evaluateIssuePlanContinuation } from '../../plugin/dsh-ghost-hive/lib/supervision/plan-continuation.js'
import {
  openParticipationStore,
  assignPlanParticipants,
  reportParticipantResult,
  inspectPlanParticipation,
  managePlanParticipant,
  isParticipantSessionActive,
  ParticipationError,
  PARTICIPATION_MARKER,
} from '../../plugin/dsh-ghost-hive/lib/participation.js'

const execFileAsync = promisify(execFile)
const REF1 = { host: 'github.com', owner: 'acme', repo: 'example', number: 1, repoKey: 'github.com/acme/example', key: 'github.com/acme/example#1', url: 'https://github.com/acme/example/issues/1' }

const PLAN_INPUT = {
  goal: '多端复测',
  steps: [
    {
      id: 'S1',
      title: '多端验证',
      status: 'in_progress',
      owner: '主执行者',
      children: [
        { id: 'S1.1', title: 'Android 验证', status: 'pending' },
        { id: 'S1.2', title: 'iOS 验证', status: 'pending' },
      ],
    },
  ],
}

function makeFakeExec(ghState) {
  return async (file, args = [], opts = {}) => {
    if (file === 'git') {
      if (args[0] === 'config' || args.includes('--get-regexp') || args.includes('credential.helper')) {
        return { stdout: '', stderr: '' }
      }
      return execFileAsync(file, args, opts)
    }
    if (file !== 'gh') throw new Error('unexpected cmd: ' + file)
    const methodIdx = args.indexOf('--method')
    const method = methodIdx >= 0 ? args[methodIdx + 1] : 'GET'
    const target = args.find(a => a === 'user' || a.startsWith('repos/'))
    if (method === 'GET' && target === 'user') return { stdout: ghState.viewer + '\n', stderr: '' }
    if (method === 'GET' && target === 'repos/acme/example') {
      return { stdout: JSON.stringify({ full_name: 'acme/example', private: false, archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } }), stderr: '' }
    }
    const issueMatch = /^repos\/acme\/example\/issues\/(\d+)$/.exec(target || '')
    if (method === 'GET' && issueMatch) {
      const issue = ghState.issues[Number(issueMatch[1])]
      return { stdout: JSON.stringify({ number: issue.number, title: issue.title, state: 'open', locked: false, comments: issue.comments.length, html_url: issue.url, body: issue.body }), stderr: '' }
    }
    const listMatch = /^repos\/acme\/example\/issues\/(\d+)\/comments/.exec(target || '')
    if (method === 'GET' && listMatch) {
      const issue = ghState.issues[Number(listMatch[1])]
      return { stdout: JSON.stringify([issue.comments.map(c => ({ id: c.id, user: { login: c.author }, body: c.body, html_url: c.url, created_at: c.createdAt }))]), stderr: '' }
    }
    if (args[0] === 'issue' && args[1] === 'comment') {
      const issue = ghState.issues[Number(args[2])]
      const bIdx = args.indexOf('--body-file')
      const body = fs.readFileSync(args[bIdx + 1], 'utf8')
      const id = ghState.nextId++
      const url = issue.url + '#issuecomment-' + id
      issue.comments.push({ id, author: ghState.viewer, body, url, createdAt: '2026-12-29T00:01:00Z' })
      ghState.posts += 1
      return { stdout: url + '\n', stderr: '' }
    }
    const patchMatch = /^repos\/acme\/example\/issues\/comments\/(\d+)$/.exec(target || '')
    if (method === 'PATCH' && patchMatch) {
      const id = Number(patchMatch[1])
      const inIdx = args.indexOf('--input')
      const body = JSON.parse(fs.readFileSync(args[inIdx + 1], 'utf8')).body
      for (const issue of Object.values(ghState.issues)) {
        const found = issue.comments.find(c => c.id === id)
        if (found) {
          found.body = body
          ghState.patches += 1
          return { stdout: JSON.stringify({ id: found.id, html_url: found.url, body: found.body, user: { login: found.author } }), stderr: '' }
        }
      }
      throw new Error('comment not found: ' + id)
    }
    throw new Error('unhandled gh args: ' + args.join(' '))
  }
}

async function makeHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-part-rec-'))
  const stateDir = path.join(root, 'state')
  const wsDir = path.join(root, 'repo')
  const wtDir = path.join(root, 'wt-1')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(wsDir, { recursive: true })
  fs.mkdirSync(wtDir, { recursive: true })
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: wsDir })
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: wsDir })
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: wsDir })
  await execFileAsync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: wsDir })
  const { stdout: headOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: wsDir })
  const repoHead = headOut.trim()
  await execFileAsync('git', ['init', '-b', 'issue-1'], { cwd: wtDir })
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: wtDir })
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: wtDir })
  await execFileAsync('git', ['commit', '--allow-empty', '-m', 'wt-init'], { cwd: wtDir })
  const { stdout: wtHeadOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: wtDir })
  const wtHead = wtHeadOut.trim()

  const realWs = fs.realpathSync(wsDir)
  const realWt = fs.realpathSync(wtDir)

  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const participationStore = openParticipationStore(path.join(stateDir, 'participations.json'))

  const space = hive.createSpace({ name: 'App' })
  hive.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-1', title: 'example', path: realWs },
    repoFacts: {
      gitRoot: realWs, repoName: 'example',
      remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' },
      devBranch: { name: 'main', source: 'remote', ref: 'refs/remotes/origin/main', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  hive.setManagerSession({ spaceId: space.id, sessionId: 'main-1' })
  hive.setOwnerSession({ spaceId: space.id, sessionId: 'owner-1', workspaceId: 'ws-1' })
  const freshSpace = hive.getSpace(space.id)
  intakeStore.takeOver({
    space: freshSpace, ref: parseIssueReference('acme/example#1'),
    issue: { url: REF1.url, title: 'Multi-platform', state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
    sessionId: 'main-1', startRequested: true,
  })
  const execRecord = { id: 'exec-1', spaceId: space.id, repoKey: REF1.repoKey, number: 1, issueKey: REF1.key, sessionId: 'exec-1', status: 'active', manualGate: null, deliveries: [], worktreePath: realWt, branch: 'issue-1', seats: [{ id: 'seat-1', status: 'held' }] }

  const sessionMap = new Map([
    ['main-1', { id: 'main-1', header: { cwd: realWs } }],
    ['owner-1', { id: 'owner-1', header: { cwd: realWs } }],
    ['exec-1', { id: 'exec-1', header: { cwd: realWt } }],
    ['part-android', { id: 'part-android', header: { cwd: realWs } }],
    ['part-ios', { id: 'part-ios', header: { cwd: realWs } }],
    ['part-android-2', { id: 'part-android-2', header: { cwd: realWs } }],
  ])
  const inboxEvents = new Map()
  const promptCalls = []
  let promptBehavior = async req => {
    const list = inboxEvents.get(req.sessionId) ?? []
    list.push({ type: 'user/message', seq: list.length + 1, data: { source: { rpcId: req.requestId }, content: req.content } })
    inboxEvents.set(req.sessionId, list)
    return { accepted: true, userSeq: list.length }
  }
  const ghState = {
    viewer: 'alice', nextId: 100, posts: 0, patches: 0,
    issues: { 1: { number: 1, title: 'Multi-platform', url: REF1.url, body: '原始正文', comments: [] } },
  }
  const exec = makeFakeExec(ghState)

  const prepared = prepareIssuePlan(REF1, PLAN_INPUT)
  ghState.issues[1].comments.push({ id: 101, author: 'alice', body: prepared.markdown, url: REF1.url + '#issuecomment-101', createdAt: '2026-12-29T00:00:00Z' })

  const deps = {
    workingDirectory: { get: s => s?.header?.cwd ?? null },
    listSpaces: () => hive.listSpaces({ includeArchived: true }),
    workspaceRegistry: {
      get: id => id === 'ws-1' ? { id: 'ws-1', title: 'example', path: realWs, sessionIds: [...sessionMap.keys()] } : undefined,
      list: () => [{ id: 'ws-1', title: 'example', path: realWs, sessionIds: [...sessionMap.keys()] }],
    },
    sessions: {
      get: id => {
        const s = sessionMap.get(id)
        if (!s) return null
        return { ...s, snapshotEvents: () => inboxEvents.get(id) ?? [] }
      },
    },
    sessionController: {
      prompt: async (req) => {
        promptCalls.push(req)
        return promptBehavior(req)
      },
    },
    canActInSpace: () => true,
    intakeStore,
    executionStore: {
      list: () => [structuredClone(execRecord)],
      getById: id => id === 'exec-1' ? structuredClone(execRecord) : undefined,
      getByIssue: (repoKey, n) => repoKey === REF1.repoKey && n === 1 ? structuredClone(execRecord) : undefined,
      getBySession: sid => sid === 'exec-1' ? structuredClone(execRecord) : undefined,
      hasSession: sid => sid === 'exec-1',
    },
    participationStore,
    reviewStore: { hasSession: () => false },
    adjudicateStore: { hasSession: () => false },
    exec, env: {},
    now: () => new Date('2026-12-29T01:00:00Z'),
  }

  return {
    root, wsDir: realWs, wtDir: realWt, repoHead, wtHead,
    hive, intakeStore, participationStore,
    sessionMap, inboxEvents, promptCalls, ghState, deps,
    setPromptBehavior: fn => { promptBehavior = fn },
    agent: (id, cwd = realWs) => ({ session: { id, header: cwd ? { cwd } : {} } }),
    readPlan: () => readIssuePlan({ exec, env: {}, repoPath: realWs, expectedLogin: 'alice', reference: 'acme/example#1' }),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

test('仅休眠并恢复需要复测的单个参与者，另一参与者不受影响且条件未变不重复唤醒', async t => {
  const h = await makeHarness()
  t.after(h.cleanup)

  const assigned = await assignPlanParticipants({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-android', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-ios', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
    ],
  })
  assert.equal(assigned.status, 'assigned')
  const aAndroid = assigned.assignments.find(a => a.label === 'Android')
  const aIos = assigned.assignments.find(a => a.label === 'iOS')
  assert.equal(isParticipantSessionActive(aAndroid), true)
  assert.equal(isParticipantSessionActive(aIos), true)
  assert.equal(h.promptCalls.length, 2)

  // Android 自己上报失败后登记普通等待条件（不依赖设备断开）
  await reportParticipantResult({
    ...h.deps, agent: h.agent('part-android'), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, summary: '接口返回 500', steps: [{ id: 'S1.1', status: 'blocked', blocker: '等待后端修复接口 500' }],
  })
  const parked = await managePlanParticipant({
    ...h.deps, agent: h.agent('part-android'), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, action: 'wait', condition: '等待后端修复接口 500', version: 'build-1',
  })
  assert.equal(parked.status, 'waiting')
  assert.equal(parked.assignment.wait.active, true)
  assert.equal(isParticipantSessionActive(parked.assignment), false)
  // Android 仍在 participationStore.hasSession 中保留角色，iOS 保持 assigned 不受影响
  assert.equal(h.participationStore.hasSession('part-android'), true)
  const mid = await inspectPlanParticipation({ ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1' })
  assert.equal(mid.assignments.find(a => a.assignmentId === aIos.assignmentId).status, 'assigned')
  assert.equal(mid.assignments.find(a => a.assignmentId === aAndroid.assignmentId).status, 'waiting')
  assert.equal(mid.primaryExecutor.sessionId, 'exec-1')
  assert.equal(mid.primaryExecutor.transferred, false)

  // 重复分派同一 waiting 分配仍被阻止
  const dupAssign = await assignPlanParticipants({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [{ sessionId: 'part-android', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
  })
  assert.equal(dupAssign.duplicate, true)
  assert.equal(dupAssign.status, 'waiting')
  assert.equal(dupAssign.delivered, false)
  assert.equal(h.promptCalls.length, 2)

  // 条件未变时 resume 不唤醒、不重复派发
  const unchanged = await managePlanParticipant({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, action: 'resume',
  })
  assert.equal(unchanged.status, 'waiting')
  assert.equal(unchanged.delivered, false)
  assert.equal(h.promptCalls.length, 2)

  // 暂停或名额检查拒绝时，不唤醒且保持 waiting
  const paused = await managePlanParticipant({
    ...h.deps, isPaused: () => true, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, action: 'resume', conditionChange: '后端修复已合入 build-2', observedVersion: 'build-2',
  })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.delivered, false)
  assert.equal(h.promptCalls.length, 2)

  const capBlocked = await managePlanParticipant({
    ...h.deps, checkCapacity: () => ({ allowed: false, reason: 'capacity-full' }),
    agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, action: 'resume', conditionChange: '后端修复已合入 build-2', observedVersion: 'build-2',
  })
  assert.equal(capBlocked.status, 'capacity-blocked')
  assert.equal(capBlocked.delivered, false)
  assert.equal(h.promptCalls.length, 2)

  // 条件变化后单独恢复 Android，优先接续原会话 part-android，不打扰 iOS
  const resumed = await managePlanParticipant({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, action: 'resume', conditionChange: '后端修复已合入 build-2', observedVersion: 'build-2',
  })
  assert.equal(resumed.status, 'assigned')
  assert.equal(resumed.delivered, true)
  assert.equal(resumed.assignment.sessionId, 'part-android')
  assert.equal(resumed.assignment.wait.active, false)
  assert.equal(resumed.primaryExecutor.transferred, false)
  assert.equal(h.promptCalls.length, 3)
  assert.equal(h.promptCalls[2].sessionId, 'part-android')
  const payload = JSON.parse(h.promptCalls[2].content[0].text.slice(PARTICIPATION_MARKER.length + 1))
  assert.equal(payload.action, 'resume-retest')
  assert.equal(payload.conditionChange, '后端修复已合入 build-2')

  // iOS 继续独立上报完成，不受 Android 等待/复测影响
  const iosDone = await reportParticipantResult({
    ...h.deps, agent: h.agent('part-ios'), reference: 'acme/example#1',
    assignmentId: aIos.assignmentId, steps: [{ id: 'S1.2', status: 'completed' }],
  })
  assert.equal(iosDone.status, 'reported')
  assert.equal(iosDone.verified, true)

  // Android 复测通过后上报完成
  const androidDone = await reportParticipantResult({
    ...h.deps, agent: h.agent('part-android'), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, steps: [{ id: 'S1.1', status: 'completed' }],
  })
  assert.equal(androidDone.status, 'reported')
  const finalPlan = await h.readPlan()
  assert.equal(finalPlan.plan.steps[0].status, 'completed')
})

test('原会话有效时拒绝更换；原会话失效时须核对工单摘要、版本与现场后再接任，不更改主责', async t => {
  const h = await makeHarness()
  t.after(h.cleanup)

  const assigned = await assignPlanParticipants({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-android', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
      { sessionId: 'part-ios', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] },
    ],
  })
  const aAndroid = assigned.assignments.find(a => a.label === 'Android')
  await managePlanParticipant({
    ...h.deps, agent: h.agent('part-android'), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, action: 'wait', condition: '等待修复 PR #9', version: 'v1',
  })

  // 原会话仍有效时禁止强行更换为 part-android-2
  await assert.rejects(
    () => managePlanParticipant({
      ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
      assignmentId: aAndroid.assignmentId, action: 'resume',
      conditionChange: 'PR #9 已合入', observedVersion: 'v2', replacementSessionId: 'part-android-2',
    }),
    err => err instanceof ParticipationError && err.code === 'ORIGINAL_SESSION_STILL_VALID',
  )

  // 模拟原会话归档失效
  h.sessionMap.set('part-android', { id: 'part-android', archived: true, header: { cwd: h.wsDir } })

  // 未提供接任会话时返回 session-invalid 与所需核对项
  const invalidCheck = await managePlanParticipant({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, action: 'resume', conditionChange: 'PR #9 已合入', observedVersion: 'v2',
  })
  assert.equal(invalidCheck.status, 'session-invalid')
  assert.equal(invalidCheck.delivered, false)
  assert.equal(invalidCheck.originalSessionId, 'part-android')
  assert.ok(invalidCheck.requiredChecks.includes('expectedCommentDigest'))

  // 缺少 expectedCommentDigest 或摘要不符或 expectedHead 不符时拒绝接任
  const currentPlan = await h.readPlan()
  await assert.rejects(
    () => managePlanParticipant({
      ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
      assignmentId: aAndroid.assignmentId, action: 'resume',
      conditionChange: 'PR #9 已合入', observedVersion: 'v2', replacementSessionId: 'part-android-2',
    }),
    err => err instanceof ParticipationError && err.code === 'VERSION_VERIFICATION_REQUIRED',
  )

  const stale = await managePlanParticipant({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, action: 'resume',
    conditionChange: 'PR #9 已合入', observedVersion: 'v2', replacementSessionId: 'part-android-2',
    expectedCommentDigest: '0'.repeat(64), worktreePath: h.wtDir, expectedHead: h.wtHead,
  })
  assert.equal(stale.status, 'conflict')
  assert.equal(stale.delivered, false)

  await assert.rejects(
    () => managePlanParticipant({
      ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
      assignmentId: aAndroid.assignmentId, action: 'resume',
      conditionChange: 'PR #9 已合入', observedVersion: 'v2', replacementSessionId: 'part-android-2',
      expectedCommentDigest: currentPlan.comment.digest, worktreePath: h.wtDir, expectedHead: 'deadbeef',
    }),
    err => err instanceof ParticipationError && err.code === 'SITE_VERIFICATION_FAILED',
  )

  // 核对通过后成功接任：旧分配 cancelled 且保留血缘，新分配独立 requestId 投递，主责与 iOS 不变
  const taken = await managePlanParticipant({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, action: 'resume',
    conditionChange: 'PR #9 已合入', observedVersion: 'v2', replacementSessionId: 'part-android-2',
    expectedCommentDigest: currentPlan.comment.digest, worktreePath: h.wtDir, expectedHead: h.wtHead,
    siteSummary: '核对工作树干净，分支 issue-1',
  })
  assert.equal(taken.status, 'assigned')
  assert.equal(taken.takeover, true)
  assert.equal(taken.originalSessionId, 'part-android')
  assert.equal(taken.replacesAssignmentId, aAndroid.assignmentId)
  assert.equal(taken.assignment.sessionId, 'part-android-2')
  assert.equal(taken.primaryExecutor.sessionId, 'exec-1')
  assert.equal(taken.primaryExecutor.transferred, false)
  assert.equal(h.participationStore.hasSession('part-android'), false)
  assert.equal(h.participationStore.hasSession('part-android-2'), true)
  assert.equal(taken.assignment.takeoverEvidence.head, h.wtHead)
})

test('dispatch-failed 与 reported 仍阻断重复分派；授权重试/交还不永锁，未知回执先核实', async t => {
  const h = await makeHarness()
  t.after(h.cleanup)

  // 1. dispatch-failed：未授权 resume 拒绝，授权 resume 安全重试使用新 requestId，或授权 release 交还步骤
  h.setPromptBehavior(async () => ({ accepted: false }))
  const failed = await assignPlanParticipants({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [{ sessionId: 'part-android', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
  })
  assert.equal(failed.status, 'dispatch-failed')
  const aAndroid = failed.assignments[0]

  await assert.rejects(
    () => managePlanParticipant({
      ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
      assignmentId: aAndroid.assignmentId, action: 'resume', reason: '未授权尝试',
    }),
    err => err instanceof ParticipationError && err.code === 'ASSIGNMENT_DISPATCH_FAILED',
  )
  assert.equal(h.promptCalls.length, 1)

  h.setPromptBehavior(async req => {
    const list = h.inboxEvents.get(req.sessionId) ?? []
    list.push({ type: 'user/message', seq: list.length + 1, data: { source: { rpcId: req.requestId }, content: req.content } })
    h.inboxEvents.set(req.sessionId, list)
    return { accepted: true, userSeq: list.length }
  })
  const retried = await managePlanParticipant({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, action: 'resume', authorized: true, reason: '修复会话繁忙后授权安全重试',
  })
  assert.equal(retried.status, 'assigned')
  assert.equal(retried.delivered, true)
  assert.equal(h.promptCalls.length, 2)
  assert.notEqual(h.promptCalls[1].requestId, h.promptCalls[0].requestId)

  // 2. reported：repeat assign 仍阻断；未授权 resume 拒绝；授权 release 后步骤可重分派
  await reportParticipantResult({
    ...h.deps, agent: h.agent('part-android'), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, steps: [{ id: 'S1.1', status: 'completed' }],
  })
  const dupReported = await assignPlanParticipants({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [{ sessionId: 'part-android', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
  })
  assert.equal(dupReported.status, 'reported')
  assert.equal(dupReported.duplicate, true)
  assert.equal(dupReported.delivered, false)
  assert.equal(h.promptCalls.length, 2)

  await assert.rejects(
    () => managePlanParticipant({
      ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
      assignmentId: aAndroid.assignmentId, action: 'resume', reason: '想再测一次',
    }),
    err => err instanceof ParticipationError && err.code === 'ASSIGNMENT_ALREADY_REPORTED',
  )
  const released = await managePlanParticipant({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, action: 'release', authorized: true, reason: '交还步骤改由新会话验证',
  })
  assert.equal(released.status, 'cancelled')
  assert.equal(released.primaryExecutor.transferred, false)
  const planAfterRelease = await h.readPlan()
  assert.equal(planAfterRelease.plan.steps[0].children[0].owner, null)

  // 释放后可重新分派给 part-android-2（不永锁）
  const reassigned = await assignPlanParticipants({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [{ sessionId: 'part-android-2', label: 'Android新', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
  })
  assert.equal(reassigned.status, 'assigned')
  assert.equal(reassigned.delivered, true)

  // 3. dispatch-unknown：先核实回执，未核实前拒绝 resume 与 release；收件出现后晋级且不重发
  let savedReq = null
  h.setPromptBehavior(async req => { savedReq = req; throw new Error('network timeout') })
  const unknown = await assignPlanParticipants({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [{ sessionId: 'part-ios', label: 'iOS', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'] }],
  })
  assert.equal(unknown.status, 'dispatch-unknown')
  const aIos = unknown.assignments[0]
  const callsBefore = h.promptCalls.length

  await assert.rejects(
    () => managePlanParticipant({
      ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
      assignmentId: aIos.assignmentId, action: 'release', authorized: true, reason: '超时交还',
    }),
    err => err instanceof ParticipationError && err.code === 'ASSIGNMENT_NOT_CONFIRMED',
  )
  await assert.rejects(
    () => managePlanParticipant({
      ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
      assignmentId: aIos.assignmentId, action: 'resume', authorized: true, reason: '超时重试',
    }),
    err => err instanceof ParticipationError && err.code === 'ASSIGNMENT_NOT_CONFIRMED',
  )
  assert.equal(h.promptCalls.length, callsBefore)

  h.inboxEvents.set('part-ios', [{ type: 'user/message', seq: 9, data: { source: { rpcId: savedReq.requestId } } }])
  const reconciled = await managePlanParticipant({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aIos.assignmentId, action: 'resume', authorized: true, reason: '核实投递',
  })
  assert.equal(reconciled.status, 'assigned')
  assert.equal(reconciled.reconciled, true)
  assert.equal(reconciled.delivered, true)
  assert.equal(h.promptCalls.length, callsBefore)
})

test('等待中的参与者步骤仍被 plan-continuation 排除自动重派；复测回执核实后自动解除等待', async t => {
  const h = await makeHarness()
  t.after(h.cleanup)

  const assigned = await assignPlanParticipants({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [
      { sessionId: 'part-android', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] },
    ],
  })
  const aAndroid = assigned.assignments[0]
  await managePlanParticipant({
    ...h.deps, agent: h.agent('part-android'), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, action: 'wait', condition: '等待后端修复', version: 'v1',
  })

  // plan-continuation 仍将 S1.1 视为参与者负责，不转回主执行者
  const plan = await h.readPlan()
  const cont = evaluateIssuePlanContinuation({
    issuePlan: plan,
    record: { id: 'exec-1', number: 1, sessionId: 'exec-1', worktreePath: h.wtDir, deliveries: [], seats: [{ id: 's1', status: 'released' }] },
    intake: { repoKey: REF1.repoKey, number: 1, takeover: { state: 'taken-over' }, startIntent: { requested: true } },
    evidence: { headCommit: h.wtHead, participation: h.participationStore.getIssue(REF1.key) },
  })
  assert.equal(cont.runnableSteps.some(s => s.id === 'S1.1'), false)

  // 复测投递超时 -> dispatch-unknown；收件出现后核实晋级并自动解除 wait.active
  let retestReq = null
  h.setPromptBehavior(async req => { retestReq = req; throw new Error('timeout') })
  const unk = await managePlanParticipant({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, action: 'resume', conditionChange: '修复已合入 v2', observedVersion: 'v2',
  })
  assert.equal(unk.status, 'dispatch-unknown')
  assert.equal(unk.assignment.wait.active, true)
  const callsBefore = h.promptCalls.length
  h.inboxEvents.set('part-android', [
    ...(h.inboxEvents.get('part-android') ?? []),
    { type: 'user/message', seq: 12, data: { source: { rpcId: retestReq.requestId } } },
  ])
  const ok = await managePlanParticipant({
    ...h.deps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aAndroid.assignmentId, action: 'resume', conditionChange: '修复已合入 v2', observedVersion: 'v2',
  })
  assert.equal(ok.status, 'assigned')
  assert.equal(ok.reconciled, true)
  assert.equal(ok.assignment.wait.active, false)
  assert.equal(ok.assignment.wait.resolution, '修复已合入 v2')
  assert.equal(h.promptCalls.length, callsBefore)
})

test('await 后实际持席前同步复核 capacityCheck/暂停状态，且 wait/release/dispatch-failed 触发 onSlotReleased 而 dispatch-unknown 不释放', async t => {
  const h = await makeHarness()
  t.after(h.cleanup)
  let limit = 2
  let paused = false
  let releasedEvents = 0
  const liveCapacityCheck = ({ sessionId, kind, leadSessionId, summaryOwnerSessionId }) => {
    if (paused) return { allowed: false, reason: 'paused', message: '已暂停' }
    const occupied = heldFromExecutions(h.deps.executionStore.list(), { participations: h.participationStore.listIssues() })
    const key = sessionId ? 'session:' + sessionId : null
    if (key && occupied.some(l => l.sessionId === sessionId)) return { allowed: true, shared: true }
    if (kind === 'temporary_helper') {
      const owner = summaryOwnerSessionId || leadSessionId
      return owner && occupied.some(l => l.sessionId === owner) ? { allowed: true, shared: true } : { allowed: false, reason: 'waiting-capacity' }
    }
    return occupied.length < limit ? { allowed: true, shared: false } : { allowed: false, reason: 'waiting-capacity' }
  }
  const liveDeps = { ...h.deps, isPaused: () => paused, capacityCheck: liveCapacityCheck, onSlotReleased: () => { releasedEvents += 1 } }

  const assigned = await assignPlanParticipants({
    ...liveDeps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    participants: [{ sessionId: 'part-android', label: 'Android', kind: 'participant', stepIds: ['S1.1'], apps: ['android'] }],
  })
  assert.equal(assigned.status, 'assigned')
  const aid = assigned.assignments[0].assignmentId

  // wait releases active seat and notifies onSlotReleased
  await managePlanParticipant({
    ...liveDeps, agent: h.agent('part-android'), reference: 'acme/example#1',
    assignmentId: aid, action: 'wait', condition: '等待后端', version: 'v1',
  })
  assert.equal(releasedEvents, 1)

  // 1) resume: slow async checkCapacity resolves allowed=true AFTER limit shrinks during await -> postGate blocks synchronously.
  const callsBefore1 = h.promptCalls.length
  const resumeStale = await managePlanParticipant({
    ...liveDeps,
    checkCapacity: async () => { limit = 1; return { allowed: true } },
    agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aid, action: 'resume', conditionChange: 'v2', observedVersion: 'v2',
  })
  assert.equal(resumeStale.status, 'capacity-blocked')
  assert.equal(h.promptCalls.length, callsBefore1)

  // 2) resume: dispatch-unknown keeps seat and MUST NOT fire onSlotReleased.
  limit = 2
  let unkReq = null
  h.setPromptBehavior(async req => { unkReq = req; throw new Error('timeout') })
  const unk = await managePlanParticipant({
    ...liveDeps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aid, action: 'resume', conditionChange: 'v2-unk', observedVersion: 'v2',
  })
  assert.equal(unk.status, 'dispatch-unknown')
  assert.equal(releasedEvents, 1)
  h.inboxEvents.set('part-android', [...(h.inboxEvents.get('part-android') ?? []), { type: 'user/message', seq: 50, data: { source: { rpcId: unkReq.requestId } } }])
  await managePlanParticipant({ ...liveDeps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1', assignmentId: aid, action: 'resume', conditionChange: 'v2-unk', observedVersion: 'v2' })
  await managePlanParticipant({ ...liveDeps, agent: h.agent('part-android'), reference: 'acme/example#1', assignmentId: aid, action: 'wait', condition: '再次等待', version: 'v2' })
  assert.equal(releasedEvents, 2)

  // 3) resume: dispatch-failed releases transient dispatching seat and fires onSlotReleased.
  h.setPromptBehavior(async () => ({ accepted: false }))
  const failed = await managePlanParticipant({
    ...liveDeps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aid, action: 'resume', conditionChange: 'v3-fail', observedVersion: 'v3',
  })
  assert.equal(failed.status, 'dispatch-failed')
  assert.equal(releasedEvents, 3)

  // 4) takeover-retest: pause flips DURING await syncIssuePlan -> postSyncGate blocks without cancelling target or prompting replacement.
  h.sessionMap.set('part-android', { id: 'part-android', archived: true, header: { cwd: h.wsDir } })
  const plan = await h.readPlan()
  const origExec = h.deps.exec
  let patchCount = 0
  const execThatPausesOnPatch = async (cmd, args, opts) => {
    const res = await origExec(cmd, args, opts)
    if (Array.isArray(args) && args.includes('PATCH')) {
      patchCount += 1
      paused = true
    }
    return res
  }
  const callsBeforeTakeover = h.promptCalls.length
  const takeoverPaused = await managePlanParticipant({
    ...liveDeps, exec: execThatPausesOnPatch,
    agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aid, action: 'resume', authorized: true, reason: '接任测试',
    conditionChange: '会话失效', observedVersion: 'v4', replacementSessionId: 'part-android-2', label: 'Android-2',
    expectedCommentDigest: plan.comment.digest, worktreePath: h.wtDir, expectedHead: h.wtHead,
  })
  assert.equal(patchCount, 1)
  assert.equal(takeoverPaused.status, 'paused')
  assert.equal(takeoverPaused.wrote, true)
  assert.equal(h.participationStore.getIssue(REF1.key).assignments.find(a => a.assignmentId === aid).status, 'dispatch-failed')
  assert.equal(h.promptCalls.length, callsBeforeTakeover)

  // 5) release of an inactive assignment does not double-fire onSlotReleased.
  paused = false
  const afterUnpause = await managePlanParticipant({
    ...liveDeps, agent: h.agent('exec-1', h.wtDir), reference: 'acme/example#1',
    assignmentId: aid, action: 'release', authorized: true, reason: '取消已失败分配',
  })
  assert.equal(afterUnpause.status, 'cancelled')
  assert.equal(releasedEvents, 3)
})
import { heldFromExecutions } from '../../plugin/dsh-ghost-hive/lib/capacity.js'
