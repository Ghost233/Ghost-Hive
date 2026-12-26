import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'

const REPO = 'github.com/acme-org/service-alpha'

function intakeRecord(number) {
  return {
    repoKey: REPO, number, spaceId: 'space-a', spaceName: '工作', title: '工单 ' + number,
    createdAt: '2026-12-21T00:00:00.000Z', startIntent: { requested: true }, queue: { ready: true },
  }
}

test('real syncExecution retains one development seat until active subagents finish, then releases and backfills', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-dev-barrier-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const intake = [intakeRecord(1), intakeRecord(2)]
  const calls = []
  const events = new Map()
  let treeBusy = true
  const dispatch = async ({ space, intake: record, slot, deliveryId }) => {
    calls.push({ issueKey: record.repoKey + '#' + record.number, deliveryId })
    const { record: acquired } = executionStore.acquireSeat({ space, intake: record, slot })
    executionStore.update(acquired.id, next => {
      const sessionId = 'session-' + record.number
      next.originalSessionId = sessionId
      next.sessionId = sessionId
      next.status = 'dispatched'
      next.sessions.push({ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: 'workspace-test' })
      next.deliveries.push({ id: deliveryId, sessionId, requestedAt: new Date().toISOString(), acceptedAt: new Date().toISOString(), userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null })
      next.seats.at(-1).deliveryId = deliveryId
    })
    return { ...executionStore.getById(acquired.id), sessionId: 'session-' + record.number }
  }
  const sessionController = {
    async events({ address }) {
      return { records: (events.get(address.sessionId) ?? []).map(event => ({ type: 'event', event })), hasMore: false }
    },
    async list() {
      return { items: [...events.keys()].map(sessionId => ({ sessionId, running: false, agentAvailable: true, cwd: '/tmp', blank: false })) }
    },
    async state() { return { running: false, active: true, pendingInput: [], queue: [] } },
  }
  const agents = {
    get(sessionId) { return events.has(sessionId) ? { id: sessionId, status: 'idle', whenIdle: async () => {} } : undefined },
  }
  const subagents = { waitForTreeWork: async () => treeBusy }
  const { capacityService } = createCapacityService({}, {
    intakeStore: { listTakeovers: () => intake },
    executionStore,
    store: { getSpace: () => ({ id: 'space-a', lifecycle: 'active' }) },
    nativeServices: () => ({ sessionController, agents, subagents, jobs: null }),
  }, {
    capacitySettingsPath: path.join(dir, 'capacity.json'),
    capacityResolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
    capacityDispatchOverride: dispatch,
  })
  await capacityService.setOverrideCapacity(1)

  const first = await capacityService.tick()
  assert.deepEqual(first.granted, [REPO + '#1'])
  assert.equal(calls.length, 1)
  assert.equal(executionStore.getByIssue(REPO, 1).seats.at(-1).status, 'held')
  // One root turn delivering the one managed prompt for issue #1. The root turn
  // is over, but the native subagent tree still reports active children.
  const deliveryId = calls[0].deliveryId
  events.set('session-1', [
    { seq: 1, type: 'turn/start', time: Date.now(), data: { turn: 1 } },
    { seq: 2, type: 'agent/inbox/spliced', time: Date.now(), data: { inserted: [{ source: { kind: 'user', rpcId: deliveryId } }] } },
    { seq: 3, type: 'user/message', time: Date.now(), data: { source: { kind: 'user', rpcId: deliveryId }, content: [{ type: 'text', text: 'work' }] } },
    { seq: 4, type: 'assistant/message', time: Date.now(), data: { turn: 1, message: { content: [{ type: 'text', text: 'children launched' }] } } },
    { seq: 5, type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } },
  ])

  // Barrier unfinished: the real syncExecution path cannot release the held
  // seat, and #2 stays queued instead of taking the occupied slot.
  const blocked = await capacityService.syncIssue(REPO, 1)
  assert.equal(blocked.released, false)
  assert.equal(executionStore.getByIssue(REPO, 1).seats.at(-1).status, 'held')
  assert.equal(executionStore.getByIssue(REPO, 1).seats.length, 1)
  assert.equal(calls.length, 1)
  assert.equal(executionStore.getByIssue(REPO, 2), undefined)

  // All subagents completed: real syncExecution verifies quiescence, releases
  // the seat and the same capacity service backfills exactly one waiting order.
  treeBusy = false
  const finished = await capacityService.syncIssue(REPO, 1)
  assert.equal(finished.released, true)
  assert.deepEqual(finished.granted, [REPO + '#2'])
  assert.equal(finished.results[0].ok, true)
  const firstRecord = executionStore.getByIssue(REPO, 1)
  assert.equal(firstRecord.seats.at(-1).status, 'released')
  assert.match(firstRecord.seats.at(-1).releaseReason, /settled:latest-root-turn-ended\+no-background-activity\+native-quiescence/)
  assert.equal(firstRecord.seats.at(-1).evidence.barrier.joined, false)
  const secondRecord = executionStore.getByIssue(REPO, 2)
  assert.equal(secondRecord.seats.at(-1).status, 'held')
  assert.deepEqual(calls.map(call => call.issueKey), [REPO + '#1', REPO + '#2'])
  assert.equal(capacityService.settings().occupied, 1)
})
