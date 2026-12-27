import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { executeTakeover, executeExternalChangeCheck, executeProgressQuery } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { collectReadyQueue, partitionReadyQueue } from '../../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { dependencyContentDigest } from '../../plugin/dsh-ghost-hive/lib/artifact-dependency.js'
import { fakeAgent, issueFor, reader, refsOf, setup } from './helpers.mjs'

test('a native completion dependency unblocks only after an agreed completion plus a fresh successful round; wrong closes, cancellation and unknown evidence wait', async () => {
  const { root, file, space, intakeStore, listSpaces, workspaceRegistry } = setup()
  const refs = refsOf(100, 101, 102, 103)
  const issues = new Map([
    [refs[100].key, issueFor(refs[100], { title: '迭代 A', subIssues: [refs[101], refs[102], refs[103]].map(ref => ({ ...ref, state: 'OPEN' })) })],
    [refs[101].key, issueFor(refs[101], { title: '上游' })],
    [refs[102].key, issueFor(refs[102], { title: '下游', blockedBy: [{ ...refs[101], state: 'OPEN' }], blockedByTotal: 1 })],
    [refs[103].key, issueFor(refs[103], { title: '独立项' })],
  ])
  const readIssue = reader(issues)
  const agent = text => fakeAgent(text)
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: agent('接管 acme-org/service-alpha#100 并开工'), reference: 'acme-org/service-alpha#100' })
  const upTitle = issues.get(refs[101].key).title
  const mutate = (overrides) => {
    const body = overrides.body
    issues.set(refs[101].key, issueFor(refs[101], {
      title: upTitle, body, bodyExcerpt: body,
      contentDigest: dependencyContentDigest({ title: upTitle, body }), ...overrides,
    }))
  }
  const changedBody = '## 要构建什么\n基础正文。\n新增功能：必须支持导出。'
  mutate({ body: changedBody })
  await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, executionStore, readIssue, agent: agent('核对 acme-org/service-alpha#100 外部变更'), reference: 'acme-org/service-alpha#100' })
  const down = () => intakeStore.getTakeover(refs[100]).plan.items.find(item => item.key === refs[102].key)
  assert.equal(intakeStore.getTakeover(refs[100]).plan.items.find(item => item.key === refs[101].key).requirementRevision, 2)
  assert.equal(down().replanBlocked[0].requiredRevision, 2)
  assert.equal(partitionReadyQueue(collectReadyQueue(intakeStore.listTakeovers())).dispatchable.some(entry => entry.key === refs[102].key), false)

  const acquired = executionStore.acquireSeat({ space, intake: intakeStore.getTakeover(refs[101]), slot: { slotId: 'slot-101', status: 'granted', spaceId: space.id, issueKey: refs[101].key } })
  executionStore.update(acquired.record.id, next => {
    next.sessionId = 'session-101'
    next.originalSessionId = 'session-101'
    next.sessions.push({ sessionId: 'session-101', reason: 'initial', replaces: null })
    next.deliveries.push({ id: 'round-rev2-completed', sessionId: 'session-101', requestedAt: 't', acceptedAt: 't', userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', status: 'observed', error: null, iteration: { iterationKey: refs[100].key, revision: 2 } })
    next.seats.at(-1).deliveryId = 'round-rev2-completed'
  })
  const query = () => executeProgressQuery({ listSpaces, workspaceRegistry, intakeStore, executionStore, readIssue, agent: agent('查询 acme-org/service-alpha#100 进度'), reference: 'acme-org/service-alpha#100' })
  const dispatchable = () => partitionReadyQueue(collectReadyQueue(intakeStore.listTakeovers())).dispatchable.map(entry => entry.key)

  // Cancellation (NOT_PLANNED) never releases the dependent.
  mutate({ body: issues.get(refs[101].key).body, state: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt: '2026-12-22T00:00:00Z' })
  await query()
  assert.equal(down().replanBlocked.length, 1)
  assert.equal(down().dependencyDetails[0].status, 'waiting')
  assert.equal(dispatchable().includes(refs[102].key), false)

  // A close with an unknown reason is not success.
  mutate({ body: issues.get(refs[101].key).body, state: 'CLOSED', stateReason: null, closedAt: '2026-12-22T00:00:00Z' })
  await query()
  assert.equal(down().replanBlocked.length, 1)
  assert.equal(down().dependencyDetails[0].status, 'unknown')
  assert.equal(dispatchable().includes(refs[102].key), false)

  // COMPLETED with an unchecked required acceptance item is a mistaken close, not delivery.
  mutate({ body: changedBody + '\n## 验收标准\n- [ ] 仍需完成的关键项', state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-22T00:00:00Z' })
  await query()
  assert.equal(down().replanBlocked.length, 1)
  assert.equal(down().dependencyDetails[0].status, 'waiting')
  assert.equal(dispatchable().includes(refs[102].key), false)

  // Real agreed completion plus the fresh rev-2 round clears the block.
  mutate({ body: changedBody, state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-22T00:00:00Z' })
  const cleared = await query()
  assert.equal(down().replanBlocked, undefined)
  assert.equal(down().executableScope, 'ready')
  assert.equal(down().queue.ready, true)
  assert.deepEqual(cleared.replan.direct, [])
  assert.deepEqual(cleared.replan.dependents, [])
  assert.ok(dispatchable().includes(refs[102].key))
  assert.ok(dispatchable().includes(refs[103].key))
  const readyAt = down().queue.readyAt

  // Repeated events and a full restart never re-dispatch or bump the revision again.
  const again = await query()
  assert.equal(again.replan, null)
  assert.equal(down().queue.readyAt, readyAt)
  const restartedStore = openIntakeStore(file)
  const restartedExecutions = openExecutionStore(path.join(root, 'executions.json'))
  const restarted = await executeProgressQuery({ listSpaces, workspaceRegistry, intakeStore: restartedStore, executionStore: restartedExecutions, readIssue, agent: agent('查询 acme-org/service-alpha#100 进度'), reference: 'acme-org/service-alpha#100' })
  assert.equal(restarted.replan, null)
  const restartedDown = restartedStore.getTakeover(refs[100]).plan.items.find(item => item.key === refs[102].key)
  assert.equal(restartedDown.replanBlocked, undefined)
  assert.equal(restartedDown.queue.readyAt, readyAt)
  assert.equal(restartedDown.requirementRevision, 1)
  fs.rmSync(root, { recursive: true, force: true })
})
