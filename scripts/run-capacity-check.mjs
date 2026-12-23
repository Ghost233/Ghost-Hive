#!/usr/bin/env node
// Isolated, model-free demonstration of T20b capacity and dynamic backfill.
// Uses a temporary HOME/DSH_HOME/Documents tree, the real intake store, the real
// ready queue and the real execution seat store. No network, model or Host.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { collectReadyQueue, partitionReadyQueue } from '../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { DEFAULT_CAPACITY, openCapacityLedger, planCapacity } from '../plugin/dsh-ghost-hive/lib/capacity.js'

const results = []
function check(id, description, condition, evidence = {}) {
  results.push({ id, description, pass: Boolean(condition), evidence })
  if (!condition) process.exitCode = 1
}
const keys = items => items.map(item => item.key)

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-capacity-'))
const layout = { HOME: path.join(root, 'home'), DSH_HOME: path.join(root, 'dsh-home'), Documents: path.join(root, 'Documents') }
for (const dir of Object.values(layout)) fs.mkdirSync(dir, { recursive: true })
const stateDir = path.join(layout.DSH_HOME, 'data', 'dsh-ghost-hive')

const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
const spaces = { 'space-a': { id: 'space-a', name: '工作' }, 'space-b': { id: 'space-b', name: '个人' } }
function ref(repo, number) {
  const repoKey = 'github.com/acme-org/' + repo
  return { host: 'github.com', owner: 'acme-org', repo, number, repoKey, key: repoKey + '#' + number, url: 'https://' + repoKey + '/issues/' + number }
}
const issue = r => ({ url: r.url, title: '工单 ' + r.number, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: '2026-12-21T00:00:00.000Z' })
const alpha = Array.from({ length: 8 }, (_, index) => ref('service-alpha', index + 1))
const beta = Array.from({ length: 6 }, (_, index) => ref('service-beta', index + 1))
for (const r of alpha) intakeStore.takeOver({ space: spaces['space-a'], ref: r, issue: issue(r), sessionId: 'session-a', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0 } })
for (const r of beta) intakeStore.takeOver({ space: spaces['space-b'], ref: r, issue: issue(r), sessionId: 'session-b', startRequested: true, queue: { ready: true, blockers: [], manualPriority: 0 } })

const records = intakeStore.listTakeovers()
const recordByKey = new Map(records.map(record => [record.repoKey + '#' + record.number, record]))
const queue = partitionReadyQueue(collectReadyQueue(records)).dispatchable
const orderedKeys = keys(queue)
function seatInput(entry, slot) {
  const record = recordByKey.get(entry.key)
  return { space: { id: record.spaceId, name: record.spaceName }, intake: record, slot }
}
const heldRecords = store => store.list().filter(record => record.seats.at(-1)?.status === 'held')

// Scenario A: one global ten-seat pool and one-at-a-time backfill.
const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
const ledger = openCapacityLedger({ executionStore, capacity: DEFAULT_CAPACITY })
const first = ledger.plan(queue)
check('D1', '默认十席且跨空间共用，首批最多十项', first.capacity === 10 && first.granted.length === 10 && first.remaining === 0, { capacity: first.capacity, granted: keys(first.granted) })
for (const entry of first.granted) executionStore.acquireSeat(seatInput(entry, entry.slot))
check('D2', '十席已满时不再派单', ledger.snapshot().occupied === 10 && ledger.plan(queue).granted.length === 0, { occupied: ledger.snapshot().occupied, held: ledger.held().map(item => item.issueKey) })
const releaseTarget = executionStore.list()[2]
executionStore.releaseSeat(releaseTarget.id, { reason: 'demo-turn-settled' })
const afterOneRelease = ledger.plan(queue.filter(entry => entry.key !== releaseTarget.issueKey))
check('D3', '释放一席只补一单，不等整批', afterOneRelease.backfilled === 1 && afterOneRelease.granted[0].key === queue[10].key, { released: releaseTarget.issueKey, granted: keys(afterOneRelease.granted), expectedNext: queue[10].key })
executionStore.acquireSeat(seatInput(afterOneRelease.granted[0], afterOneRelease.granted[0].slot))
check('D4', '补位后重新回到十席', ledger.snapshot().occupied === 10, { occupied: ledger.snapshot().occupied })

// Scenario B: shrink 10 to 5 without preemption, then backfill only below five.
const beforeShrink = heldRecords(executionStore).map(record => record.seats.at(-1).id)
const shrunk = ledger.setCapacity(5)
const afterShrink = heldRecords(executionStore).map(record => record.seats.at(-1).id)
check('D5', '十席在跑时降到五席，不抢停', shrunk.capacity === 5 && shrunk.occupied === 10 && JSON.stringify(afterShrink) === JSON.stringify(beforeShrink), { capacity: shrunk.capacity, occupied: shrunk.occupied, sameHeldSeats: JSON.stringify(afterShrink) === JSON.stringify(beforeShrink) })
check('D6', '占用超过上限时不补位', ledger.plan(queue).granted.length === 0, { granted: keys(ledger.plan(queue).granted) })
for (const record of heldRecords(executionStore).slice(0, 5)) executionStore.releaseSeat(record.id, { reason: 'demo-release' })
check('D7', '剩五席（等于上限）仍不补', ledger.snapshot().occupied === 5 && ledger.plan(queue).granted.length === 0, { occupied: ledger.snapshot().occupied, free: ledger.snapshot().free })
executionStore.releaseSeat(heldRecords(executionStore)[0].id, { reason: 'demo-release' })
const atFour = ledger.plan(queue)
check('D8', '剩四席才补一席', atFour.occupied === 4 && atFour.backfilled === 1, { occupied: atFour.occupied, granted: keys(atFour.granted) })

// Scenario C: an exclusive resource conflict skips only that item.
const conflictStore = openExecutionStore(path.join(stateDir, 'conflict-executions.json'))
const conflictLedger = openCapacityLedger({ executionStore: conflictStore, capacity: 2 })
const holder = queue[0]
const holderPlan = planCapacity({ capacity: 1, candidates: [{ ...holder, resources: ['postgres:5433'] }] })
conflictStore.acquireSeat(seatInput(holder, holderPlan.granted[0].slot))
const conflictPlan = conflictLedger.plan([
  { ...queue[1], resources: ['postgres:5433'] },
  { ...queue[2] },
  { ...queue[3], resources: ['postgres:5433'] },
])
check('D9', '独占资源冲突只跳过该项，独立任务仍运行', keys(conflictPlan.granted).join(',') === queue[2].key && conflictPlan.skipped.map(item => item.reason).join(',') === 'exclusive,exclusive', { holder: holder.key, granted: keys(conflictPlan.granted), skipped: conflictPlan.skipped.map(item => item.reason) })

// Scenario D: two spaces fight for the last seat; swapping spaces must not change the winner.
const orderStore = openExecutionStore(path.join(stateDir, 'ordering-executions.json'))
const orderLedger = openCapacityLedger({ executionStore: orderStore, capacity: 1 })
const inA = queue.find(entry => entry.spaceId === 'space-a')
const inB = queue.find(entry => entry.spaceId === 'space-b')
const earlier = queue.indexOf(inA) < queue.indexOf(inB) ? inA : inB
const later = earlier === inA ? inB : inA
const base = orderLedger.plan([earlier, later])
const swapped = orderLedger.plan([{ ...earlier, spaceId: later.spaceId, spaceName: later.spaceName }, { ...later, spaceId: earlier.spaceId, spaceName: earlier.spaceName }])
const reversed = orderLedger.plan([later, earlier])
check('D10', '两空间争最后一席只派全局排序胜者', base.granted.length === 1 && base.granted[0].key === earlier.key, { candidates: [earlier.key, later.key], winner: keys(base.granted) })
check('D11', '交换空间归属后仍是同一全局胜者', swapped.granted.length === 1 && swapped.granted[0].key === earlier.key, { swapped: [{ key: earlier.key, spaceId: later.spaceId }, { key: later.key, spaceId: earlier.spaceId }], winner: keys(swapped.granted) })
check('D12', '调换队列先后则改由新的全局队首获胜', reversed.granted.length === 1 && reversed.granted[0].key === later.key, { candidates: [later.key, earlier.key], winner: keys(reversed.granted) })

// Plain checks that the planner has no per-repo cap and no double seat.
const flat = Array.from({ length: 12 }, (_, index) => ({ key: 'github.com/acme-org/service-alpha#' + (index + 1), repoKey: 'github.com/acme-org/service-alpha', number: index + 1, spaceId: 'space-a', ready: true, startRequested: true, dispatchable: true }))
const flatPlan = planCapacity({ candidates: flat })
check('P1', '无单仓上限或空间预留：同一空间同一仓可占满十席', flatPlan.granted.length === 10, { granted: flatPlan.granted.length, space: 'space-a' })
const collaboration = planCapacity({ candidates: [flat[0], flat[0], { ...flat[1], collaborationOf: flat[0].key }] })
check('P2', '内部协作不重复占位', collaboration.granted.length === 1 && collaboration.covered.length === 2, { granted: keys(collaboration.granted), covered: collaboration.covered.map(item => item.covers) })

const evidence = {
  isolated: layout,
  queueOrder: orderedKeys,
  defaultCapacity: DEFAULT_CAPACITY,
  shrunkCapacity: ledger.capacity,
  checks: results,
}
const evidencePath = path.join(layout.Documents, 'capacity-evidence.json')
fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n')

for (const item of results) process.stdout.write((item.pass ? 'PASS ' : 'FAIL ') + item.id + ' ' + item.description + '\n')
process.stdout.write('\n隔离目录：' + root + '\n证据文件：' + evidencePath + '\n')
if (process.exitCode) process.stdout.write('\n存在失败项，请查看上方输出。\n')
else process.stdout.write('\n全部检查通过：全局十席、逐席补位、资源冲突跳过、缩容不抢停。\n')
