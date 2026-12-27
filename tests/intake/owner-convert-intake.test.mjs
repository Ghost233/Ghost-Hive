import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { executeTakeover } from '../../plugin/dsh-ghost-hive/lib/intake.js'

const REPO = 'github.com/acme-org/service-alpha'
const refOf = n => parseIssueReference(`acme-org/service-alpha#${n}`)
function spaceOf() {
  return { id: 'space-1', name: 'Alpha', multiRepoMode: false, repo: {
    workspaceId: 'ws-1', workspacePath: '/repo/service-alpha', repoName: 'service-alpha',
    remote: { name: 'origin', url: `https://${REPO}.git`, host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
    account: { status: 'verified', login: 'alice', host: 'github.com' }, devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-1', sessionId: 'session-owner-1' },
  } }
}
const agent = { session: { id: 'session-main-1', header: { id: 'session-main-1', cwd: '/repo/service-alpha' }, readEvents: async () => [
  { type: 'turn/start', seq: 1, data: { turn: 1 } },
  { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接管 acme-org/service-alpha#50 并开工' }] } },
] } }

async function seed(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-213-store-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const space = spaceOf()
  const intakeStore = openIntakeStore(path.join(dir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const ref = refOf(50)
  const issue = { key: ref.key, repoKey: REPO, number: 50, title: '独立单', body: '交付', bodyExcerpt: '交付', bodyTruncated: false, state: 'OPEN', labels: ['ready-for-agent'], url: ref.url, createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z', subIssues: [], blockedBy: [] }
  const workspaceRegistry = { get: id => id === 'ws-1' ? { id: 'ws-1', path: '/repo/service-alpha', sessionIds: ['session-main-1'] } : undefined, list: () => [{ id: 'ws-1', path: '/repo/service-alpha', sessionIds: ['session-main-1'] }] }
  await executeTakeover({ listSpaces: () => [space], workspaceRegistry, intakeStore, agent, reference: 'acme-org/service-alpha#50', readIssue: async () => issue })
  return { dir, space, intakeStore, executionStore, ref }
}

test('applyOwnerConvert atomically toggles summary and execution preserving start grant, queue snapshot and kindBefore across mergePlan', async t => {
  const { space, intakeStore, ref } = await seed(t)
  const before = intakeStore.getTakeover(ref)
  assert.equal(before.startIntent.requested, true)
  assert.equal(before.queue.ready, true)

  const toSummary = intakeStore.applyOwnerConvert({
    space, ref, targetKind: 'summary', sessionId: 'session-owner-1', now: '2026-12-26T01:00:00.000Z',
    evidence: { worktreeBaseline: { head: 'abc123', commits: [{ sha: 'abc123', subject: 'part' }], uncommitted: [{ status: 'M', path: 'a.js' }] } },
  })
  assert.equal(toSummary.changed, true)
  const mid = intakeStore.getTakeover(ref)
  assert.equal(mid.role, 'summary')
  assert.equal(mid.startIntent.requested, false)
  assert.equal(mid.queue.ready, false)
  assert.equal(mid.kindConversion.queueBefore.ready, true)

  assert.ok(toSummary.record)

  const back = intakeStore.applyOwnerConvert({
    space, ref, targetKind: 'execution', sessionId: 'session-owner-1', now: '2026-12-26T02:00:00.000Z',
    remaining: { instruction: '仅做剩余', completedCommits: ['abc123'], cancelledChildKeys: [] },
  })
  assert.equal(back.changed, true)
  const restored = intakeStore.getTakeover(ref)
  assert.notEqual(restored.role, 'summary')
  assert.equal(restored.startIntent.requested, true)
  assert.equal(restored.queue.ready, true)
  assert.equal(restored.remainingWork.instruction, '仅做剩余')
})

test('acquireSeat rejects summary role and cancelled scope at the lowest execution layer', async t => {
  const { space, intakeStore, executionStore, ref } = await seed(t)
  const slot = suffix => ({ slotId: `slot-${suffix}`, status: 'granted', spaceId: space.id, issueKey: ref.key, resources: [] })
  const original = intakeStore.getTakeover(ref)
  assert.throws(() => executionStore.acquireSeat({ space, intake: { ...original, role: 'summary' }, slot: slot('sum') }), e => e.code === 'SUMMARY_EXECUTION_FORBIDDEN')
  assert.throws(() => executionStore.acquireSeat({ space, intake: { ...original, scope: { state: 'cancelled' } }, slot: slot('can') }), e => e.code === 'EXECUTION_SCOPE_CANCELLED')
  // Real non-summary non-cancelled still acquires normally.
  const ok = executionStore.acquireSeat({ space, intake: original, slot: slot('ok') })
  assert.equal(ok.seat.status, 'held')
})

test('R2-2: 无计划叶单转汇总再转回执行单时，即使 queueBefore.ready 非真也按 preservedStart 恢复 queue.ready', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-213-r22-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const space = spaceOf()
  const intakeStore = openIntakeStore(path.join(dir, 'intakes.json'))
  const ref = refOf(51)
  const issue = { key: ref.key, repoKey: REPO, number: 51, title: '无计划叶单', body: '交付', bodyExcerpt: '交付', bodyTruncated: false, state: 'OPEN', labels: ['ready-for-agent'], url: ref.url, createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z', subIssues: [], blockedBy: [] }
  intakeStore.takeOver({ space, ref, issue, sessionId: 'session-owner-1', startRequested: true, queue: { ready: false, readyAt: null } })
  const before = intakeStore.getTakeover(ref)
  assert.equal(before.startIntent.requested, true)
  assert.equal(before.queue.ready, false)
  assert.equal(before.plan ?? null, null, 'no plan items for a plain leaf takeover')
  intakeStore.applyOwnerConvert({ space, ref, targetKind: 'summary', sessionId: 'session-owner-1', now: '2026-12-26T03:00:00.000Z', evidence: { worktreeBaseline: null } })
  const back = intakeStore.applyOwnerConvert({ space, ref, targetKind: 'execution', sessionId: 'session-owner-1', now: '2026-12-26T04:00:00.000Z', remaining: { instruction: '仅剩余', completedCommits: [], cancelledChildKeys: [] } })
  assert.equal(back.changed, true)
  const restored = intakeStore.getTakeover(ref)
  assert.equal(restored.startIntent.requested, true)
  assert.equal(restored.queue.ready, true, 'unplanned leaf start intent must restore queue.ready')
})
