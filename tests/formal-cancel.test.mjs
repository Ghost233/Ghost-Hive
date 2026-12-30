import { cancelBoardIssues } from '../plugin/dsh-ghost-hive/lib/formal-cancellation.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { buildBoardSnapshot } from '../plugin/dsh-ghost-hive/lib/board.js'
import { HiveRemoteService } from '../plugin/dsh-ghost-hive/lib/service.js'

const spaceId = 'sp'
const repoKey = 'github.com/acme/app'
const target = number => ({ spaceId, repoKey, number })
const ref = number => ({ ...target(number), host: 'github.com', owner: 'acme', repo: 'app', key: `${repoKey}#${number}` })
const request = (...ids) => ({ targets: ids.map(target), confirmed: true, reason: '范围已调整', closeGitHub: false })
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'formal-cancel-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'intakes.json')
  const repo = { workspaceId: 'ws', workspacePath: root, remote: { host: 'github.com', owner: 'acme', repo: 'app' } }
  const space = { id: spaceId, name: 'Example', repo }
  const intakeStore = openIntakeStore(file)
  const records = new Map()
  const service = { intakeStore, store: { getSpace: id => id === spaceId && space },
    registry: { list: () => [{ id: 'ws', path: root }] }, executionStore: { getByIssue: (_, n) => records.get(n) } }
  const take = (number, plan) => intakeStore.takeOver({ space, ref: ref(number), sessionId: 'mgr', startRequested: true, plan,
    issue: { title: `Task ${number}`, url: `https://github.com/acme/app/issues/${number}`, state: 'OPEN', labels: [], body: '' }, queue: { ready: true } })
  const board = () => buildBoardSnapshot({ spaces: [space], intakes: openIntakeStore(file).listTakeovers() })
  return { service, take, records, board, get: n => intakeStore.getTakeover(ref(n)), cancel: input => HiveRemoteService.prototype.cancelIssues.call(service, input) }
}

test('confirmed cancellation survives reload, preserves activity and does not complete or hide unrelated work', async t => {
  const f = setup(t)
  f.take(24); f.take(531); f.take(100)
  assert.equal(f.board().rows[0].controls.cancel.allowed, true)
  await assert.rejects(f.cancel({ ...request(24), confirmed: false }))
  await assert.rejects(f.cancel({ ...request(24), closeGitHub: 'true' }))
  assert.equal(f.board().rows.length, 3)
  const batch = await f.cancel(request(24, 531, 24))
  assert.deepEqual(batch.items.map(i => [i.number, i.status, i.github]), [[24, 'cancelled', 'skipped'], [531, 'cancelled', 'skipped']])
  const view = f.board()
  assert.deepEqual(view.rows.map(r => r.number), [100])
  assert.equal(view.cancelledRows.length, 2)
  assert.ok(view.cancelledRows.every(r => !r.actionable && r.cancelledAt && r.cancelReason === '范围已调整' && r.issueState === 'OPEN'))
  assert.equal(view.metrics.completedToday, 0)
  assert.equal(f.get(24).startIntent.requested, false)
  assert.equal(f.get(24).queue.ready, false)
  const prior = f.get(24)
  assert.equal(prior.activity.at(-1).type, 'scope-cancelled')
  assert.equal((await f.cancel(request(24))).items[0].status, 'already-cancelled')
  assert.deepEqual(f.get(24), prior)
  assert.throws(() => f.take(24), /取消/)
})

test('a foreign target and an unconfirmed stop cannot cancel other tasks or release seats', async t => {
  const f = setup(t)
  f.take(1); f.take(2); f.take(3)
  f.records.set(2, {id:'exe', spaceId, sessionId:'live', seats:[{ status: 'held' }]})
  f.service.stopIssue = async () => ({ stopped: true, quiescence: 'pending', seat: 'held' })
  const input = request(1, 2, 3)
  input.targets[0].spaceId = 'foreign'
  assert.deepEqual((await f.cancel(input)).items.map(i => i.status), ['blocked', 'blocked', 'cancelled'])
  assert.equal(f.board().rows.length, 2)
  assert.equal(f.get(2).startIntent.requested, true)
})

test('planned child and root are cancelled independently, with an untouched sibling', async t => {
  const f = setup(t)
  const { intakeStore } = f.service
  const items = [1, 2, 3].map(n => ({ ...ref(n), role: n === 1 ? 'root' : 'child', included: true, queue: { ready: true } }))
  const issue = n => ({ title: `Issue ${n}`, url: `https://github.com/acme/app/issues/${n}`, state: 'OPEN', labels: [] })
  intakeStore.takeOverPlan({ space: f.service.store.getSpace(spaceId), rootRef: ref(1), rootIssue: issue(1), sessionId: 'mgr',
    plan: { version: 1, items }, included: items.slice(1).map(item => ({ item, ref: ref(item.number), issue: issue(item.number) })) })
  const sibling = f.get(3)
  assert.equal((await f.cancel(request(2))).items[0].status, 'cancelled')
  assert.equal(f.get(1).plan.items[1].included, false)
  assert.equal(f.get(1).plan.items[1].cancelled, true)
  assert.equal((await f.cancel(request(1))).items[0].status, 'cancelled')
  assert.deepEqual(f.get(3), sibling)
  assert.deepEqual(f.board().rows.map(row => row.number), [3])
  const child = f.board().rows[0]
  assert.equal(child.currentWork.code, 'held')
  assert.match(child.currentWork.reason, /主单已取消/)
  assert.equal(child.controls.continue.allowed, false)
  assert.equal(child.controls.cancel.allowed, true)
  assert.equal(f.board().metrics.pending, 0)
})

test('only explicit remote close initiates GitHub writes and a lost receipt cannot replay', async t => {
  const f = setup(t)
  f.take(1); f.take(2); f.take(3)
  const calls = []
  const close = async ({ record, assertCurrent }) => {
    assertCurrent()
    calls.push(record.number)
    assert.equal(f.get(record.number).scope.github, 'unknown')
    assert.equal(f.board().rows.length, 0)
    if (record.number === 2) throw new Error('lost response')
    return { github: record.number === 1 ? 'closed' : 'failed', reason: '远端拒绝' }
  }
  const input = { ...request(1, 2, 3), closeGitHub: true }
  const result = await cancelBoardIssues(f.service, input, undefined, close)
  assert.deepEqual(result.items.map(item => item.github), ['closed', 'unknown', 'failed'])
  assert.deepEqual(result.items.map(item => item.status), Array(3).fill('cancelled'))
  assert.equal(f.board().cancelledRows.find(row => row.number === 3).github, 'failed')
  assert.equal(f.board().metrics.completedToday, 0)
  await cancelBoardIssues(f.service, input, undefined, close)
  assert.deepEqual(calls, [1, 2, 3])
})

test('standalone cancellation waits for native settlement and retains ownership evidence', async t => {
  const f = setup(t)
  const standalone = { version: 1, kind: 'business-repo-standalone', repoKey, workspaceId: 'ws', ownerId: 'o', managerRole: 'repo-owner', initiatedBy: { kind: 'ordinary-main', workspaceId: 'ws', sessionId: 's' } }
  f.service.intakeStore.takeOver({ space: f.service.store.getSpace(spaceId), ref: ref(531), sessionId: 's', standalone, claimMainSession: false,
    issue: { title: 'Independent', url: 'https://github.com/acme/app/issues/531', state: 'OPEN' } })
  const execution = { id: 'exec', spaceId, sessionId: 'live', seats: [{ status: 'held' }] }
  f.records.set(531, execution)
  f.service.stopIssue = async (key, number) => {
    assert.deepEqual([key, number], [repoKey, 531])
    assert.equal(f.get(number).scope, undefined)
    execution.seats[0].status = 'released'
    return { stopped: true, seat: 'released', quiescence: 'settled' }
  }
  assert.equal((await f.cancel(request(531))).items[0].status, 'cancelled')
  assert.equal(f.get(531).standalone.ownerId, 'o')
})

test('stop cannot commit over new participants, a rebound session or a held seat', async t => {
  const f = setup(t)
  for (const n of [1, 2, 3]) {
    f.take(n)
    f.records.set(n, { id: 'exec' + n, sessionId: 'first', spaceId, seats: [{ status: 'held' }] })
  }
  let assigned = false
  f.service.participationStore = { getIssue: key => assigned && key === ref(1).key ? { assignments: [{ kind: 'participant', status: 'assigned' }] } : null }
  f.service.stopIssue = async (_, n) => {
    assigned = true
    f.records.set(n, { ...f.records.get(n), sessionId: n === 2 ? 'other' : 'first', seats: [{ status: 'released' }] })
    return { stopped: true, quiescence: 'settled', seat: n === 3 ? 'held' : 'released' }
  }
  assert.deepEqual((await f.cancel(request(1, 2, 3))).items.map(i => i.status), ['blocked', 'blocked', 'blocked'])
  assert.equal(f.board().cancelledRows.length, 0)
})

test('a cancelled child missing from an earlier plan cannot abort sibling takeover', async t => {
  const f = setup(t)
  const items = [1, 2, 3].map(n => ({ ...ref(n), role: n === 1 ? 'root' : 'child', included: true }))
  const issue = n => ({ title: `Issue ${n}`, url: `https://github.com/acme/app/issues/${n}`, state: 'OPEN' })
  const takeover = (planItems, children) => f.service.intakeStore.takeOverPlan({
    space: f.service.store.getSpace(spaceId), rootRef: ref(1), rootIssue: issue(1), sessionId: 'mgr',
    plan: { version: 1, items: planItems }, included: children.map(item => ({ item, ref: ref(item.number), issue: issue(item.number) })),
  })
  takeover(items.slice(0, 1), [items[1]])
  assert.equal((await f.cancel(request(2))).items[0].status, 'cancelled')
  takeover(items, items.slice(1))
  assert.equal(f.get(1).plan.items[1].cancelled, true)
  assert.equal(f.get(2).scope.state, 'cancelled')
  assert.equal(f.get(3).parentKey, ref(1).key)
})

test('remote precheck and lost durable receipt report distinct outcomes', async t => {
  const f = setup(t)
  f.take(1); f.take(2)
  f.service.registry.list = () => []
  const cancel = n => cancelBoardIssues(f.service, { ...request(n), closeGitHub: true }, undefined, async () => ({ github: 'closed' }))
  assert.equal((await cancel(1)).items[0].github, 'failed')
  f.service.registry.list = () => [{ id: 'ws', path: f.service.store.getSpace(spaceId).repo.workspacePath }]
  f.service.intakeStore.recordCancellationClose = () => { throw new Error('disk') }
  assert.equal((await cancel(2)).items[0].github, 'unknown')
  assert.equal(f.get(2).scope.github, 'unknown')
})
