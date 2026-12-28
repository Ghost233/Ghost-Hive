import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openLifecycleGate } from '../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'

const REPO = 'github.com/acme-org/service-alpha'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-lifecycle-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
function intakeRecord(number, overrides = {}) {
  return { repoKey: REPO, number, spaceId: 'space-a', spaceName: '工作', title: '工单 ' + number, startIntent: { requested: true }, queue: { ready: true }, issueState: 'OPEN', ...overrides }
}
test('manual recovery isolates unreadable, active and unauthorized work and resumes only interrupted remaining acceptance', async t => {
  const file = path.join(tempDir(t), 'gate.json')
  const gate = openLifecycleGate(file, { startup: true })
  const modes = ['unreadable', 'running', 'queued', 'pending', 'aborted', 'unauthorized', 'done', 'foreign', 'partial', 'paused', 'stopped', 'dependent']
  const records = modes.map((mode, n) => intakeRecord(n + 1, {
    spaceId: mode === 'paused' ? 'paused' : 'space-a',
    startIntent: { requested: mode !== 'unauthorized' }, queue: { ready: mode !== 'dependent' },
    bodyExcerpt: '## Acceptance\n- [x] kept\n- [' + (mode === 'done' ? 'x' : ' ') + '] remaining',
  }))
  const executions = records.map(({ number, spaceId }) => ({
    id: String(number), number, repoKey: REPO, spaceId, sessionId: modes[number - 1], worktreePath: '/tree/' + number,
    seats: [{ status: 'released', deliveryId: 'd' + number }],
    deliveries: [{ id: 'd' + number, sessionId: modes[number - 1], status: 'observed', userSeq: 2, endSeq: 3, endKind: modes[number - 1] === 'aborted' ? 'aborted' : 'interrupted' }],
  }))
  const calls = []
  const sessionController = {
    state({ sessionId }) {
      if (sessionId === 'unreadable') throw Error('offline')
      return { running: sessionId === 'running', queue: sessionId === 'queued' ? [{}] : [], pendingInput: sessionId === 'pending' ? ['ask'] : [] }
    },
    events({ address: { sessionId } }) {
      const delivery = executions[modes.indexOf(sessionId)].deliveries[0]
      const records = [
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: sessionId === 'foreign' ? 'another' : delivery.id } } },
        { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: delivery.endKind } } },
      ]
      if (sessionId === 'stopped') records.push({ seq: 4, type: 'user/message', data: { source: { kind: 'user' } } })
      return { records }
    },
  }
  const { capacityService } = createCapacityService({}, {
    intakeStore: { listTakeovers: () => records }, nativeServices: () => ({ sessionController }),
    executionStore: { list: () => executions, getByIssue: (_, n) => executions[n - 1] },
    store: { getSpace: id => ({ id, lifecycle: { state: id === 'paused' ? 'paused' : 'active' } }) },
  }, { lifecycleGate: gate, capacity: 10, capacityResolveSpace: item => ({ id: item.spaceId }),
    capacityResumeScreenEvidence: () => ({ commitProgress: 'same', headCommit: 'a'.repeat(40) }),
    capacityDispatchOverride: async ({ intake, instruction }) => {
      calls.push([intake.number, instruction])
      const record = executions[intake.number - 1]
      record.seats.push({ status: 'held' })
      return record
    },
  })
  await capacityService.resumeManaged()
  assert.deepEqual(calls, [])
  gate.recordReconciliation({ report: { entries: [] } })
  gate.manualResume()
  await capacityService.resumeManaged()
  assert.deepEqual(calls.map(([number]) => number), [9])
  assert.match(calls[0][1], /remaining/)
  await capacityService.resumeManaged()
  openLifecycleGate(file, { startup: true })
  await capacityService.resumeManaged()
  assert.equal(calls.length, 1)
})
