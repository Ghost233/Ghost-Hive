#!/usr/bin/env node
// Isolated, model-free demonstration of Ghost-Hive #64 (T48): space pause, archive
// and unbind. Uses a temporary HOME/DSH_HOME/Documents tree, the real space/intake/
// execution/worktree stores, the real ready queue and the real capacity backfill.
// No network, no model, no Host, no GitHub, and no resource cleanup of any kind.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore, spaceLifecycleOf } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { collectReadyQueue, partitionReadyQueue } from '../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { openCapacityBackfill } from '../plugin/dsh-ghost-hive/lib/scheduler.js'
import { pauseSpace, archiveSpace, resumeSpace, unbindSpace } from '../plugin/dsh-ghost-hive/lib/lifecycle.js'

// The native registry records session membership per workspace (#19 path); the demo
// main session is a registered member of both seeded workspaces.
const nativeRegistry = {
  get: id => {
    if (id === 'ws-work') return { id, path: workDir, sessionIds: ['session-main-demo'] }
    if (id === 'ws-personal') return { id, path: personalDir, sessionIds: ['session-main-demo'] }
    return undefined
  },
}

function fakeAgent(text, cwd) {
  return {
    session: {
      id: 'session-main-demo',
      header: { id: 'session-main-demo', cwd },
      readEvents: async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } }],
    },
    model: { current: () => ({ provider: 'demo', model: 'demo' }) },
  }
}

const results = []
function check(id, description, condition, evidence = {}) {
  results.push({ id, description, pass: Boolean(condition), evidence })
  if (!condition) process.exitCode = 1
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-space-lifecycle-'))
const layout = { HOME: path.join(root, 'home'), DSH_HOME: path.join(root, 'dsh-home'), Documents: path.join(root, 'Documents') }
for (const dir of Object.values(layout)) fs.mkdirSync(dir, { recursive: true })
const stateDir = path.join(layout.DSH_HOME, 'data', 'dsh-ghost-hive')

const store = openHiveStore(path.join(stateDir, 'spaces.json'))
const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))

function workspace(id, dir) { return { id, title: path.basename(dir), path: dir } }
function repoFacts(dir) {
  return {
    gitRoot: dir, repoName: 'service',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
    devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    account: { status: 'unknown', reason: '隔离演示不发起认证' },
  }
}
function ref(number) {
  const repoKey = 'github.com/acme-org/service'
  return { host: 'github.com', owner: 'acme-org', repo: 'service', number, repoKey, key: repoKey + '#' + number, url: 'https://' + repoKey + '/issues/' + number }
}
const issueOf = target => ({ url: target.url, title: '工单 ' + target.number, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-22T00:00:00.000Z' })

// Two spaces, two ready+started tickets; work holds one live seat and one worktree.
const workDir = path.join(layout.Documents, 'deepseek-harness', 'service')
fs.mkdirSync(workDir, { recursive: true })
const work = store.createSpace({ name: '工作' })
store.bindWorkspace({ spaceId: work.id, workspace: workspace('ws-work', workDir), repoFacts: repoFacts(workDir) })
const personal = store.createSpace({ name: '个人' })
const personalDir = path.join(layout.Documents, 'deepseek-harness', 'personal')
fs.mkdirSync(personalDir, { recursive: true })
store.bindWorkspace({ spaceId: personal.id, workspace: workspace('ws-personal', personalDir), repoFacts: repoFacts(personalDir) })

const main = ref(101)
const side = ref(102)
intakeStore.takeOver({ space: work, ref: main, issue: issueOf(main), sessionId: 'session-main', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0 } })
intakeStore.takeOver({ space: personal, ref: side, issue: issueOf(side), sessionId: 'session-personal', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0 } })
const dispatchCalls = []
const dispatch = async ({ space, intake, slot }) => {
  dispatchCalls.push(intake.repoKey + '#' + intake.number)
  const { record } = executionStore.acquireSeat({ space, intake, slot })
  executionStore.update(record.id, next => { next.deliveries.push({ id: 'delivery-' + intake.number, sessionId: 'session-exec', requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null }) })
  return executionStore.getById(record.id)
}
const openBackfill = () => openCapacityBackfill({
  intakeStore, executionStore, dispatch, capacity: 10,
  spaceLifecycle: spaceId => spaceLifecycleOf(store.getSpace(spaceId)),
  resolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
})
const lifecycleOf = spaceId => spaceLifecycleOf(store.getSpace(spaceId))
const viewQueue = () => partitionReadyQueue(collectReadyQueue(intakeStore.listTakeovers()), { spaceLifecycle: lifecycleOf })

// Baseline: both spaces dispatch.
const baseline = await openBackfill().tick()
check('L01', '基线：两个空间的已开工就绪单都参与补位', baseline.granted.length === 2, { granted: baseline.granted })

// Pause 工作: no dispatch, no auto-advance; 个人 keeps going.
await pauseSpace({ store, workspaceRegistry: nativeRegistry, spaceId: work.id, reason: '现场冻结，先明确在途去向', agent: fakeAgent('暂停空间 工作，现场冻结，先明确在途去向', workDir) })
const pausedView = viewQueue()
check('L02', '暂停后空间仍在默认视图且绑定配置保留', store.listSpaces().some(space => space.id === work.id) && store.getSpace(work.id).repo.workspaceId === 'ws-work', { lifecycle: store.getSpace(work.id).lifecycle })
check('L03', '暂停空间的就绪单进入已暂缓并写明原因，不再可派发', pausedView.dispatchable.every(entry => entry.spaceId !== work.id) && pausedView.held.some(entry => entry.spaceId === work.id && entry.dispatchReason === '空间已暂停，停止自动推进'), { held: pausedView.held.map(entry => [entry.key, entry.dispatchReason]) })
check('L04', '暂停空间停止自动推进：补位不派单', (await openBackfill().tick()).granted.length === 0 && dispatchCalls.length === 2, { dispatchCalls: [...dispatchCalls] })
const extra = ref(103)
intakeStore.takeOver({ space: personal, ref: extra, issue: issueOf(extra), sessionId: 'session-personal', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0 } })
const afterPersonalQueue = viewQueue()
check('L05', '其他空间继续：个人空间的新就绪单不受暂停空间影响，正常可派发', afterPersonalQueue.dispatchable.some(entry => entry.key === extra.key && entry.spaceId === personal.id) && afterPersonalQueue.dispatchable.every(entry => entry.spaceId !== work.id), { dispatchable: afterPersonalQueue.dispatchable.map(entry => entry.key) })

// Resume then archive: archived leaves the default view and never schedules.
await resumeSpace({ store, workspaceRegistry: nativeRegistry, spaceId: work.id, agent: fakeAgent('恢复空间 工作', workDir) })
const resumedView = viewQueue()
{
  const gs1 = store.getSpace(work.id)
  let l06evidence = {}
  let l06pass = false
  try {
    l06pass = spaceLifecycleOf(gs1) === 'active' && gs1.lifecycle.reason === null && resumedView.dispatchable.some(entry => entry.key === main.key)
    l06evidence = { lifecycle: gs1.lifecycle, dispatchable: resumedView.dispatchable.map(entry => entry.key) }
  } catch (error) {
    l06evidence = { crash: String(error), gs1: JSON.stringify(gs1 && { id: gs1.id, name: gs1.name, lifecycle: gs1.lifecycle }), all: store.listSpaces({ includeArchived: true }).map(s => ({ id: s.id, name: s.name, lifecycle: s.lifecycle ?? null })) }
  }
  check('L06', '恢复后暂停原因清空且重新进入可派发队列', l06pass, l06evidence)
}
await archiveSpace({ store, workspaceRegistry: nativeRegistry, spaceId: work.id, reason: '项目收尾', agent: fakeAgent('归档空间 工作，项目收尾', workDir) })
check('L07', '归档退出默认视图，includeArchived 可见且配置保留', !store.listSpaces().some(space => space.id === work.id) && store.listSpaces({ includeArchived: true }).find(space => space.id === work.id)?.repo.workspaceId === 'ws-work', {})
const archivedTick = await openBackfill().tick()
check('L08', '归档不再调度：归档空间的单不派发，其他空间照常补位', archivedTick.granted.every(key => key !== main.key) && viewQueue().dispatchable.every(entry => entry.spaceId !== work.id) && dispatchCalls.filter(call => call === main.key).length === 1, { granted: archivedTick.granted, dispatchCalls: [...dispatchCalls] })
check('L09', '归档空间的工单记录原样保留', intakeStore.getTakeover(main).title === '工单 101' && intakeStore.getTakeover(main).activity.filter(entry => entry.type === 'takeover').length === 1, {})

// Unbind refusal: in-flight destination unclear.
let refusal = null
try { await unbindSpace({ store, workspaceRegistry: nativeRegistry, intakeStore, executionStore, worktreeStore, spaceId: work.id, agent: fakeAgent('解除绑定空间 工作', workDir) }) } catch (error) { refusal = error }
check('L10', '在途工单去向未明确时解除绑定被拒绝并列出在途项', refusal?.code === 'IN_FLIGHT_DESTINATION_REQUIRED' && String(refusal.message).includes(main.key), { code: refusal?.code, message: String(refusal?.message ?? '').slice(0, 120) })
check('L11', '被拒绝后空间登记仍在', Boolean(store.getSpace(work.id)), {})

// Unbind with a stated destination: only the space record goes away.
worktreeStore.register({ spaceId: work.id, repoKey: main.repoKey, number: main.number, path: path.join(root, 'wt-101'), repoIdentity: workDir, branch: 'issue/101', baseRef: 'refs/remotes/origin/dev', baseCommit: 'f'.repeat(40) })
const unbound = await unbindSpace({ store, workspaceRegistry: nativeRegistry, intakeStore, executionStore, worktreeStore, spaceId: work.id, agent: fakeAgent('解除绑定空间 工作，#101 由新空间接管，原执行会话与工作树保留', workDir) })
check('L12', '明确去向后解除绑定成功且仅移除空间登记', unbound.removed.id === work.id && store.getSpace(work.id) === undefined, {})
check('L13', '工单/执行登记/工作树登记全部保留，未做任何资源清理', unbound.preserved.intakes === 1 && unbound.preserved.executions === 1 && unbound.preserved.worktrees === 1, { preserved: unbound.preserved })
const ticketAfter = intakeStore.getTakeover(main)
check('L14', '在途工单上记录了明确去向（只追加流水）', ticketAfter.activity.at(-1).type === 'space-unbound' && ticketAfter.activity.at(-1).disposition.includes('#101'), { lastActivity: ticketAfter.activity.at(-1) })

// Restart persistence: reopen every store from disk.
const reopened = {
  store: openHiveStore(path.join(stateDir, 'spaces.json')),
  intakeStore: openIntakeStore(path.join(stateDir, 'intakes.json')),
  executionStore: openExecutionStore(path.join(stateDir, 'executions.json')),
  worktreeStore: openWorktreeStore(path.join(stateDir, 'worktrees.json')),
}
check('L15', '重启后：空间已移除，工单/执行/工作树登记仍在', reopened.store.getSpace(work.id) === undefined && reopened.intakeStore.listTakeovers().length === 3 && reopened.executionStore.list().length === 3 && reopened.worktreeStore.list().length === 1, { intakes: reopened.intakeStore.listTakeovers().length, executions: reopened.executionStore.list().length, worktrees: reopened.worktreeStore.list().length })
const rebound = reopened.store.createSpace({ name: '新工作' })
reopened.store.bindWorkspace({ spaceId: rebound.id, workspace: workspace('ws-work', workDir), repoFacts: repoFacts(workDir) })
check('L16', '移除后的工作区可重新绑定到新空间', reopened.store.getSpace(rebound.id).repo.workspaceId === 'ws-work', {})

const evidencePath = path.join(layout.Documents, 'space-lifecycle-evidence.json')
fs.writeFileSync(evidencePath, JSON.stringify({ schema: 'dsh-ghost-hive.space-lifecycle-evidence.v1', task: 'Ghost-Hive#64 · T48', isolated: layout, checks: results }, null, 2) + '\n')

for (const item of results) process.stdout.write((item.pass ? 'PASS ' : 'FAIL ') + item.id + ' ' + item.description + '\n')
process.stdout.write('\n隔离目录：' + root + '\n证据文件：' + evidencePath + '\n')
if (process.exitCode) process.stdout.write('\n存在失败项，请查看上方输出。\n')
else process.stdout.write('\n全部检查通过：暂停停派、归档退视、解除绑定只移除空间登记且保留全部现场。\n')
