import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { executeTakeover, executeScopeAdjustment } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { collectReadyQueue, partitionReadyQueue } from '../../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { fakeAgent, issueFor, reader, refsOf, setup } from './helpers.mjs'

test('appending an independent ticket never invalidates it or replans untouched items, priorities and ready times', async () => {
  const { root, intakeStore, listSpaces, workspaceRegistry } = setup()
  const refs = refsOf(100, 101, 102, 103, 105, 110, 120)
  const issues = new Map([
    [refs[100].key, issueFor(refs[100], { title: '迭代 A', subIssues: [refs[101], refs[102], refs[103]].map(ref => ({ ...ref, state: 'OPEN' })) })],
    [refs[101].key, issueFor(refs[101], { title: '上游' })],
    [refs[102].key, issueFor(refs[102], { title: '下游', blockedBy: [{ ...refs[101], state: 'OPEN' }], blockedByTotal: 1 })],
    [refs[103].key, issueFor(refs[103], { title: '独立项' })],
    [refs[105].key, issueFor(refs[105], { title: '追加独立项' })],
    [refs[110].key, issueFor(refs[110], { title: '迭代 B', subIssues: [{ ...refs[120], state: 'OPEN' }] })],
    [refs[120].key, issueFor(refs[120], { title: 'B 独立项' })],
  ])
  const readIssue = reader(issues)
  const agent = text => fakeAgent(text)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: agent('接管 acme-org/service-alpha#100 并开工'), reference: 'acme-org/service-alpha#100' })
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: agent('接管 acme-org/service-alpha#110 并开工'), reference: 'acme-org/service-alpha#110' })
  intakeStore.setManualPriority({ repoKey: refs[101].repoKey, number: 101, priority: 9, sessionId: 'session-main-1' })
  intakeStore.setManualPriority({ repoKey: refs[103].repoKey, number: 103, priority: 4, sessionId: 'session-main-1' })

  const planBefore = intakeStore.getTakeover(refs[100]).plan
  const itemBefore = key => JSON.stringify(planBefore.items.find(item => item.key === key))
  const before101 = itemBefore(refs[101].key)
  const before102 = itemBefore(refs[102].key)
  const before103 = itemBefore(refs[103].key)
  const planBBefore = JSON.stringify(intakeStore.getTakeover(refs[110]).plan)
  const record101Before = JSON.stringify(intakeStore.getTakeover(refs[101]))
  const record103Before = JSON.stringify(intakeStore.getTakeover(refs[103]))
  const queueBefore = partitionReadyQueue(collectReadyQueue(intakeStore.listTakeovers()))
  assert.deepEqual(queueBefore.dispatchable.map(entry => entry.key), [refs[101].key, refs[103].key, refs[120].key])

  const result = await executeScopeAdjustment({
    listSpaces, workspaceRegistry, intakeStore, readIssue, agent: agent('acme-org/service-alpha#100 追加 #105'), reference: 'acme-org/service-alpha#100',
  })
  assert.equal(result.adjustments[0].changed, true)

  const planAfter = intakeStore.getTakeover(refs[100]).plan
  const itemAfter = key => JSON.stringify(planAfter.items.find(item => item.key === key))
  const appended = planAfter.items.find(item => item.key === refs[105].key)
  assert.equal(appended.requirementRevision, 1)
  assert.equal(appended.invalidated, undefined)
  assert.equal(appended.replanBlocked, undefined)
  assert.equal(result.replan?.direct?.includes(refs[105].key) ?? false, false)
  assert.equal(itemAfter(refs[101].key), before101)
  assert.equal(itemAfter(refs[102].key), before102)
  assert.equal(itemAfter(refs[103].key), before103)
  assert.equal(JSON.stringify(intakeStore.getTakeover(refs[110]).plan), planBBefore)
  assert.equal(JSON.stringify(intakeStore.getTakeover(refs[101])), record101Before)
  assert.equal(JSON.stringify(intakeStore.getTakeover(refs[103])), record103Before)

  const queueAfter = partitionReadyQueue(collectReadyQueue(intakeStore.listTakeovers()))
  assert.deepEqual(queueAfter.dispatchable.map(entry => entry.key), [refs[101].key, refs[103].key, refs[120].key])
  assert.equal(queueAfter.dispatchable[0].manualPriority, 9)
  assert.equal(queueAfter.dispatchable[1].manualPriority, 4)
  const waiting = queueAfter.waitingAuthorization.find(entry => entry.key === refs[105].key)
  assert.ok(waiting, 'appended item waits for its own explicit start intent, never silently dispatched')
  fs.rmSync(root, { recursive: true, force: true })
})

test('appending an upstream lets its existing dependent wait on the real condition instead of a fake revision block', async () => {
  const { root, intakeStore, listSpaces, workspaceRegistry } = setup()
  const refs = refsOf(100, 102, 103, 105)
  const issues = new Map([
    [refs[100].key, issueFor(refs[100], { title: '迭代 A', subIssues: [refs[102], refs[103]].map(ref => ({ ...ref, state: 'OPEN' })) })],
    [refs[103].key, issueFor(refs[103], { title: '独立项' })],
    [refs[102].key, issueFor(refs[102], { title: '依赖后来追加项的下游', blockedBy: [{ ...refs[105], state: 'OPEN' }], blockedByTotal: 1 })],
    [refs[105].key, issueFor(refs[105], { title: '后来追加的上游' })],
  ])
  const readIssue = reader(issues)
  const agent = text => fakeAgent(text)
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: agent('接管 acme-org/service-alpha#100 并开工'), reference: 'acme-org/service-alpha#100' })

  await executeScopeAdjustment({
    listSpaces, workspaceRegistry, intakeStore, readIssue, agent: agent('acme-org/service-alpha#100 追加 #105'), reference: 'acme-org/service-alpha#100',
  })
  const plan = intakeStore.getTakeover(refs[100]).plan
  const appended = plan.items.find(item => item.key === refs[105].key)
  const dependent = plan.items.find(item => item.key === refs[102].key)
  assert.equal(appended.requirementRevision, 1)
  assert.equal(appended.invalidated, undefined)
  assert.equal(dependent.executableScope, 'takeover-blocked')
  assert.equal(dependent.replanBlocked, undefined)
  assert.equal(dependent.dependencyDetails.find(detail => detail.key === refs[105].key).status, 'waiting')
  const queue = partitionReadyQueue(collectReadyQueue(intakeStore.listTakeovers()))
  assert.equal(queue.dispatchable.some(entry => entry.key === refs[102].key), false)
  assert.equal(queue.dispatchable.some(entry => entry.key === refs[105].key), false)
  assert.equal(queue.dispatchable.some(entry => entry.key === refs[103].key), true)
  fs.rmSync(root, { recursive: true, force: true })
})
