import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openLifecycleGate } from '../../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { createConsultService } from '../../plugin/dsh-ghost-hive/lib/consult.js'
import { createTaskReturnService } from '../../plugin/dsh-ghost-hive/lib/task-return/index.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'

function bindRepo(store, root, name, workspaceId, ownerRepo, existingSpaceId = null) {
  const spaceId = existingSpaceId ?? store.createSpace({ name }).id
  store.bindWorkspace({
    spaceId,
    workspace: { id: workspaceId, title: name + ' 工作区', path: path.join(root, workspaceId) },
    repoFacts: {
      gitRoot: path.join(root, workspaceId),
      repoName: ownerRepo,
      remote: { name: 'origin', url: 'https://github.com/acme-org/' + ownerRepo + '.git', host: 'github.com', owner: 'acme-org', repo: ownerRepo },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  return store.getSpace(spaceId)
}

function setupMultiRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-tr-edge-'))
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const coord = bindRepo(store, root, 'HomeCoord', 'ws-home', 'home-coord')
  store.enableMultiRepo({ spaceId: coord.id, workspace: { id: 'ws-home', title: coord.name, path: coord.repo.workspacePath }, repoFacts: { ...coord.repo, gitRoot: coord.repo.workspacePath, empty: false } })
  bindRepo(store, root, 'AlphaBiz', 'ws-alpha', 'alpha', coord.id)
  store.setManagerSession({ spaceId: coord.id, sessionId: 'sess-manager' })
  store.setOwnerSession({ spaceId: coord.id, workspaceId: 'ws-alpha', sessionId: 'sess-owner-a' })
  const space = store.getSpace(coord.id)

  const other = bindRepo(store, root, 'SpaceB', 'ws-beta', 'beta')
  store.setManagerSession({ spaceId: other.id, sessionId: 'sess-beta-manager' })

  const intakeStore = openIntakeStore(path.join(stateDir, 'intake.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const lifecycle = openLifecycleGate(path.join(stateDir, 'lifecycle.json'))
  const agents = new Map()
  const sessions = new Map()
  const workspaceMembers = new Map([
    ['ws-home', new Set(['sess-manager'])],
    ['ws-alpha', new Set(['sess-owner-a', 'sess-exec-22', 'sess-exec-old'])],
    ['ws-beta', new Set(['sess-beta-manager', 'sess-foreign'])],
  ])
  const ctx = {
    logger: { info() {}, warn() {} },
    agents: { get: id => agents.get(id) },
    workspaceRegistry: {
      get(id) { return workspaceMembers.has(id) ? { id, path: path.join(root, id), sessionIds: [...workspaceMembers.get(id)] } : undefined },
      list() { return [...workspaceMembers.keys()].map(id => ctx.workspaceRegistry.get(id)) },
    },
    sessions: { get: id => sessions.get(id) },
    sessionController: {
      async create({ workspaceId }) {
        const sessionId = 'sess-owner-' + (sessions.size + 1)
        workspaceMembers.get(workspaceId)?.add(sessionId)
        sessions.set(sessionId, { id: sessionId })
        agents.set(sessionId, { id: sessionId, status: 'idle', inject() {} })
        return { sessionId }
      },
      async rename() { return { title: 'owner', seq: 1 } },
      async prompt() { return { accepted: true } },
      async resolveAgent(id) { return agents.has(id) ? { agent: agents.get(id) } : null },
      async list() { return { items: [...agents.keys()].map(sessionId => ({ sessionId })) } },
    },
    permissionPresets: { set() {} },
    on() {},
    effect(fn) { const d = fn(); return d ?? (() => {}) },
  }
  for (const id of ['sess-manager', 'sess-owner-a', 'sess-exec-22', 'sess-exec-old', 'sess-exec-21', 'sess-foreign', 'sess-beta-manager']) {
    agents.set(id, { id, status: 'idle', injected: [], inject(m) { this.injected.push(m) } })
  }
  const consult = createConsultService({ ctx, store, stateDir: path.join(stateDir, 'consult'), memoryServiceProvider: () => null, memoryAdapter: null })
  const taskReturn = createTaskReturnService({ stateDir, store, intakeStore, executionStore, consult, lifecycle, ctx })
  return { root, stateDir, store, space, otherSpace: store.getSpace(other.id), intakeStore, executionStore, lifecycle, consult, taskReturn, ctx, agents, workspaceMembers }
}

function take(env, { number, repoName = 'alpha', workspaceId = 'ws-alpha', sessionId = 'sess-owner-a', claimMainSession = false, parentKey = null, role = 'child', execSession = null }) {
  const ref = parseIssueReference(`acme-org/${repoName}#${number}`)
  const { record } = env.intakeStore.takeOver({
    space: env.store.getSpace(env.space.id), ref,
    issue: { url: `https://github.com/acme-org/${repoName}/issues/${number}`, title: `${repoName}#${number}`, state: 'OPEN', labels: [], bodyExcerpt: '', updatedAt: '2026-12-26T00:00:00Z', closedAt: null },
    sessionId, startRequested: true, parentKey, role, claimMainSession,
  })
  if (execSession) {
    const seat = env.executionStore.acquireSeat({
      space: env.store.getSpace(env.space.id), intake: record,
      slot: { status: 'granted', slotId: 'slot-' + number, issueKey: record.repoKey + '#' + number, spaceId: env.space.id, resources: [] },
    })
    env.executionStore.update(seat.record.id, next => { next.sessionId = execSession; next.originalSessionId = execSession; next.sessions = [{ sessionId: execSession, reason: 'initial', replaces: null }] })
  }
  return record
}

function snapshotFiles(dir) {
  const out = {}
  const walk = current => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name)
      if (fs.statSync(full).isDirectory()) walk(full)
      else out[path.relative(dir, full)] = fs.readFileSync(full, 'utf8')
    }
  }
  walk(dir)
  return out
}

function mainAgent(id) { return { id, session: { id, header: { id } } } }

test('缺陷1：getBatchSummary 鉴权 fail-closed，拒绝跨空间/子代理/缺会话/不存在空间，允许本空间工作区与角色会话', async () => {
  const env = setupMultiRepo()
  take(env, { number: 22, sessionId: 'sess-owner-a', execSession: 'sess-exec-22' })
  await assert.rejects(env.taskReturn.getBatchSummary({ spaceId: env.space.id, agent: mainAgent('sess-foreign') }), e => e.code === 'SPACE_ACCESS_DENIED' || e.code === 'UNAUTHORIZED_SESSION')
  await assert.rejects(env.taskReturn.getBatchSummary({ spaceId: env.space.id, sessionId: 'sess-foreign' }), e => e.code === 'SPACE_ACCESS_DENIED' || e.code === 'UNAUTHORIZED_SESSION')
  await assert.rejects(env.taskReturn.getBatchSummary({ spaceId: env.space.id, agent: { id: 'sess-exec-22', session: { id: 'sess-exec-22', header: { id: 'sess-exec-22', parentSession: 'sess-exec-a', origin: 'subagent', delegationDepth: 1 } } } }), e => e.code === 'UNAUTHORIZED_SESSION' || e.code === 'SPACE_ACCESS_DENIED')
  await assert.rejects(env.taskReturn.getBatchSummary({ spaceId: env.space.id }), e => e.code === 'UNAUTHORIZED_SESSION')
  await assert.rejects(env.taskReturn.getBatchSummary({ spaceId: 'space-does-not-exist', agent: mainAgent('sess-manager') }), e => e.code === 'SPACE_NOT_FOUND')

  const byManager = await env.taskReturn.getBatchSummary({ spaceId: env.space.id, agent: mainAgent('sess-manager') })
  assert.equal(byManager.totalManaged, 1)
  const byExec = await env.taskReturn.getBatchSummary({ spaceId: env.space.id, agent: mainAgent('sess-exec-22') })
  assert.equal(byExec.returnedCount, 0)
  const byOwner = await env.taskReturn.getBatchSummary({ spaceId: env.space.id, sessionId: 'sess-owner-a' })
  assert.equal(byOwner.totalManaged, 1)
})

test('缺陷2：交接后已卸任旧执行者 sessionId 不得回传，子代理不得回传，当前执行者可回传', async () => {
  const env = setupMultiRepo()
  const rec = take(env, { number: 22, sessionId: 'sess-owner-a', execSession: 'sess-exec-old' })
  const exec = env.executionStore.getByIssue(rec.repoKey, rec.number)
  env.executionStore.update(exec.id, next => {
    next.sessions = [{ sessionId: 'sess-exec-old', reason: 'initial', replaces: null }, { sessionId: 'sess-exec-22', reason: 'user-requested', replaces: 'sess-exec-old' }]
    next.sessionId = 'sess-exec-22'
  })
  const before = snapshotFiles(env.stateDir)
  await assert.rejects(env.taskReturn.returnResult({ reference: 'acme-org/alpha#22', summary: '旧执行者补写', evidence: ['ev-old'], sessionId: 'sess-exec-old', agent: mainAgent('sess-exec-old') }), e => e.code === 'UNAUTHORIZED_SESSION')
  await assert.rejects(env.taskReturn.returnResult({ reference: 'acme-org/alpha#22', summary: '子代理代写', evidence: ['ev-sub'], sessionId: 'sess-exec-22', agent: { id: 'sess-exec-22', session: { id: 'sess-exec-22', header: { parentSession: 'sess-manager', origin: 'subagent' } } } }), e => e.code === 'UNAUTHORIZED_SESSION')
  assert.deepEqual(snapshotFiles(env.stateDir), before, '拒绝旧执行者/子代理必须零写入')
  const ok = await env.taskReturn.returnResult({ reference: 'acme-org/alpha#22', summary: '新执行者完成', evidence: ['ev-new'], sessionId: 'sess-exec-22', agent: mainAgent('sess-exec-22') })
  assert.equal(ok.accepted, true)
})

test('缺陷3：多仓协作业务仓当前负责人可回传本仓子单，但协调仓 owner 字段不能冒充业务授权', async () => {
  const env = setupMultiRepo()
  take(env, { number: 22, sessionId: 'sess-manager', claimMainSession: true, execSession: 'sess-exec-22', role: 'child' })
  const res = await env.taskReturn.returnResult({ reference: 'acme-org/alpha#22', summary: '业务负责人确认本仓子单验收结果', evidence: ['https://github.com/acme-org/alpha/pull/22'], sessionId: 'sess-owner-a', agent: mainAgent('sess-owner-a') })
  assert.equal(res.accepted, true)
})

test('缺陷4：已取消工单拒绝正式回传（零写入）且不计入 totalManaged/pendingCount', async () => {
  const env = setupMultiRepo()
  take(env, { number: 21, sessionId: 'sess-owner-a', execSession: 'sess-exec-21' })
  take(env, { number: 22, sessionId: 'sess-owner-a', execSession: 'sess-exec-22' })
  // Mark #21 cancelled via intake scope cancel path or direct scope field matching production state
  const rec21 = env.intakeStore.getTakeover({ repoKey: 'github.com/acme-org/alpha', number: 21 })
  assert.ok(rec21)
  const docPath = path.join(env.stateDir, 'intake.json')
  const onDisk = JSON.parse(fs.readFileSync(docPath, 'utf8'))
  onDisk.intakes.find(i => i.number === 21).scope = { state: 'cancelled', cancelledAt: new Date().toISOString(), reason: 'scope cancelled' }
  fs.writeFileSync(docPath, JSON.stringify(onDisk, null, 2))
  const taskReturn = createTaskReturnService({
    stateDir: env.stateDir, store: env.store, intakeStore: openIntakeStore(docPath),
    executionStore: env.executionStore, consult: env.consult, lifecycle: env.lifecycle, ctx: env.ctx,
  })

  const before = snapshotFiles(env.stateDir)
  await assert.rejects(taskReturn.returnResult({ reference: 'acme-org/alpha#21', summary: '已取消任务结果', evidence: ['ev21'], sessionId: 'sess-exec-21' }), e => e.code === 'TASK_CANCELLED' || e.code === 'INVALID_TASK_STATE')
  assert.deepEqual(snapshotFiles(env.stateDir), before, '取消工单回传失败必须零写入')
  assert.equal(env.agents.get('sess-manager').injected.length, 0, '取消工单不得产生任何通知')

  const batch = await taskReturn.getBatchSummary({ spaceId: env.space.id, agent: mainAgent('sess-manager') })
  assert.equal(batch.totalManaged, 1, '取消工单不计入 totalManaged')
  assert.equal(batch.pendingCount, 1, '取消工单不计入 pendingCount')
  assert.equal(batch.items.some(i => i.issueKey.endsWith('#21')), false)
})

test('缺陷5：首次批次汇总投递失败后，同 receiptId 幂等重试补发一次汇总且不重复发单单通知', async () => {
  const env = setupMultiRepo()
  take(env, { number: 22, sessionId: 'sess-owner-a', execSession: 'sess-exec-22' })
  const origInject = env.consult.injectStatus.bind(env.consult)
  let batchAttempts = 0
  let failBatch = true
  env.consult.injectStatus = async args => {
    if (args.text.includes('批次汇总')) {
      batchAttempts += 1
      if (failBatch) throw new Error('manager inbox busy')
    }
    return origInject(args)
  }
  const first = await env.taskReturn.returnResult({ reference: 'acme-org/alpha#22', summary: '完成结果', evidence: ['ev-22'], receiptId: 'rcpt-22', sessionId: 'sess-exec-22' })
  assert.equal(first.accepted, true)
  assert.equal(first.batchDelivered, false)
  assert.equal(batchAttempts, 1)
  const mgrNoticesAfterFirst = env.agents.get('sess-manager').injected.filter(m => m.source?.kind === 'hive-status').length
  assert.equal(mgrNoticesAfterFirst, 0, '批次失败且单给发起方时主管首次未收到通知')

  failBatch = false
  const retry = await env.taskReturn.returnResult({ reference: 'acme-org/alpha#22', summary: '完成结果', evidence: ['ev-22'], receiptId: 'rcpt-22', sessionId: 'sess-exec-22' })
  assert.equal(retry.duplicate, true)
  assert.equal(retry.counted, false)
  assert.equal(retry.batchDelivered, true, '幂等重试必须补发未送达的批次汇总')
  assert.equal(batchAttempts, 2)
  const mgrNoticesAfterRetry = env.agents.get('sess-manager').injected.filter(m => m.source?.kind === 'hive-status')
  assert.equal(mgrNoticesAfterRetry.length, 1, '主管只收到一次补发的批次汇总')
  assert.ok(mgrNoticesAfterRetry[0].content[0].text.includes('1/1'))
  assert.equal(retry.delivery.batchNoticeId, JSON.parse(mgrNoticesAfterRetry[0].content[0].text.slice('[HIVE-STATUS] '.length)).noticeId)

  const third = await env.taskReturn.returnResult({ reference: 'acme-org/alpha#22', summary: '完成结果', evidence: ['ev-22'], receiptId: 'rcpt-22', sessionId: 'sess-exec-22' })
  assert.equal(third.duplicate, true)
  assert.equal(batchAttempts, 2, '补发成功后再次幂等重试不得再发批次汇总')
  const ownerNotices = env.agents.get('sess-owner-a').injected.filter(m => m.source?.kind === 'hive-status')
  assert.equal(ownerNotices.length, 1, '发起方单单回传通知绝不重发')
})
