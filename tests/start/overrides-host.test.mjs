import test from 'node:test'
import assert from 'node:assert/strict'
import { createStartHost, REPO } from './host-fixture.mjs'

test('isolated Host: repository action rule widens manual global only for that repository, task rule tightens one task', async (t) => {
  // Global starts in manual. A repository action rule widens only start in REPO.
  const widened = createStartHost(t)
  widened.policyStore.setMode({ scope: 'repo', id: REPO }, 'full', { action: 'start' })
  const repoIssue = widened.addIssue(21, { text: '接管 acme/repo#21 并开工。' })
  const first = await widened.capacityService.tick()
  assert.deepEqual(first.granted, [repoIssue.key])
  assert.equal(first.skipped.find(item => item.key === repoIssue.key), undefined)
  assert.equal(widened.policyStore.history()[0].decision.modeSource, 'repo')
  assert.equal(widened.policyStore.history()[0].decision.modeSourceRule, 'repo:action')

  // Under global full, tightening the task rule sends only that task to human confirmation.
  const tightened = createStartHost(t, { mode: 'full' })
  const task = tightened.addIssue(22, { text: '接管 acme/repo#22 并开工。' })
  const sibling = tightened.addIssue(23, { text: '接管 acme/repo#23 并开工。' })
  tightened.policyStore.setMode({ scope: 'task', id: task.key }, 'manual', { action: 'start' })
  const second = await tightened.capacityService.tick()
  assert.deepEqual(second.granted, [sibling.key])
  const waiting = second.skipped.find(item => item.key === task.key)
  assert.equal(waiting?.reason, 'authorization-confirmation-required')
  assert.equal(waiting?.detail, 'manual-confirmation-required')
  assert.equal(tightened.controller.calls.prompted.length, 1)
  assert.equal(tightened.policyStore.history().at(-1).issueKey, sibling.key)
  assert.equal(tightened.policyStore.history().at(-1).decision.modeSourceRule, 'global:default')
  await tightened.capacityService.syncIssue(REPO, 23)
  await tightened.authorization.manualDecision(task.key, 'approved', tightened.records)
  const third = await tightened.capacityService.tick()
  assert.deepEqual(third.granted, [task.key], JSON.stringify(third))
  assert.equal(tightened.controller.calls.prompted.length, 2)
  assert.equal(tightened.policyStore.history().at(-1).issueKey, task.key)
  assert.equal(tightened.policyStore.history().at(-1).decision.modeSourceRule, 'task:action', 'the manual-approval dispatch audits its actual tightened source')
})

test('isolated Host: action-specific repository prohibition beats full task relaxation; removing it needs a fresh user start turn (#107)', async (t) => {
  const h = createStartHost(t, { mode: 'full' })
  const issue = h.addIssue(24, { text: '接管 acme/repo#24 并开工。' })
  h.policyStore.setMode({ scope: 'task', id: issue.key }, 'full', { action: 'start' })
  h.policyStore.setForbidden({ scope: 'repo', id: REPO }, true, { action: 'start' })
  const denied = await h.capacityService.tick()
  assert.deepEqual(denied.granted, [])
  const blocked = denied.skipped.find(item => item.key === issue.key)
  assert.equal(blocked?.reason, 'authorization-denied')
  assert.equal(blocked?.detail, 'forbidden')
  assert.equal(h.controller.calls.prompted.length, 0)
  await assert.rejects(h.authorization.manualDecision(issue.key, 'approved', h.records), error => error.code === 'START_FORBIDDEN')
  h.policyStore.setForbidden({ scope: 'repo', id: REPO }, false, { action: 'start' })
  // Removing only the repository prohibition removes the now-empty repo override; the task relaxation and global policy stay intact.
  assert.equal(h.policyStore.policy().repo[REPO], undefined)
  assert.equal(h.policyStore.policy().global.mode, 'full')
  assert.equal(h.policyStore.policy().task[issue.key].actions.start.mode, 'full')
  const allowed = await h.capacityService.tick()
  assert.deepEqual(allowed.granted, [], 'a denied action is not revived by relaxing the rule that denied it')
  assert.equal(allowed.skipped.find(item => item.key === issue.key)?.reason, 'authorization-denied')
  assert.equal(h.controller.calls.prompted.length, 0)
  // A fresh native user start turn changes the binding and is evaluated under the current policy.
  const sourceSession = h.controller.sessions.get('session-user-24')
  sourceSession.events.push(
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
    { seq: 5, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接管 acme/repo#24 并开工。' }] } },
    { seq: 6, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  )
  sourceSession.state.cursor = 6
  Object.assign(issue.record.startIntent, { requestedAt: new Date().toISOString(), source: { userSeq: 5, turnSeq: 4, turn: 2 } })
  const rebound = await h.capacityService.tick()
  assert.deepEqual(rebound.granted, [issue.key])
  assert.equal(h.controller.calls.prompted.length, 1)
  assert.equal(h.policyStore.history().at(-1).decision.modeSourceRule, 'task:action')
})
