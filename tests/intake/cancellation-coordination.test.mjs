import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { refreshPlanDependencies } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { issueFor } from '../replan/helpers.mjs'
import {
  executeCancellationCoordination,
  renderCancellationCoordination,
} from '../../plugin/dsh-ghost-hive/lib/intake/cancellation-coordination.js'

const A = 'acme-org/service-alpha'
const B = 'acme-org/service-beta'
const C = 'acme-org/service-gamma'

function repoBinding(slug, workspaceId, workspacePath, owner) {
  const [ownerName, repoName] = slug.split('/')
  return {
    workspaceId, workspacePath, repoName, displayName: repoName,
    remote: { name: 'origin', url: 'https://github.com/' + slug + '.git', host: 'github.com', owner: ownerName, repo: repoName },
    account: { status: 'verified', login: 'alice', host: 'github.com' }, devBranch: { name: 'origin/dev' },
    owner,
  }
}

function makeFixture({ yActiveExecution = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-202-cancel-'))
  const alpha = repoBinding(A, 'ws-alpha', '/repo/service-alpha', { id: 'owner-alpha', role: 'repo-owner', displayName: 'Alpha 负责人', sessionId: 'alpha-sess' })
  const beta = repoBinding(B, 'ws-beta', '/repo/service-beta', { id: 'owner-beta-current', role: 'repo-owner', displayName: 'Beta 现任负责人', sessionId: 'beta-current-sess' })
  const gamma = repoBinding(C, 'ws-gamma', '/repo/service-gamma', { id: 'owner-gamma', role: 'repo-owner', displayName: 'Gamma 负责人', sessionId: 'gamma-sess' })
  const space = { id: 'space-1', name: '跨仓取消协调空间', multiRepoMode: true, coordinationRepo: alpha, businessRepos: [beta, gamma] }
  const refOf = (slug, number) => parseIssueReference(slug + '#' + number)
  const refs = {
    root: refOf(A, 100), x: refOf(A, 99), y: refOf(B, 201), z: refOf(B, 202), t: refOf(B, 203),
    yCancelled: refOf(B, 204), yGamma: refOf(C, 205), alt: refOf(B, 88),
  }
  const xIssue = issueFor(refs.x, { title: '被取消的前置 X', state: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt: '2026-12-26T01:00:00Z', body: '维护者取消该方案，不再按原单交付。' })
  const issues = new Map([
    [refs.root.key, issueFor(refs.root)], [refs.x.key, xIssue], [refs.y.key, issueFor(refs.y)],
    [refs.z.key, issueFor(refs.z)], [refs.t.key, issueFor(refs.t)], [refs.yCancelled.key, issueFor(refs.yCancelled)],
    [refs.yGamma.key, issueFor(refs.yGamma)], [refs.alt.key, issueFor(refs.alt, { title: '替代实现工单' })],
  ])
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  fs.writeFileSync(path.join(root, 'spaces.json'), JSON.stringify({ version: 1, spaces: [space], removals: {} }))
  const managerWorkspace = { id: 'ws-alpha', path: alpha.workspacePath, title: 'alpha', sessionIds: ['manager-sess'] }
  const workspaceRegistry = {
    get: id => id === 'ws-alpha' ? managerWorkspace : id === 'ws-beta' ? { id: 'ws-beta', path: beta.workspacePath, sessionIds: [beta.owner.sessionId] } : id === 'ws-gamma' ? { id: 'ws-gamma', path: gamma.workspacePath, sessionIds: [gamma.owner.sessionId] } : undefined,
    list: () => [managerWorkspace],
  }
  const agent = { session: { id: 'manager-sess', header: { id: 'manager-sess', cwd: alpha.workspacePath } } }
  const consult = createFakeConsult()
  const executions = new Map()
  if (yActiveExecution) executions.set(refs.y.key, { repoKey: refs.y.repoKey, number: refs.y.number, status: 'active', sessionId: 'exec-y-sess', deliveries: [{ id: 'd-y-1', status: 'accepted', acceptedAt: '2026-12-25T02:00:00Z' }] })
  const executionStore = { getByIssue: (repoKey, number) => structuredClone(executions.get(repoKey + '#' + number) ?? null) }
  const readIssue = async ({ ref }) => {
    const found = issues.get(ref.key)
    if (!found) throw new Error('unexpected readIssue ' + ref.key)
    return structuredClone(found)
  }
  const run = async (extra = {}) => executeCancellationCoordination({
    listSpaces: () => [space], stateDir: root, workspaceRegistry, intakeStore, consult, agent, reference: refs.root.key,
    readIssue, executionStore, now: new Date('2026-12-26T02:00:00Z'), ...extra,
  })
  return {
    root, space, alpha, beta, gamma, refs, issues, xIssue, intakeStore, workspaceRegistry, agent, consult, executionStore, executions, readIssue, run,
    savedPlan: () => intakeStore.getTakeover(refs.root).plan,
    item: key => intakeStore.getTakeover(refs.root).plan.items.find(entry => entry.key === key),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

async function seedPlan(fixture, { xCancelledInScope = false, withGammaDependent = false } = {}) {
  const { space, refs, intakeStore } = fixture
  const rows = [
    [refs.root, 'root', [refs.x.key], false],
    [refs.x, 'child', [], xCancelledInScope],
    [refs.y, 'child', [refs.x.key], false],
    [refs.z, 'child', [], false],
    [refs.t, 'child', [], false],
    [refs.yCancelled, 'child', [refs.x.key], true],
  ]
  if (withGammaDependent) rows.push([refs.yGamma, 'child', [refs.x.key], false])
  const items = rows.map(([ref, role, deps, cancelled]) => ({
    key: ref.key, repoKey: ref.repoKey, host: ref.host, owner: ref.owner, repo: ref.repo, number: ref.number,
    role, relation: role === 'root' ? 'root' : 'native', title: '工单 ' + ref.number, state: cancelled ? 'CLOSED' : 'OPEN', url: ref.url,
    included: true, cancelled,
    ...(ref.repoKey === 'github.com/' + B ? { ownerIdentity: { id: 'owner-beta-old', displayName: '旧负责人' } } : {}),
    readiness: { blockers: [], readyToStart: true }, missing: [], baseBlockers: [],
    dependencies: [...deps], dependenciesMissing: [], dependencyConditions: [], dependencyDetails: [], dependencyBlockers: [], dependencyUnresolved: [],
    artifactRequirements: [], executableScope: 'ready',
    queue: { manualPriority: 0, unlockCount: 0, resume: false, ready: true, readyAt: '2026-12-25T00:00:00Z' },
    requirementRevision: 1, requirementDigest: null,
  }))
  const initial = await refreshPlanDependencies({ space, plan: { version: 1, items }, readIssue: fixture.readIssue, now: new Date('2026-12-25T12:00:00Z') })
  intakeStore.takeOverPlan({ space, rootRef: refs.root, rootIssue: issueFor(refs.root), plan: initial.plan, included: [], sessionId: 'manager-sess', model: null, startRequested: false, claimMainSession: true })
  return initial.plan
}

function createFakeConsult() {
  const submissions = []
  const consults = new Map()
  const replies = []
  let clock = 0
  const ownersByRepo = {
    'ws-gamma': ['owner-gamma', 'gamma-sess'],
    'ws-alpha': ['owner-alpha', 'alpha-sess'],
    'ws-beta': ['owner-beta-current', 'beta-current-sess'],
  }
  return {
    submissions, consults, replies, ownersByRepo,
    async submitConsultation(input) {
      submissions.push(structuredClone(input))
      const existing = consults.get(input.consultId)
      if (existing) {
        if (existing.question !== input.question || existing.fromSessionId !== input.fromSessionId) {
          const err = new Error('CONSULT_CONFLICT: ' + input.consultId)
          err.code = 'CONSULT_CONFLICT'
          throw err
        }
        return { ...structuredClone(existing), duplicate: true, accepted: true }
      }
      const [ownerId, ownerSessionId] = ownersByRepo[input.repository] ?? ownersByRepo['ws-beta']
      const record = {
        consultId: input.consultId, spaceId: input.spaceId, fromSessionId: input.fromSessionId,
        question: input.question, ticket: input.ticket, repository: input.repository,
        ownerId, ownerSessionId, delivered: true, status: 'delivered-to-owner',
      }
      consults.set(record.consultId, record)
      return { ...structuredClone(record), accepted: true, duplicate: false }
    },
    getStatus() {
      return {
        consults: [...consults.values()].map(entry => ({ ...entry, status: replies.some(r => r.consultId === entry.consultId) ? 'answered' : entry.status })),
        replies: replies.map(entry => ({ ...entry })),
      }
    },
    replyAsOwner({ requestId, consultId = requestId, ownerSessionId = ownersByRepo['ws-beta'][1], payload, routed = true, toSessionId = 'manager-sess' }) {
      clock += 1
      const reply = {
        replyId: 'reply-' + clock, consultId, fromSessionId: ownerSessionId, toSessionId,
        routed, observedAt: '2026-12-26T02:10:' + String(clock).padStart(2, '0') + '.000Z',
        answer: 'HIVE-CANCEL-COORDINATE ' + JSON.stringify({ requestId, ...payload }),
      }
      replies.push(reply)
      return reply
    },
  }
}

function ownerPayload(overrides = {}) {
  return { outcome: 'delivered-reusable', reason: '取舍：复用已交付契约产物，不重建已取消前置', evidence: ['已交付接口契约 v2 的校验回执'], ...overrides }
}

test('前置 X 被取消时保留 B 的 Y、主动通知现任负责人，无关任务与已取消项字节不变，X 不恢复也不当完成', async () => {
  const fixture = makeFixture()
  try {
    await seedPlan(fixture)
    const zBefore = structuredClone(fixture.item(fixture.refs.z.key))
    const yCancelledBefore = structuredClone(fixture.item(fixture.refs.yCancelled.key))

    const result = await fixture.run()
    assert.equal(result.coordinations.length, 1, JSON.stringify(result))
    const coord = result.coordinations[0]
    assert.equal(coord.dependencyKey, fixture.refs.x.key)
    assert.ok(coord.dependentKeys.includes(fixture.refs.y.key))
    assert.ok(!coord.dependentKeys.includes(fixture.refs.yCancelled.key), '自身已取消的任务不属于可恢复 Y')
    assert.ok(coord.affectedDependencies.some(entry => entry.key === fixture.refs.y.key))

    const yAfter = fixture.item(fixture.refs.y.key)
    assert.equal(yAfter.included, true)
    assert.notEqual(yAfter.cancelled, true)
    assert.equal(yAfter.queue.ready, false, 'Y 保留但必须等待核实结论，关闭状态不是完成证据')

    const xAfter = fixture.item(fixture.refs.x.key)
    assert.equal(xAfter.state, 'CLOSED')
    assert.equal(xAfter.stateReason, 'NOT_PLANNED')
    assert.equal(xAfter.queue.ready, false, '已取消的前置 X 不得保持可派发状态')
    assert.equal(xAfter.readiness.readyToStart, false)
    assert.equal(xAfter.executableScope, 'takeover-blocked')
    assert.equal(xAfter.cancelled, false, 'GitHub 关闭事实不伪造为人工 scope 取消标记')

    assert.deepEqual(fixture.item(fixture.refs.z.key), zBefore, '无关任务 Z 字节级不变并继续推进')
    assert.deepEqual(fixture.item(fixture.refs.yCancelled.key), yCancelledBefore, '自身已取消的任务不被连带恢复')

    const notices = result.notifications.filter(entry => entry.dependentKey === fixture.refs.y.key)
    assert.ok(notices.length >= 1)
    assert.ok(notices.every(entry => entry.delivered === true))
    assert.equal(notices[0].ownerId, 'owner-beta-current')
    assert.equal(notices[0].ownerSessionId, 'beta-current-sess')
    assert.ok(!notices.some(entry => entry.ownerId === 'owner-beta-old'), '不能通知已替换的旧负责人')
    const noticeSubmission = fixture.consult.submissions.find(entry => entry.consultId === notices[0].consultId)
    assert.ok(noticeSubmission.question.includes(fixture.refs.x.key) && noticeSubmission.question.includes(fixture.refs.y.key))
    assert.ok(noticeSubmission.question.includes('保持取消') || noticeSubmission.question.includes('不恢复'))

    const stored = openIntakeStore(path.join(fixture.root, 'intakes.json')).getTakeover(fixture.refs.root).plan
    assert.equal(stored.cancellationCoordinations[0].requestId, coord.requestId)
    assert.equal(stored.cancellationCoordinations[0].observed.stateReason, 'NOT_PLANNED')

    const xFrozen = structuredClone(fixture.item(fixture.refs.x.key))
    const callsBefore = fixture.consult.submissions.length
    const again = await fixture.run()
    assert.equal(again.notified.length, 0, '已送达的取消通知不重复投递')
    assert.equal(fixture.consult.submissions.length, callsBefore, '同一咨询幂等复用，不刷消息')
    assert.deepEqual(fixture.item(fixture.refs.x.key), xFrozen)
    assert.deepEqual(fixture.item(fixture.refs.z.key), zBefore)
    assert.match(renderCancellationCoordination(again), /未恢复|保持取消|保留/)
  } finally { fixture.cleanup() }
})

test('计划内前置 X 被 scope 取消（GitHub 仍 OPEN）同样触发取消协调，X 的 cancelled 保持 true 不被触碰', async () => {
  const fixture = makeFixture()
  try {
    await seedPlan(fixture, { xCancelledInScope: true })
    fixture.issues.set(fixture.refs.x.key, issueFor(fixture.refs.x, { state: 'OPEN' }))
    const xBefore = structuredClone(fixture.item(fixture.refs.x.key))
    const result = await fixture.run()
    assert.equal(result.coordinations.length, 1)
    assert.equal(result.coordinations[0].cancellation.scopeCancelled, true)
    assert.deepEqual(fixture.item(fixture.refs.x.key), xBefore)
    assert.equal(fixture.item(fixture.refs.y.key).included, true)
    assert.equal(fixture.item(fixture.refs.y.key).queue.ready, false)
  } finally { fixture.cleanup() }
})

test('已交付可复用：现任负责人真实回投解除受影响 Y 并持久记录取舍/证据/受影响依赖，重复核实不重复执行', async () => {
  const fixture = makeFixture()
  try {
    await seedPlan(fixture)
    const pending = await fixture.run()
    const coord = pending.coordinations[0]
    assert.equal(coord.target.role, 'repo-owner')
    assert.equal(coord.target.ownerId, 'owner-beta-current')
    fixture.consult.replyAsOwner({ requestId: coord.requestId, payload: ownerPayload() })
    const zBefore = structuredClone(fixture.item(fixture.refs.z.key))
    const done = await fixture.run()
    assert.deepEqual(done.resumed, [fixture.refs.y.key])
    assert.deepEqual(done.reprocessed, [fixture.refs.y.key])
    const yAfter = fixture.item(fixture.refs.y.key)
    assert.equal(yAfter.queue.ready, true, JSON.stringify(yAfter))
    assert.equal(yAfter.executableScope, 'ready')
    assert.equal(yAfter.cancellationSubstitutions.length, 1)
    assert.equal(yAfter.cancellationSubstitutions[0].mode, 'reuse')
    const xDetail = yAfter.dependencyDetails.find(d => d.key === fixture.refs.x.key)
    assert.equal(xDetail.closure.stateReason, 'NOT_PLANNED', 'X 的关闭事实不被改成完成')

    const record = fixture.savedPlan().cancellationCoordinations[0]
    assert.equal(record.status, 'verified')
    assert.equal(record.conclusion.outcome, 'delivered-reusable')
    assert.equal(record.conclusion.tradeoff, ownerPayload().reason)
    assert.deepEqual(record.conclusion.evidence, ['已交付接口契约 v2 的校验回执'])
    assert.deepEqual(record.conclusion.affected, record.affected)
    assert.equal(record.source.role, 'repo-owner')
    assert.equal(record.source.ownerId, 'owner-beta-current')
    assert.deepEqual(fixture.item(fixture.refs.z.key), zBefore)

    const callsBefore = fixture.consult.submissions.length
    const repeat = await fixture.run()
    assert.deepEqual(repeat.resumed, [], '复用条件持续满足也不重复恢复')
    assert.deepEqual(repeat.reprocessed, [], '已恢复且条件未变的取消协调重复调用不重评 Y')
    assert.equal(fixture.consult.submissions.length, callsBefore)
    assert.deepEqual(fixture.item(fixture.refs.y.key), yAfter)
  } finally { fixture.cleanup() }
})

test('部分成果可利用：部分成果登记复用，剩余工作在原授权内交给计划内承接任务的现任负责人，完成后只恢复受影响 Y', async () => {
  const fixture = makeFixture()
  try {
    await seedPlan(fixture)
    const requestId = (await fixture.run()).coordinations[0].requestId
    fixture.consult.replyAsOwner({ requestId, payload: ownerPayload({
      outcome: 'partial-usable',
      reason: '取舍：只读部分直接复用，鉴权部分由计划内既有任务承接，避免重复重建整单',
      evidence: ['X 分支已提交只读 schema 文件并通过 diff 检查'],
      usableResults: ['只读 schema 契约'],
      remainingWork: ['补齐鉴权中间件并通过契约测试'],
      inScope: true,
      targetKey: fixture.refs.t.key,
    }) })
    const first = await fixture.run()
    assert.equal(first.userDecisions.length, 0)
    const arrangement = first.arrangements.find(entry => entry.targetKey === fixture.refs.t.key)
    assert.ok(arrangement, JSON.stringify(first))
    assert.equal(arrangement.status, 'arranged')
    assert.equal(arrangement.scopeExpanded, false)
    assert.equal(arrangement.ownerId, 'owner-beta-current')
    assert.deepEqual(arrangement.remainingWork, ['补齐鉴权中间件并通过契约测试'])
    const arrangeDelivery = fixture.consult.submissions.find(entry => entry.consultId === arrangement.arrangementId)
    assert.ok(arrangeDelivery)
    assert.ok(arrangeDelivery.question.includes('补齐鉴权中间件'))
    assert.ok(arrangeDelivery.question.includes('保持取消'))
    assert.equal(fixture.item(fixture.refs.y.key).included, true)
    assert.equal(fixture.item(fixture.refs.y.key).queue.ready, false, '承接剩余工作的 T 未完成前 Y 仍等待')
    const partialRecord = fixture.savedPlan().cancellationCoordinations[0]
    assert.deepEqual(partialRecord.conclusion.usableResults, ['只读 schema 契约'])

    const submissionsAfterArrange = fixture.consult.submissions.length
    await fixture.run()
    assert.equal(fixture.consult.submissions.length, submissionsAfterArrange, '已送达的工作安排不重复派发')

    fixture.issues.set(fixture.refs.t.key, issueFor(fixture.refs.t, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-26T03:00:00Z' }))
    const afterDone = await fixture.run()
    assert.deepEqual(afterDone.resumed, [fixture.refs.y.key])
    assert.equal(fixture.item(fixture.refs.y.key).queue.ready, true)
    assert.equal(fixture.item(fixture.refs.x.key).queue.ready, false)
    const again = await fixture.run()
    assert.deepEqual(again.resumed, [])
  } finally { fixture.cleanup() }
})

test('部分成果可利用（satisfiesDependency=true）：足以支撑当前 Y 且属于原授权时立即覆盖，越权声称满足则拒绝', async () => {
  const fixture = makeFixture()
  try {
    await seedPlan(fixture)
    const requestId = (await fixture.run()).coordinations[0].requestId
    fixture.consult.replyAsOwner({ requestId, payload: ownerPayload({
      outcome: 'partial-usable',
      reason: '取舍：Y 当前阶段只需只读契约，剩余写接口不在 Y 验收路径上',
      evidence: ['Y 的验收项只消费只读接口，契约测试已通过'],
      usableResults: ['只读接口契约'],
      remainingWork: ['写接口留作后续独立议题（非 Y 所需）'],
      inScope: true,
      satisfiesDependency: true,
    }) })
    const done = await fixture.run()
    assert.deepEqual(done.resumed, [fixture.refs.y.key])
    assert.equal(fixture.item(fixture.refs.y.key).queue.ready, true)
  } finally { fixture.cleanup() }

  const invalid = makeFixture()
  try {
    await seedPlan(invalid)
    const requestId = (await invalid.run()).coordinations[0].requestId
    invalid.consult.replyAsOwner({ requestId, payload: ownerPayload({
      outcome: 'partial-usable', usableResults: ['部分'], remainingWork: ['剩余'], inScope: false, satisfiesDependency: true,
    }) })
    const rejected = await invalid.run()
    assert.equal(rejected.coordinations[0].status, 'rejected', '越权同时声称完全满足必须被拒绝')
    assert.equal(invalid.item(invalid.refs.y.key).queue.ready, false)
  } finally { invalid.cleanup() }
})

test('存在替代实现：记录替代条件，替代工单完成后只恢复受影响项且不重复执行，替代被取消时绝不当作满足', async () => {
  const fixture = makeFixture()
  try {
    await seedPlan(fixture)
    const requestId = (await fixture.run()).coordinations[0].requestId
    fixture.consult.replyAsOwner({ requestId, payload: ownerPayload({
      outcome: 'alternative',
      reason: '取舍：X 方案废弃，改用已立项的替代接口实现 B#88，Y 保持原范围',
      evidence: ['架构决策记录选择 B#88 的接口替代 X'],
      alternative: { dependencyKey: 'acme-org/service-beta#88' },
    }) })
    const first = await fixture.run()
    assert.equal(first.coordinations[0].conclusion.alternative.dependencyKey, fixture.refs.alt.key, '替代工单规范化全键')
    assert.equal(first.coordinations[0].alternativeState.satisfied, false)
    assert.equal(fixture.item(fixture.refs.y.key).queue.ready, false)
    assert.deepEqual(first.resumed, [])

    fixture.issues.set(fixture.refs.alt.key, issueFor(fixture.refs.alt, { state: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt: '2026-12-26T03:01:00Z' }))
    const altCancelled = await fixture.run()
    assert.equal(altCancelled.coordinations[0].alternativeState.satisfied, false)
    assert.equal(fixture.item(fixture.refs.y.key).queue.ready, false)

    fixture.issues.set(fixture.refs.alt.key, issueFor(fixture.refs.alt, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-26T03:05:00Z' }))
    const satisfied = await fixture.run()
    assert.equal(satisfied.coordinations[0].alternativeState.satisfied, true)
    assert.deepEqual(satisfied.resumed, [fixture.refs.y.key])
    assert.deepEqual(satisfied.reprocessed, [fixture.refs.y.key])
    assert.equal(fixture.item(fixture.refs.y.key).queue.ready, true)
    assert.equal(fixture.item(fixture.refs.x.key).queue.ready, false, 'X 不恢复')

    const repeat = await fixture.run()
    assert.deepEqual(repeat.resumed, [])
    assert.deepEqual(repeat.reprocessed, [])
  } finally { fixture.cleanup() }
})

test('确需新工作：原授权内另行安排既有计划内任务，超范围交用户确认且不自动开工', async () => {
  const fixture = makeFixture()
  try {
    await seedPlan(fixture)
    const itemCountBefore = fixture.savedPlan().items.length
    const requestId = (await fixture.run()).coordinations[0].requestId
    fixture.consult.replyAsOwner({ requestId, payload: ownerPayload({
      outcome: 'new-work',
      reason: '取舍：无可复用或替代成果，剩余接口实现必须补做；由计划内既有任务 T 承接属于原授权分工内调整',
      evidence: ['核对仓库与 PR 列表无可用实现，剩余验收项全部未满足'],
      remainingWork: ['实现剩余写接口及迁移脚本'],
      inScope: true,
      targetKey: fixture.refs.t.key,
    }) })
    const arranged = await fixture.run()
    assert.equal(arranged.arrangements.length, 1)
    assert.equal(arranged.userDecisions.length, 0)
    assert.equal(fixture.savedPlan().items.length, itemCountBefore, '原授权内协调不私自新增计划范围')
    assert.equal(fixture.item(fixture.refs.y.key).queue.ready, false)
    fixture.issues.set(fixture.refs.t.key, issueFor(fixture.refs.t, { state: 'CLOSED', stateReason: 'COMPLETED' }))
    const done = await fixture.run()
    assert.deepEqual(done.resumed, [fixture.refs.y.key])

    const beyond = makeFixture()
    try {
      await seedPlan(beyond)
      const beyondRootCount = beyond.savedPlan().items.length
      const req = (await beyond.run()).coordinations[0].requestId
      beyond.consult.replyAsOwner({ requestId: req, payload: ownerPayload({
        outcome: 'new-work',
        reason: '剩余工作涉及未授权的新仓库/新业务域，超出原交办授权',
        evidence: ['原单验收范围未覆盖新业务域，需要新增独立业务单'],
        remainingWork: ['新建独立业务单实现未授权业务域'],
        inScope: false,
      }) })
      const waiting = await beyond.run()
      assert.equal(waiting.userDecisions.length, 1)
      assert.equal(waiting.userDecisions[0].userDecision.reason, '剩余工作涉及未授权的新仓库/新业务域，超出原交办授权')
      assert.equal(waiting.userDecisions[0].userDecision.remainingWork[0], '新建独立业务单实现未授权业务域')
      assert.equal(waiting.coordinations[0].status, 'awaiting-user')
      assert.equal(beyond.savedPlan().items.length, beyondRootCount)
      assert.equal(beyond.item(beyond.refs.y.key).included, true)
      assert.equal(beyond.item(beyond.refs.y.key).queue.ready, false)
      const workCalls = beyond.consult.submissions.filter(entry => entry.consultId.startsWith('cancel-arrange-'))
      assert.equal(workCalls.length, 0, '超范围工作不得自动投递执行')
      const calls = beyond.consult.submissions.length
      const repeat = await beyond.run()
      assert.equal(repeat.userDecisions.length, 1, '用户决策项幂等保留不重复堆叠')
      assert.equal(beyond.consult.submissions.length, calls)
      assert.match(renderCancellationCoordination(repeat), /用户确认|超范围/)
    } finally { beyond.cleanup() }
  } finally { fixture.cleanup() }
})

test('在途或已有交付证据的 Y 只更新依赖阻塞与协调记录，不重复派单、不重置 queue.resume', async () => {
  const fixture = makeFixture({ yActiveExecution: true })
  try {
    await seedPlan(fixture)
    const yBeforeQueue = structuredClone(fixture.item(fixture.refs.y.key).queue)
    const requestId = (await fixture.run()).coordinations[0].requestId
    fixture.consult.replyAsOwner({ requestId, payload: ownerPayload() })
    const done = await fixture.run()
    assert.deepEqual(done.resumed, [], '已在执行中的 Y 不重新派单')
    assert.ok(done.alreadyActive.includes(fixture.refs.y.key))
    const yAfter = fixture.item(fixture.refs.y.key)
    assert.equal(yAfter.queue.resume, yBeforeQueue.resume)
    assert.equal(fixture.savedPlan().cancellationCoordinations[0].duplicateExecutionAvoided.includes(fixture.refs.y.key), true)
  } finally { fixture.cleanup() }
})

test('安全校验：旧负责人答复/partial 缺字段/主管代答均拒绝；多仓多负责人收敛主管后可记录核实结论', async () => {
  const fixture = makeFixture()
  try {
    await seedPlan(fixture)
    const requestId = (await fixture.run()).coordinations[0].requestId
    fixture.consult.replyAsOwner({ requestId, ownerSessionId: 'beta-old-sess', payload: ownerPayload() })
    const oldOwner = await fixture.run()
    assert.equal(oldOwner.coordinations[0].status, 'rejected')
    assert.equal(fixture.item(fixture.refs.y.key).queue.ready, false)

    fixture.consult.replyAsOwner({ requestId, payload: ownerPayload({ outcome: 'partial-usable' }) })
    const missingFields = await fixture.run()
    assert.equal(missingFields.coordinations[0].status, 'rejected', 'partial-usable 缺少 usableResults/remainingWork/inScope 必须拒绝')

    await assert.rejects(
      () => fixture.run({ requestId, resolution: ownerPayload() }),
      error => error.code === 'CANCELLATION_FORBIDDEN',
    )
    assert.equal(fixture.item(fixture.refs.y.key).queue.ready, false)

    const multi = makeFixture()
    try {
      await seedPlan(multi, { withGammaDependent: true })
      const multiPending = await multi.run()
      assert.equal(multiPending.coordinations[0].target.role, 'space-manager')
      const multiDone = await multi.run({ requestId: multiPending.coordinations[0].requestId, resolution: ownerPayload() })
      assert.equal(multiDone.coordinations[0].status, 'verified')
      assert.ok(multiDone.resumed.includes(multi.refs.y.key) && multiDone.resumed.includes(multi.refs.yGamma.key))
      assert.equal(multi.item(multi.refs.z.key).queue.ready, true)
    } finally { multi.cleanup() }
  } finally { fixture.cleanup() }
})

test('暂停空间拒绝写入；无取消前置时不产生任何协调记录或投递', async () => {
  const fixture = makeFixture()
  try {
    await seedPlan(fixture)
    fixture.issues.set(fixture.refs.x.key, issueFor(fixture.refs.x, { state: 'OPEN' }))
    const empty = await fixture.run()
    assert.equal(empty.coordinations.length, 0)
    assert.equal(fixture.consult.submissions.length, 0)
    fixture.issues.set(fixture.refs.x.key, fixture.xIssue)
    fs.writeFileSync(path.join(fixture.root, 'spaces.json'), JSON.stringify({ version: 1, spaces: [{ ...fixture.space, lifecycle: { state: 'paused' } }], removals: {} }))
    await assert.rejects(() => fixture.run(), error => error.code === 'SPACE_LIFECYCLE_INACTIVE')
  } finally { fixture.cleanup() }
})
// ---- 定向返修回归：4 处对抗实测缺陷 ----

test('返修1：计划内 scope 取消（GitHub 仍 OPEN、无 detail.closure）可按 cancellationFingerprint 释放 Y，delivered-reusable 与 alternative 均覆盖', async () => {
  for (const mode of ['delivered-reusable', 'alternative']) {
    const fixture = makeFixture()
    try {
      await seedPlan(fixture, { xCancelledInScope: true })
      fixture.issues.set(fixture.refs.x.key, issueFor(fixture.refs.x, { state: 'OPEN' }))
      const xBefore = structuredClone(fixture.item(fixture.refs.x.key))
      const pending = await fixture.run()
      assert.equal(pending.coordinations.length, 1)
      const requestId = pending.coordinations[0].requestId
      assert.equal(fixture.item(fixture.refs.y.key).queue.ready, false)
      const payload = mode === 'delivered-reusable'
        ? ownerPayload({ reason: 'scope 取消后复用既有契约' })
        : ownerPayload({ outcome: 'alternative', reason: '改用替代实现 ' + fixture.refs.alt.key, alternative: { dependencyKey: 'acme-org/service-beta#88' } })
      fixture.consult.replyAsOwner({ requestId, payload })
      if (mode === 'alternative') {
        const waitAlt = await fixture.run()
        assert.deepEqual(waitAlt.resumed, [], '替代未完成时不恢复 Y')
        assert.equal(fixture.item(fixture.refs.y.key).queue.ready, false)
        fixture.issues.set(fixture.refs.alt.key, issueFor(fixture.refs.alt, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-26T03:20:00Z' }))
      }
      const done = await fixture.run()
      assert.ok(done.resumed.includes(fixture.refs.y.key), mode + ' 满足后应恢复 Y：' + JSON.stringify(done))
      const yAfter = fixture.item(fixture.refs.y.key)
      assert.equal(yAfter.queue.ready, true, JSON.stringify(yAfter.dependencyBlockers))
      assert.equal(yAfter.executableScope, 'ready')
      const sub = yAfter.cancellationSubstitutions.find(s => s.dependencyKey === fixture.refs.x.key)
      assert.ok(sub && typeof sub.cancellationFingerprint === 'string' && sub.cancellationFingerprint.length > 0, '按 cancellationFingerprint 记录释放')
      const xAfter = fixture.item(fixture.refs.x.key)
      assert.equal(xAfter.cancelled, true, 'X 仍保持计划内取消，不恢复')
      assert.deepEqual(xAfter, xBefore, 'scope 取消的 X 保持取消且字节不变（不恢复、不改状态）')
      assert.notEqual(xAfter.stateReason, 'COMPLETED')
      const again = await fixture.run()
      assert.deepEqual(again.resumed, [])
      assert.deepEqual(again.reprocessed, [])
    } finally { fixture.cleanup() }
  }
})

test('返修2：负责人换任后刷新未定案 target、新 consult 通知新现任负责人，旧任迟到答复被拒绝', async () => {
  const fixture = makeFixture()
  try {
    await seedPlan(fixture)
    const first = await fixture.run()
    const requestId = first.coordinations[0].requestId
    assert.equal(first.coordinations[0].target.ownerId, 'owner-beta-current')

    // beta 负责人换任：owner 对象与 sessionId 一起更换，并落盘 spaces.json。
    const newOwner = { id: 'owner-beta-new', role: 'repo-owner', displayName: 'Beta 新负责人', sessionId: 'beta-new-sess' }
    fixture.beta.owner = newOwner
    fixture.space.businessRepos[0].owner = newOwner
    fixture.workspaceRegistry.get = id => id === 'ws-alpha' ? { id: 'ws-alpha', path: fixture.alpha.workspacePath, sessionIds: ['manager-sess'] } : id === 'ws-beta' ? { id: 'ws-beta', path: fixture.beta.workspacePath, sessionIds: ['beta-new-sess'] } : { id: 'ws-gamma', path: fixture.gamma.workspacePath, sessionIds: ['gamma-sess'] }
    fixture.consult.ownersByRepo['ws-beta'] = ['owner-beta-new', 'beta-new-sess']
    fs.writeFileSync(path.join(fixture.root, 'spaces.json'), JSON.stringify({ version: 1, spaces: [fixture.space], removals: {} }))

    // 旧任在新通知前先发来迟到答复。
    fixture.consult.replyAsOwner({ requestId, ownerSessionId: 'beta-current-sess', payload: ownerPayload({ reason: '旧负责人迟到答复' }) })
    const afterSwap = await fixture.run()
    assert.equal(afterSwap.coordinations[0].target.ownerId, 'owner-beta-new')
    assert.equal(afterSwap.coordinations[0].target.ownerSessionId, 'beta-new-sess')
    assert.notEqual(afterSwap.coordinations[0].status, 'verified', '旧任迟到答复不得判 verified：' + JSON.stringify(afterSwap.coordinations[0]))
    assert.equal(fixture.item(fixture.refs.y.key).queue.ready, false)
    const newDelivery = afterSwap.notifications.filter(n => n.ownerSessionId === 'beta-new-sess' && n.delivered === true)
    assert.ok(newDelivery.length >= 1 || fixture.consult.submissions.some(s => s.question.includes(requestId) && fixture.consult.consults.get(s.consultId)?.ownerSessionId === 'beta-new-sess'), '新现任负责人必须收到 consult 通知')
    const activeConsultId = afterSwap.coordinations[0].activeConsultId ?? afterSwap.coordinations[0].delivery?.consultId ?? requestId
    assert.notEqual(activeConsultId === requestId && fixture.consult.consults.get(requestId)?.ownerSessionId === 'beta-current-sess', true, '若沿用旧 consultId 则未投递给新负责人')

    // 新现任负责人通过真实回投答复，即使旧任答复仍在台账也应只认新任。
    fixture.consult.replyAsOwner({ requestId, consultId: activeConsultId, ownerSessionId: 'beta-new-sess', payload: ownerPayload({ reason: '新任负责人核实结论' }) })
    const done = await fixture.run()
    assert.equal(done.coordinations[0].status, 'verified', JSON.stringify(done.coordinations[0]))
    assert.equal(done.coordinations[0].conclusion.reason, '新任负责人核实结论')
    assert.equal(done.coordinations[0].source.sessionId, 'beta-new-sess')
    assert.ok(done.resumed.includes(fixture.refs.y.key))
    assert.equal(fixture.item(fixture.refs.y.key).queue.ready, true)
  } finally { fixture.cleanup() }
})

test('返修3：双取消前置 X2/X3 各自独立维护释放与替代记录，全部解除且 queue.ready 才 resumed', async () => {
  const fixture = makeFixture()
  try {
    const x3Ref = parseIssueReference('acme-org/service-alpha#97')
    const x3Key = x3Ref.key
    fixture.issues.set(x3Key, issueFor(x3Ref, { state: 'CLOSED', stateReason: 'NOT_PLANNED', closedAt: '2026-12-26T01:05:00Z' }))
    const rows = [
      [fixture.refs.root, 'root', [fixture.refs.x.key], false],
      [fixture.refs.x, 'child', [], false],
      [x3Ref, 'child', [], false],
      [fixture.refs.y, 'child', [fixture.refs.x.key, x3Key], false],
      [fixture.refs.z, 'child', [], false],
    ]
    const items = rows.map(([r, role, deps, cancelled]) => ({
      key: r.key, repoKey: r.repoKey, host: r.host, owner: r.owner, repo: r.repo, number: r.number,
      role, relation: role === 'root' ? 'root' : 'native', title: '工单 ' + r.number, state: 'OPEN', url: r.url,
      included: true, cancelled, readiness: { blockers: [], readyToStart: true }, missing: [], baseBlockers: [],
      dependencies: [...deps], dependenciesMissing: [], dependencyConditions: [], dependencyDetails: [], dependencyBlockers: [], dependencyUnresolved: [],
      artifactRequirements: [], executableScope: 'ready',
      queue: { manualPriority: 0, unlockCount: 0, resume: false, ready: true, readyAt: '2026-12-25T00:00:00Z' },
      requirementRevision: 1, requirementDigest: null,
    }))
    const initial = await refreshPlanDependencies({ space: fixture.space, plan: { version: 1, items }, readIssue: fixture.readIssue, now: new Date('2026-12-25T12:00:00Z') })
    fixture.intakeStore.takeOverPlan({ space: fixture.space, rootRef: fixture.refs.root, rootIssue: issueFor(fixture.refs.root), plan: initial.plan, included: [], sessionId: 'manager-sess', model: null, startRequested: false, claimMainSession: true })

    const r1 = await fixture.run()
    assert.equal(r1.coordinations.length, 2, JSON.stringify(r1.coordinations.map(c => c.dependencyKey)))
    const c2 = r1.coordinations.find(c => c.dependencyKey === fixture.refs.x.key)
    const c3 = r1.coordinations.find(c => c.dependencyKey === x3Key)
    assert.ok(c2 && c3)

    fixture.consult.replyAsOwner({ requestId: c2.requestId, payload: ownerPayload({ reason: 'X2 结论：复用已交付成果' }) })
    const s2 = await fixture.run()
    assert.ok(!s2.resumed.includes(fixture.refs.y.key), 'X3 未解除时 s2.resumed 不得包含 Y2：' + JSON.stringify(s2.resumed))
    const yMid = fixture.item(fixture.refs.y.key)
    assert.equal(yMid.queue.ready, false)
    assert.ok(yMid.dependencyBlockers.some(b => b.includes(c3.requestId) && b.startsWith('[前置取消核实]')), 'X3 的 hold 标记不得被误剥离：' + JSON.stringify(yMid.dependencyBlockers))

    fixture.consult.replyAsOwner({ requestId: c3.requestId, payload: ownerPayload({ reason: 'X3 结论：替代条件已完成' }) })
    const s3 = await fixture.run()
    assert.ok(s3.resumed.includes(fixture.refs.y.key), '双前置均满足后恢复 Y2：' + JSON.stringify(s3))
    const yDone = fixture.item(fixture.refs.y.key)
    assert.equal(yDone.queue.ready, true)
    const subs = yDone.cancellationSubstitutions.filter(s => s.dependencyKey === fixture.refs.x.key || s.dependencyKey === x3Key)
    assert.equal(subs.length, 2, '两个前置的 cancellationSubstitutions 都必须保留：' + JSON.stringify(yDone.cancellationSubstitutions))
    assert.ok(subs.some(s => s.dependencyKey === fixture.refs.x.key && s.reason === 'X2 结论：复用已交付成果'))
    assert.ok(subs.some(s => s.dependencyKey === x3Key && s.reason === 'X3 结论：替代条件已完成'))
    const again = await fixture.run()
    assert.deepEqual(again.resumed, [])
    assert.deepEqual(again.reprocessed, [])
    assert.equal(fixture.item(fixture.refs.y.key).cancellationSubstitutions.filter(s => s.dependencyKey === fixture.refs.x.key || s.dependencyKey === x3Key).length, 2)
  } finally { fixture.cleanup() }
})

test('返修4：保留传递影响闭包 affected 但仅对直连释放 X 闭包；替代/承接单读取瞬时失败保守等待不崩溃', async () => {
  const fixture = makeFixture()
  try {
    const base = await seedPlan(fixture)
    const yKey = fixture.refs.y.key
    const downstreamKey = fixture.refs.t.key
    const rawPlan = fixture.savedPlan()
    rawPlan.items = rawPlan.items.map(item => item.key === yKey ? { ...item, dependencies: [fixture.refs.x.key] } : item.key === downstreamKey ? { ...item, dependencies: [yKey] } : item)
    await refreshPlanDependencies({ space: fixture.space, plan: rawPlan, readIssue: fixture.readIssue })
    fixture.intakeStore.refreshPlan({ ref: fixture.refs.root, sessionId: 'manager-sess', plan: rawPlan, summary: { seedTransitive: true } })

    const pending = await fixture.run()
    assert.equal(pending.coordinations.length, 1)
    const coord = pending.coordinations[0]
    assert.deepEqual(coord.dependentKeys, [yKey], '直连 dependentKeys 只有 Y')
    assert.ok(coord.affected.includes(yKey) && coord.affected.includes(downstreamKey), 'affected 应保留传递下游闭包：' + JSON.stringify(coord.affected))

    fixture.consult.replyAsOwner({ requestId: coord.requestId, payload: ownerPayload({ outcome: 'alternative', reason: '改用替代工单', alternative: { dependencyKey: fixture.refs.alt.key } }) })
    const transientFailure = await fixture.run({
      readIssue: async opts => {
        if (opts.ref.key === fixture.refs.alt.key) throw new Error('ETIMEDOUT: transient gh read failure')
        return fixture.readIssue(opts)
      },
    })
    assert.equal(transientFailure.coordinations[0].alternativeState.satisfied, false)
    assert.deepEqual(transientFailure.resumed, [])
    assert.equal(fixture.item(fixture.refs.y.key).queue.ready, false)

    fixture.issues.set(fixture.refs.alt.key, issueFor(fixture.refs.alt, { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-26T03:30:00Z' }))
    const done = await fixture.run()
    assert.ok(done.resumed.includes(yKey))
    assert.equal(fixture.item(fixture.refs.y.key).queue.ready, true)
    const releaseEntries = fixture.savedPlan().dependencyVerifications.filter(e => e.cancellationRequestId)
    assert.deepEqual(releaseEntries.map(e => e.dependentKey), [yKey], '只对直连 dependentKeys 释放 X 闭包，不给下游直连释放')
    assert.ok(base.items.length > 0)
  } finally { fixture.cleanup() }
})
