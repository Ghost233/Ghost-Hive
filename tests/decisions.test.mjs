// Unit tests for Ghost-Hive T47a: per-item inbox decisions, read marks that are
// never approvals, and the projection that keeps complex items locatable.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDecisionService, DECISION_KINDS } from '../plugin/dsh-ghost-hive/lib/decisions.js'
import { buildInboxSnapshot, decisionOptionsOf } from '../plugin/dsh-ghost-hive/lib/inbox.js'

const ALPHA = 'github.com/acme-org/service-alpha'
const BETA = 'github.com/acme-org/service-beta'

function eventFor({ id, issueKey, spaceId = 'space-alpha', type = 'start-requested', lane = 'major' } = {}) {
  return {
    id, issueKey, repoKey: issueKey.slice(0, issueKey.lastIndexOf('#')), number: Number(issueKey.slice(issueKey.lastIndexOf('#') + 1)),
    spaceId, spaceName: spaceId === 'space-alpha' ? 'Alpha 空间' : 'Beta 空间',
    title: '示例工单', url: 'https://github.com/acme-org/x/issues/18', type, lane,
    options: decisionOptionsOf({ type }),
  }
}

function intake({ repoKey, spaceId, mainSessionId }) {
  return {
    id: 'intake-' + spaceId, spaceId, spaceName: spaceId, repoKey, number: 18,
    host: 'github.com', owner: 'acme-org', repo: repoKey.split('/').pop(),
    url: 'https://github.com/acme-org/' + repoKey.split('/').pop() + '/issues/18', title: '同号 ' + spaceId,
    issueState: 'OPEN', mainSessionId,
    takeover: { state: 'taken-over', takenOverAt: '2026-12-22T01:00:00.000Z', sessionId: mainSessionId, model: null },
    startIntent: { requested: true, requestedAt: '2026-12-22T02:00:00.000Z', sessionId: mainSessionId, model: null },
    activity: [
      { type: 'takeover', at: '2026-12-22T01:00:00.000Z', sessionId: mainSessionId },
      { type: 'start-requested', at: '2026-12-22T02:00:00.000Z', sessionId: mainSessionId },
    ],
  }
}

function withTempService(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-decisions-'))
  try { return fn(root, createDecisionService({ stateDir: path.join(root, 'state') })) }
  finally { fs.rmSync(root, { recursive: true, force: true }) }
}

test('a decision applies only to its own item and keeps the full issue identity', () => withTempService((root, service) => {
  const alpha = eventFor({ id: ALPHA + '#18/activity/1', issueKey: ALPHA + '#18' })
  const beta = eventFor({ id: BETA + '#18/activity/1', issueKey: BETA + '#18', spaceId: 'space-beta' })
  const result = service.decide(alpha, { kind: 'agree' })
  assert.equal(result.ok, true)
  assert.equal(service.decisionFor(alpha.id).issueKey, ALPHA + '#18')
  assert.equal(service.decisionFor(alpha.id).spaceId, 'space-alpha')
  assert.equal(service.decisionFor(beta.id), null)
  // 持久化：新实例读同一台账，跨空间同号仍按事件 id + 完整仓键区分。
  const reloaded = createDecisionService({ stateDir: path.join(root, 'state') })
  assert.equal(reloaded.decisionFor(alpha.id).kind, 'agree')
  assert.equal(reloaded.decisionFor(beta.id), null)
}))

test('read marks never approve and nothing expires into a decision', () => withTempService((root, service) => {
  const item = eventFor({ id: ALPHA + '#18/activity/1', issueKey: ALPHA + '#18' })
  const read = service.markRead(item, '2026-12-22T03:00:00.000Z')
  assert.equal(read.approved, false)
  assert.equal(service.decisionFor(item.id), null)
  assert.equal(service.readFor(item.id).readAt, '2026-12-22T03:00:00.000Z')
  // 没有到期时间、计时器或后续批准：再过多久也仍是未决定。
  const view = service.view()
  assert.deepEqual(Object.keys(view.decisions), [])
  assert.equal('expiresAt' in view.reads[item.id], false)
  assert.equal(service.summary().total, 0)
}))

test('choose requires an offered option and every new decision keeps its history', () => withTempService((root, service) => {
  const item = eventFor({ id: ALPHA + '#18/activity/1', issueKey: ALPHA + '#18' })
  assert.throws(() => service.decide(item, { kind: 'choose', option: 'not-offered' }), /方案之一/)
  service.decide(item, { kind: 'choose', option: item.options[0].key })
  service.decide(item, { kind: 'reject', note: '范围不清' })
  const record = service.decisionFor(item.id)
  assert.equal(record.kind, 'reject')
  assert.equal(record.history.length, 2)
  assert.equal(record.history[0].kind, 'choose')
  assert.throws(() => service.decide(item, { kind: 'supplement', note: '   ' }), /不能为空/)
  assert.throws(() => service.decide(item, { kind: 'approve-tool' }), /未知的决定类型/)
  assert.equal(DECISION_KINDS.includes('approve-tool'), false)
}))

test('an identical repeated decision is a no-op', () => withTempService((root, service) => {
  const item = eventFor({ id: ALPHA + '#18/activity/1', issueKey: ALPHA + '#18' })
  service.decide(item, { kind: 'agree' })
  const again = service.decide(item, { kind: 'agree' })
  assert.equal(again.duplicate, true)
  assert.equal(service.decisionFor(item.id).history.length, 1)
}))

test('inbox projection merges decisions per event, shows full-capacity waiting without expanding, and exposes locatable sources', () => {
  const intakes = [intake({ repoKey: ALPHA, spaceId: 'space-alpha', mainSessionId: 'manager-a' }), intake({ repoKey: BETA, spaceId: 'space-beta', mainSessionId: 'manager-b' })]
  const managers = new Map([['space-alpha', { sessionId: 'manager-a' }], ['space-beta', { sessionId: 'manager-b' }]])
  withTempService((root, service) => {
    const first = buildInboxSnapshot({ intakes, decisions: service, managerBySpace: managers, capacitySnapshot: { capacity: 10, occupied: 10 } })
    const alpha = first.events.find(event => event.spaceId === 'space-alpha' && event.type === 'start-requested')
    const beta = first.events.find(event => event.spaceId === 'space-beta' && event.type === 'start-requested')
    assert.equal(alpha.decisionEligible, true)
    assert.ok(alpha.options.length > 0)
    assert.equal(alpha.waiting.reason, 'capacity-full')
    assert.equal(alpha.manager.sessionId, 'manager-a')
    assert.equal(alpha.url, 'https://github.com/acme-org/service-alpha/issues/18')
    service.decide(alpha, { kind: 'agree' })
    const second = buildInboxSnapshot({ intakes, decisions: service, managerBySpace: managers, capacitySnapshot: { capacity: 10, occupied: 10 } })
    const alpha2 = second.events.find(event => event.id === alpha.id)
    const beta2 = second.events.find(event => event.id === beta.id)
    assert.equal(alpha2.decision.kind, 'agree')
    assert.equal(alpha2.waiting, null)
    assert.equal(beta2.decision, null)
    // 满额只解释原因；另一事项仍等待，且没有任何扩容字段或动作。
    assert.equal(beta2.waiting.reason, 'capacity-full')
    assert.equal(beta2.waiting.capacity, 10)
    assert.equal(second.decisionSummary.decided, 1)
    assert.ok(second.decisionSummary.pending >= 1)
  })
})

test('routine activity items carry no decision controls', () => {
  const intakes = [intake({ repoKey: ALPHA, spaceId: 'space-alpha', mainSessionId: 'manager-a' })]
  const snapshot = buildInboxSnapshot({ intakes })
  for (const event of snapshot.events.filter(item => item.lane === 'activity')) {
    assert.equal(event.decisionEligible, false)
    assert.deepEqual(event.options, [])
  }
})

test('a corrupt decision ledger fails closed instead of silently losing recorded decisions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-decisions-'))
  try {
    const stateDir = path.join(root, 'state')
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(path.join(stateDir, 'inbox-decisions.json'), JSON.stringify({ version: 99, decisions: [] }) + '\n')
    assert.throws(() => createDecisionService({ stateDir }), /unsupported inbox decision ledger format/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a supplement keeps the recorded choice as the effective result and is never an approval', () => withTempService((root, service) => {
  const item = eventFor({ id: ALPHA + '#18/activity/1', issueKey: ALPHA + '#18' })
  service.decide(item, { kind: 'choose', option: item.options[0].key })
  const supplemented = service.decide(item, { kind: 'supplement', note: '补充：仍按原方案执行' })
  const record = supplemented.decision
  // 有效结果保持最近一次明确选择；补充只进历史与显示 note。
  assert.equal(record.kind, 'choose')
  assert.equal(record.option, item.options[0].key)
  assert.equal(record.note, '补充：仍按原方案执行')
  assert.equal(record.history.length, 2)
  assert.equal(record.history[0].kind, 'choose')
  assert.equal(record.history[1].kind, 'supplement')
  // 单独补充不形成有效结果，不被当成批准。
  const solo = eventFor({ id: ALPHA + '#18/activity/2', issueKey: ALPHA + '#18' })
  const soloResult = service.decide(solo, { kind: 'supplement', note: '仅补充说明' })
  assert.equal(soloResult.decision.kind, null)
  assert.equal(soloResult.decision.option, null)
  // 摘要只把明确选择计入已决定。
  assert.equal(service.summary().byKind.choose, 1)
  assert.equal(service.summary().byKind.supplement, 0)
}))
