import test from 'node:test'
import assert from 'node:assert/strict'
import { parseIssueReference, analyzeUserInstruction } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import {
  analyzeIteration, analyzePlanInstruction, collectIssueDeclarations, executeCoordinateIteration,
  renderCoordinatePlan, validateOwnerReceipt, deliverPlanHandoff, businessChangeId, itemContentHash,
} from '../plugin/dsh-ghost-hive/lib/coordinate.js'

const COORD = 'acme-org/hive-coord'
const SERVICE = 'acme-org/service-alpha'

function repo(workspaceId, path, fullName, ownerId) {
  const [owner, name] = fullName.split('/')
  return {
    workspaceId, workspacePath: path, repoName: name, displayName: name,
    remote: { name: 'origin', url: `https://github.com/${fullName}.git`, host: 'github.com', owner, repo: name },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: ownerId, role: 'repo-owner', displayName: `${name} 仓库负责人`, sessionId: null },
  }
}

function space(overrides = {}) {
  return {
    id: 'space-1', name: '迭代协调空间', multiRepoMode: true,
    coordinationRepo: repo('ws-coord', '/repo/coord', COORD, 'owner-coord'),
    businessRepos: [repo('ws-service', '/repo/service', SERVICE, 'owner-service')],
    ...overrides,
  }
}

function issue(overrides = {}) {
  return {
    number: 1, title: '夹具工单', bodyExcerpt: '', bodyTruncated: false, state: 'OPEN',
    labels: [], url: 'https://github.com/acme-org/hive-coord/issues/1',
    blockedBy: [], blockedByTotal: 0, blockedByTruncated: false,
    subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false,
    ...overrides,
  }
}

function dep(reference) { return { ...parseIssueReference(reference), title: '前置' } }

function entry(reference, issueOverrides = {}, boundSpace = space()) {
  const ref = parseIssueReference(reference)
  const all = [boundSpace.coordinationRepo, ...(boundSpace.businessRepos ?? [])].filter(Boolean)
  const target = all.find(item => item.remote && `github.com/${item.remote.owner}/${item.remote.repo}` === ref.repoKey) ?? null
  return { ref, repo: target, issue: issue({ number: ref.number, url: ref.url, ...issueOverrides }) }
}

// By default every fixture entry is named in the simulated current user turn.
function planOf(entries, options = {}) {
  const defaults = {
    space: space(),
    userReferenceKeys: entries.map(item => item.ref.key),
    currentSessionId: 'session-main',
    now: () => '2026-12-22T00:00:00.000Z',
  }
  return analyzeIteration({ ...defaults, ...options, entries })
}

function registryOf(boundSpace) {
  const rows = []
  for (const item of [boundSpace.coordinationRepo, ...(boundSpace.businessRepos ?? [])].filter(Boolean)) {
    rows.push({ id: item.workspaceId, path: item.workspacePath, title: item.repoName, sessionIds: ['session-main'] })
  }
  return { get: id => rows.find(row => row.id === id), list: () => rows }
}

function agentIn(cwd, text = '') {
  const events = text
    ? [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
      { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
    ]
    : []
  return {
    session: { id: 'session-main', header: { id: 'session-main', cwd }, readEvents: async () => events },
    model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo' }) },
  }
}

const KEY = (reference) => 'github.com/' + reference
const changeIdOf = (reference, issueOverrides = {}, ordinal = 1) => {
  const ref = parseIssueReference(reference)
  return businessChangeId(ref.key, ordinal, itemContentHash(issue({ number: ref.number, url: ref.url, ...issueOverrides })))
}

test('declarations come from labels and line-start markers only', () => {
  const declarations = collectIssueDeclarations(issue({
    labels: ['business-change', 'resource:cache-lock'],
    bodyExcerpt: [
      '业务变更: 调整结算接口返回字段',
      '重大技术调整: 更换队列实现',
      '互斥资源: db-migration, port-8080',
      '涉及文件: src/api.ts, src/db.ts',
      '普通说明提到业务变更：此行不算声明',
      '```',
      '业务变更: 代码块里的声明也不生效',
      '```',
    ].join('\n'),
  }))
  assert.deepEqual(declarations.businessChanges, ['工单标签声明业务变更', '调整结算接口返回字段'])
  assert.deepEqual(declarations.technicalAdjustments, [{ summary: '更换队列实现', major: true }])
  assert.deepEqual(declarations.resources, ['cache-lock', 'db-migration', 'port-8080'])
  assert.deepEqual(declarations.files, ['src/api.ts', 'src/db.ts'])
})

test('analyzePlanInstruction: only one interpretable affirmative instruction counts; negated, conditional or discussion text changes nothing', () => {
  const goodId = 'bc:github.com/acme-org/hive-coord#101:1:aaaaaaaa'
  const text = `制定迭代计划：acme-org/hive-coord#101 和 acme-org/service-alpha#201，确认业务变更 ${goodId}，并开工，协商`
  const instruction = analyzePlanInstruction(text)
  assert.deepEqual(instruction.references.map(ref => ref.key), [KEY('acme-org/hive-coord#101'), KEY('acme-org/service-alpha#201')])
  assert.deepEqual(instruction.confirmedBusinessChangeIds, [goodId])
  assert.equal(instruction.startRequested, true)
  assert.equal(instruction.handoffRequested, true)

  // The lead's reproductions: negation and condition must not confirm or hand off.
  const negated = analyzePlanInstruction('先不要确认 bc:github.com/acme/service#21:0，也不要交接。')
  assert.deepEqual(negated.confirmedBusinessChangeIds, [])
  assert.equal(negated.handoffRequested, false)
  const conditional = analyzePlanInstruction('如果批准 bc:github.com/acme/service#21:0，再交接。')
  assert.deepEqual(conditional.confirmedBusinessChangeIds, [])
  assert.equal(conditional.handoffRequested, false)
  // Questions and reported speech never confirm or hand off (lead's reproduced paths).
  const question = analyzePlanInstruction('是否批准 bc:github.com/acme/service#21:1:ab112233？')
  assert.deepEqual(question.confirmedBusinessChangeIds, [])
  assert.equal(question.handoffRequested, false)
  const reported = analyzePlanInstruction('甲说 确认 bc:github.com/acme/service#21:1:ab112233。')
  assert.deepEqual(reported.confirmedBusinessChangeIds, [])
  assert.equal(reported.handoffRequested, false)
  // Strict command format: trailing extra text invalidates the whole confirm clause.
  assert.deepEqual(analyzePlanInstruction('确认业务变更 bc:x/y/z#1:1:aaaaaaaa 另外再想想').confirmedBusinessChangeIds, [])
  assert.deepEqual(analyzePlanInstruction('顺便确认业务变更 bc:x/y/z#1:1:aaaaaaaa').confirmedBusinessChangeIds, [])
  // A comma cannot cut a condition away from its consequence.
  const splitCondition = analyzePlanInstruction('如果测试通过，确认业务变更 bc:x/y/z#1:1:aaaaaaaa')
  assert.deepEqual(splitCondition.confirmedBusinessChangeIds, [])
  // Discussion mentions never authorize items, confirm nothing and wake no one.
  const discussion = analyzePlanInstruction('看看 acme-org/hive-coord#101 和 acme-org/service-alpha#201 有没有风险，先讨论')
  assert.equal(discussion.references.length, 0)
  assert.deepEqual(discussion.confirmedBusinessChangeIds, [])
  assert.equal(discussion.handoffRequested, false)
  // A direct takeover command still counts as item authorization (#19 shape).
  const takeover = analyzePlanInstruction('接管 acme-org/hive-coord#101 并开工')
  assert.deepEqual(takeover.references.map(ref => ref.key), [KEY('acme-org/hive-coord#101')])
  assert.equal(takeover.startRequested, true)
  // Question / negated / conditional starts stay unstarted.
  assert.equal(analyzePlanInstruction('这批工单风险大吗？').references.length, 0)
  assert.equal(analyzePlanInstruction('这批工单风险大吗？').startRequested, false)
  assert.equal(analyzePlanInstruction('先别开工').startRequested, false)
  assert.equal(analyzePlanInstruction('等下周再开工').startRequested, false)
})

test('one batch groups repositories and plans one handoff per involved repository, never per issue', () => {
  const plan = planOf([
    entry(`${COORD}#101`),
    entry(`${COORD}#102`),
    entry(`${COORD}#103`),
    entry(`${SERVICE}#201`),
    entry(`${SERVICE}#202`),
    entry('other-org/unbound#301'),
    entry(`${COORD}#104`, { state: 'CLOSED' }),
  ])
  assert.equal(plan.participants.length, 2)
  assert.equal(plan.wakePlan.plannedWakes, 2)
  assert.equal(plan.wakePlan.wakesPerIssue, 0)
  assert.equal(plan.wakePlan.sessionsCreated, 0)
  assert.equal(plan.handoff.ownerEnvelopes.length, 2)
  assert.ok(plan.handoff.ownerEnvelopes.every(envelope => envelope.consultId.startsWith(`plan:${plan.planId}:`)))
  assert.deepEqual(plan.handoff.ownerEnvelopes.map(envelope => envelope.issueKeys.length).sort(), [2, 3])
  assert.equal(plan.batch.issueCount, 5)
  assert.ok(plan.items.find(item => item.key === 'github.com/other-org/unbound#301')?.missing[0].includes('未绑定'))
  assert.equal(plan.items.find(item => item.key === KEY(`${COORD}#104`))?.role, 'evidence')
  assert.deepEqual(plan.participants.map(item => item.owner.id).sort(), ['owner-coord', 'owner-service'])
  assert.equal(plan.authorization.mode, 'user-direct-instruction')
})

test('dependencies inside and outside the batch are listed and cycles block dispatch', () => {
  const acyclic = planOf([
    entry(`${COORD}#101`, { blockedBy: [dep(`${COORD}#102`)] }),
    entry(`${COORD}#102`, { blockedBy: [dep(`${COORD}#103`), dep(`${SERVICE}#201`)] }),
    entry(`${COORD}#103`),
  ])
  assert.deepEqual(acyclic.dependencies.edges.map(edge => `${edge.from}->${edge.to}`).sort(), [
    KEY(`${COORD}#102`) + '->' + KEY(`${COORD}#101`),
    KEY(`${COORD}#103`) + '->' + KEY(`${COORD}#102`),
  ].sort())
  assert.deepEqual(acyclic.items.find(item => item.number === 102).externalDependencies.map(item => item.dependsOn), [KEY(`${SERVICE}#201`)])
  assert.deepEqual(acyclic.dispatch.executionOrder, [KEY(`${COORD}#103`), KEY(`${COORD}#102`), KEY(`${COORD}#101`)])
  assert.equal(acyclic.dependencies.cycles.length, 0)

  const cyclic = planOf([
    entry(`${COORD}#101`, { blockedBy: [dep(`${COORD}#102`)] }),
    entry(`${COORD}#102`, { blockedBy: [dep(`${COORD}#101`)] }),
  ])
  assert.equal(cyclic.dependencies.cycles.length, 1)
  assert.equal(cyclic.dispatch.state, 'blocked-dependency-cycle')
  assert.equal(cyclic.dispatch.dispatched, false)
})

test('workspace, shared-resource and file conflicts produce owners and one joint verification group', () => {
  const plan = planOf([
    entry(`${COORD}#101`, { bodyExcerpt: '涉及文件: src/api.ts\n互斥资源: db-migration' }),
    entry(`${COORD}#102`, { bodyExcerpt: '涉及文件: src/api.ts' }),
    entry(`${SERVICE}#201`, { bodyExcerpt: '互斥资源: db-migration' }),
  ])
  const kinds = plan.resourceConflicts.map(conflict => `${conflict.kind}:${conflict.resource}`).sort()
  assert.deepEqual(kinds, ['file-overlap:src/api.ts', 'shared-resource:db-migration', 'workspace:ws-coord'].sort())
  const workspace = plan.resourceConflicts.find(conflict => conflict.kind === 'workspace')
  assert.deepEqual(workspace.holders, [KEY(`${COORD}#101`), KEY(`${COORD}#102`)])
  assert.deepEqual(workspace.ownerIds, ['owner-coord'])
  assert.equal(plan.jointVerification.length, 1)
  assert.deepEqual(plan.jointVerification[0].issueKeys, [KEY(`${COORD}#101`), KEY(`${COORD}#102`), KEY(`${SERVICE}#201`)])
  assert.deepEqual(plan.jointVerification[0].ownerIds, ['owner-coord', 'owner-service'])
  assert.ok(plan.jointVerification[0].reasons.some(reason => reason.includes('db-migration')))
})

test('business changes stay blocked until the exact change IDs are confirmed by the user', () => {
  const entries = [entry(`${COORD}#101`, { labels: ['business-change'] })]
  const changeId = changeIdOf(`${COORD}#101`, { labels: ['business-change'] })
  const blocked = planOf(entries)
  assert.equal(blocked.businessChanges[0].id, changeId)
  assert.equal(blocked.dispatch.state, 'blocked-user-confirmation')
  assert.equal(blocked.dispatch.requiresUserConfirmation, true)
  assert.deepEqual(blocked.dispatch.blockedBy, [changeId])
  assert.equal(blocked.dispatch.dispatched, false)

  const wrong = planOf(entries, { confirmedBusinessChangeIds: ['bc:other:1'], startRequested: true })
  assert.equal(wrong.dispatch.state, 'blocked-user-confirmation')

  const confirmedNoStart = planOf(entries, { confirmedBusinessChangeIds: [changeId] })
  assert.equal(confirmedNoStart.businessChanges[0].approved, true)
  assert.equal(confirmedNoStart.dispatch.state, 'waiting-for-start')
  assert.equal(confirmedNoStart.dispatch.dispatched, false)

  const confirmedStarted = planOf(entries, { confirmedBusinessChangeIds: [changeId], startRequested: true })
  assert.equal(confirmedStarted.dispatch.state, 'ready-for-dispatch')
  assert.equal(confirmedStarted.dispatch.started, true)
  assert.equal(confirmedStarted.dispatch.dispatched, false)
})

test('major technical adjustments are notified even inside authorization', () => {
  const inside = planOf([entry(`${COORD}#101`, { labels: ['major-technical'] })])
  assert.equal(inside.notifications.length, 1)
  assert.equal(inside.notifications[0].pending, true)
  assert.equal(inside.notifications[0].canProceed, true)
  assert.equal(inside.dispatch.state, 'waiting-for-start')
  const minor = planOf([entry(`${COORD}#101`, { labels: ['technical-change'] })])
  assert.equal(minor.notifications.length, 0)
})

test('without user evidence the plan is read-only discussion: no start, no confirmations, no authorization', () => {
  const entries = [entry(`${COORD}#101`, { labels: ['business-change', 'major-technical'] })]
  const changeId = changeIdOf(`${COORD}#101`, { labels: ['business-change', 'major-technical'] })
  const plan = planOf(entries, { userReferenceKeys: [], confirmedBusinessChangeIds: [changeId], startRequested: true })
  assert.equal(plan.authorization.mode, 'none')
  assert.equal(plan.dispatch.state, 'read-only-discussion')
  assert.equal(plan.dispatch.started, false)
  assert.equal(plan.dispatch.dispatched, false)
  assert.equal(plan.businessChanges[0].approved, false)
  assert.ok(plan.dispatch.blockedBy.includes(`unauthorized:${KEY(`${COORD}#101`)}`))
  const rendered = renderCoordinatePlan(plan)
  assert.match(rendered, /只读讨论/)
  assert.match(rendered, /已开工=false/)
})

test('mixed evidence keeps unauthorized items out of dispatch', () => {
  const plan = planOf([
    entry(`${COORD}#101`),
    entry(`${SERVICE}#201`),
  ], { userReferenceKeys: [KEY(`${COORD}#101`)], startRequested: true })
  assert.equal(plan.authorization.mode, 'none')
  assert.equal(plan.dispatch.state, 'read-only-discussion')
  assert.equal(plan.dispatch.started, false)
  assert.ok(plan.dispatch.blockedBy.includes(`unauthorized:${KEY(`${SERVICE}#201`)}`))
})

test('owner receipts: only ledger-verified entries count as handed off; everything else stays pending-verification', () => {
  const plan = planOf([entry(COORD + '#101'), entry(SERVICE + '#201')])
  // Without the registered consult ledger nothing can be verified: always pending,
  // no matter what a model-supplied summary or timestamp claims.
  const noLedger = validateOwnerReceipt(plan, { repoKey: 'github.com/' + SERVICE, ownerId: 'owner-service', issueKeys: [KEY(SERVICE + '#201')], summary: '已完成分析', acceptedAt: '2026-12-22T00:00:00Z' })
  assert.equal(noLedger.accepted, false)
  assert.equal(noLedger.status, 'pending-verification')
  // Plan-scope failures and arbitrary objects never throw and never count.
  for (const receipt of [
    { repoKey: 'github.com/other/unbound', issueKeys: ['x'] },
    { repoKey: 'github.com/' + SERVICE, ownerId: 'owner-coord', issueKeys: [KEY(SERVICE + '#201')] },
    { repoKey: 'github.com/' + SERVICE, issueKeys: [KEY(COORD + '#101')] },
    { repoKey: 'github.com/' + SERVICE },
    null,
    'not-an-object',
  ]) {
    const result = validateOwnerReceipt(plan, receipt)
    assert.equal(result.accepted, false)
    assert.equal(result.status, 'pending-verification')
  }

  // With the real ledger: someone else's consult or reply never counts.
  const consultId = plan.handoff.ownerEnvelopes.find(envelope => envelope.repoKey === 'github.com/' + SERVICE).consultId
  const goodStatus = {
    consults: { [consultId]: { ownerId: 'owner-service', ownerSessionId: 'owner-session-service', delivered: true } },
    replies: { ['reply:' + consultId]: { routed: true, toSessionId: 'session-main', fromSessionId: 'owner-session-service' } },
  }
  const good = validateOwnerReceipt(plan, { repoKey: 'github.com/' + SERVICE, ownerId: 'owner-service', issueKeys: [KEY(SERVICE + '#201')] }, { consultStatus: goodStatus, mainSessionId: 'session-main' })
  assert.equal(good.accepted, true)
  assert.equal(good.status, 'verified')
  assert.equal(validateOwnerReceipt(plan, { repoKey: 'github.com/' + SERVICE, ownerId: 'owner-service', issueKeys: [KEY(SERVICE + '#201')] }, { consultStatus: { consults: {}, replies: {} }, mainSessionId: 'session-main' }).status, 'pending-verification')
  assert.equal(validateOwnerReceipt(plan, { repoKey: 'github.com/' + SERVICE, ownerId: 'owner-service', issueKeys: [KEY(SERVICE + '#201')] }, { consultStatus: goodStatus, mainSessionId: 'session-other' }).status, 'pending-verification')
  const otherPlanStatus = {
    consults: { ['plan:other-plan:github.com/' + SERVICE]: { ownerId: 'owner-service', ownerSessionId: 'owner-session-service', delivered: true } },
    replies: {},
  }
  assert.equal(validateOwnerReceipt(plan, { repoKey: 'github.com/' + SERVICE, ownerId: 'owner-service', issueKeys: [KEY(SERVICE + '#201')], consultId: 'plan:other-plan:github.com/' + SERVICE }, { consultStatus: otherPlanStatus, mainSessionId: 'session-main' }).status, 'pending-verification')
  // Delivered but not yet routed -> still pending.
  assert.equal(validateOwnerReceipt(plan, { repoKey: 'github.com/' + SERVICE, ownerId: 'owner-service', issueKeys: [KEY(SERVICE + '#201')] }, { consultStatus: { consults: goodStatus.consults, replies: {} }, mainSessionId: 'session-main' }).status, 'pending-verification')
})
test('handoff delivery wakes each repository once per plan and reuses the effective handoff on repeat', async () => {
  const plan = planOf([entry(COORD + '#101'), entry(SERVICE + '#201')])
  const calls = []
  const consult = {
    submitConsultation: async input => {
      calls.push(input)
      return { accepted: true, delivered: true, duplicate: calls.filter(item => item.consultId === input.consultId).length > 1, consultId: input.consultId, ownerSessionId: 'owner-session-' + input.repository }
    },
  }
  const first = await deliverPlanHandoff({ plan, consult, fromSessionId: 'session-main' })
  assert.equal(first.length, 2)
  assert.equal(calls.length, 2)
  assert.ok(calls.every(input => input.coordinator === true && input.fromSessionId === 'session-main'))
  assert.deepEqual(calls.map(input => input.consultId).sort(), plan.handoff.ownerEnvelopes.map(envelope => envelope.consultId).sort())
  const second = await deliverPlanHandoff({ plan, consult, fromSessionId: 'session-main' })
  assert.equal(second.length, 2)
  assert.equal(second.filter(item => item.duplicate).length, 2, 'repeated plan reuses the same consultIds instead of waking again')
  assert.equal(plan.handoff.deliveries.length, 2)
})

test('the tool entry reads each bound reference once and honors only user-turn evidence', async () => {
  const boundSpace = space()
  const reads = []
  const readIssue = async ({ ref }) => {
    reads.push(ref.key)
    return issue({ number: ref.number, title: '工单 ' + ref.number, url: ref.url, labels: ref.number === 101 ? ['business-change'] : [] })
  }
  const refs = [COORD + '#101', COORD + '#101', SERVICE + '#201', 'other-org/unbound#301']
  const confirmId = businessChangeId(KEY(COORD + '#101'), 1, itemContentHash(issue({ number: 101, title: '工单 101', labels: ['business-change'] })))
  const text = '制定迭代计划：' + refs.slice(0, 3).join(' ') + '，并开工，协商，确认业务变更 ' + confirmId
  const consultCalls = []
  const consult = { submitConsultation: async input => { consultCalls.push(input); return { accepted: true, delivered: true, duplicate: false, consultId: input.consultId } } }
  const result = await executeCoordinateIteration({
    listSpaces: () => [boundSpace],
    workspaceRegistry: registryOf(boundSpace),
    agent: agentIn('/repo/coord', text),
    spaceId: 'space-1',
    references: refs,
    readIssue,
    consult,
  })
  assert.deepEqual(reads, [KEY(COORD + '#101'), KEY(SERVICE + '#201')])
  assert.equal(result.plan.participants.length, 2)
  assert.equal(result.plan.dispatch.state, 'ready-for-dispatch')
  assert.equal(result.plan.dispatch.started, true)
  assert.equal(result.plan.dispatch.dispatched, false)
  assert.equal(result.plan.businessChanges[0].approved, true)
  assert.equal(result.userInstruction.handoffRequested, true)
  assert.equal(result.deliveries.length, 2)
  assert.ok(consultCalls.every(input => input.coordinator === true))

  await assert.rejects(
    executeCoordinateIteration({ listSpaces: () => [boundSpace], workspaceRegistry: registryOf(boundSpace), agent: agentIn('/repo/coord', '制定迭代计划：' + COORD + '#101，协商'), spaceId: 'space-1', references: [COORD + '#101'], readIssue, consult: null }).then(() => null),
    error => error.code === 'CONSULT_UNAVAILABLE',
  )
})

test('a caller outside the space, and a discussion without user evidence, stay read-only', async () => {
  const boundSpace = space()
  const readIssue = async ({ ref }) => issue({ number: ref.number, title: 'x', url: ref.url })
  await assert.rejects(
    executeCoordinateIteration({ listSpaces: () => [boundSpace], workspaceRegistry: registryOf(boundSpace), agent: agentIn('/repo/outside', '制定迭代计划：' + COORD + '#101'), spaceId: 'space-1', references: [COORD + '#101'], readIssue }).then(() => null),
    error => error.code === 'SPACE_ACCESS_DENIED',
  )
  const discussion = await executeCoordinateIteration({
    listSpaces: () => [boundSpace],
    workspaceRegistry: registryOf(boundSpace),
    agent: agentIn('/repo/coord', '这批工单风险大吗？'),
    spaceId: 'space-1',
    references: [COORD + '#101'],
    readIssue,
  })
  assert.equal(discussion.plan.authorization.mode, 'none')
  assert.equal(discussion.plan.dispatch.state, 'read-only-discussion')
  assert.equal(discussion.plan.dispatch.started, false)
})

test('negated or conditional plain messages keep confirmations, handoff and start unchanged even with registered evidence', async () => {
  const boundSpace = space()
  const reads = []
  const readIssue = async ({ ref }) => { reads.push(ref.key); return issue({ number: ref.number, title: 'x', url: ref.url, labels: ['business-change'] }) }
  const intakeStore = {
    listTakeovers: () => [{
      spaceId: 'space-1', repoKey: 'github.com/' + COORD, number: 101,
      mainSessionId: 'session-main', issueState: 'OPEN',
      startIntent: { requested: true, requestedAt: '2026-12-21T00:00:00Z', sessionId: 'session-main' },
    }],
  }
  const consultCalls = []
  const consult = { submitConsultation: async input => { consultCalls.push(input); return { accepted: true, delivered: true, duplicate: false, consultId: input.consultId } } }
  for (const text of [
    '先不要确认 bc:github.com/acme/service#21:0，也不要交接。',
    '如果批准 bc:github.com/acme/service#21:0，再交接。',
    '这批工单先讨论，不交接也不开工。',
    '是否批准 ' + changeIdOf(COORD + '#101', { labels: ['business-change'] }) + '？',
    '甲说 确认 ' + changeIdOf(COORD + '#101', { labels: ['business-change'] }) + '。',
  ]) {
    const result = await executeCoordinateIteration({
      listSpaces: () => [boundSpace],
      workspaceRegistry: registryOf(boundSpace),
      agent: agentIn('/repo/coord', text),
      spaceId: 'space-1',
      references: [COORD + '#101'],
      intakeStore,
      readIssue,
      consult,
    })
    assert.equal(result.plan.businessChanges.every(change => change.approved === false), true)
    assert.equal(result.userInstruction.handoffRequested, false)
    assert.equal(result.userInstruction.startRequested, false)
    assert.equal(result.deliveries, undefined)
  }
  assert.equal(consultCalls.length, 0, 'adversarial plain messages wake no owner')
  assert.equal(reads.length, 5)
})

test('intake evidence is filtered to this space, this coordination session and a still-valid record', async () => {
  const boundSpace = space()
  const readIssue = async ({ ref }) => issue({ number: ref.number, title: 'x', url: ref.url })
  const run = intakeStore => executeCoordinateIteration({
    listSpaces: () => [boundSpace],
    workspaceRegistry: registryOf(boundSpace),
    agent: agentIn('/repo/coord', '重新制定这批迭代计划'),
    spaceId: 'space-1',
    references: [COORD + '#101'],
    intakeStore,
    readIssue,
  })
  const valid = { spaceId: 'space-1', repoKey: 'github.com/' + COORD, number: 101, mainSessionId: 'session-main', issueState: 'OPEN', startIntent: { requested: true, sessionId: 'session-main' } }
  const ok = await run({ listTakeovers: () => [valid] })
  assert.equal(ok.plan.authorization.mode, 'registered-intake')
  assert.equal(ok.plan.dispatch.started, true)
  // Another space, another session, a closed (revoked) record, or a takeover without start: none count.
  for (const record of [
    { ...valid, spaceId: 'space-other' },
    { ...valid, mainSessionId: 'session-someone-else', startIntent: { requested: true, sessionId: 'session-someone-else' } },
    { ...valid, issueState: 'CLOSED' },
    { ...valid, startIntent: { requested: false, sessionId: null } },
    { ...valid, scope: { cancelled: true } },
    { ...valid, scope: { state: 'cancelled' } },
    { ...valid, cancelled: true },
  ]) {
    const result = await run({ listTakeovers: () => [record] })
    assert.equal(result.plan.authorization.mode, 'none', JSON.stringify(record))
    assert.equal(result.plan.dispatch.started, false)
    assert.equal(result.plan.dispatch.state, 'read-only-discussion')
  }
  // A child withdrawn from its root plan's selected scope no longer authorizes a start.
  const childKey = 'github.com/' + SERVICE + '#201'
  const child = { spaceId: 'space-1', repoKey: 'github.com/' + SERVICE, number: 201, parentKey: 'github.com/' + COORD + '#101', mainSessionId: 'session-main', issueState: 'OPEN', startIntent: { requested: true, sessionId: 'session-main' } }
  const root = { spaceId: 'space-1', repoKey: 'github.com/' + COORD, number: 101, mainSessionId: 'session-main', issueState: 'OPEN', startIntent: { requested: true, sessionId: 'session-main' }, plan: { version: 1, items: [], scope: { mode: 'only', selected: ['github.com/' + COORD + '#101'], excluded: [] } } }
  const withdrawn = await executeCoordinateIteration({
    listSpaces: () => [space()],
    workspaceRegistry: registryOf(space()),
    agent: agentIn('/repo/coord', '重新制定这批迭代计划'),
    spaceId: 'space-1',
    references: [SERVICE + '#201'],
    intakeStore: { listTakeovers: () => [child, root] },
    readIssue: async ({ ref }) => issue({ number: ref.number, title: 'x', url: ref.url }),
  })
  assert.equal(withdrawn.plan.authorization.mode, 'none')
  assert.equal(withdrawn.plan.dispatch.started, false)
  // Sanity: the still-selected child does authorize.
  root.plan.scope.selected.push(childKey)
  root.plan.items.push({ key: childKey, included: true })
  const kept = await executeCoordinateIteration({
    listSpaces: () => [space()],
    workspaceRegistry: registryOf(space()),
    agent: agentIn('/repo/coord', '重新制定这批迭代计划'),
    spaceId: 'space-1',
    references: [SERVICE + '#201'],
    intakeStore: { listTakeovers: () => [child, root] },
    readIssue: async ({ ref }) => issue({ number: ref.number, title: 'x', url: ref.url }),
  })
  assert.equal(kept.plan.dispatch.started, true)
  root.plan.items[0] = { key: childKey, included: false, cancelled: true }
  const cancelled = await executeCoordinateIteration({
    listSpaces: () => [space()],
    workspaceRegistry: registryOf(space()),
    agent: agentIn('/repo/coord', '制定迭代计划：' + SERVICE + '#201，开工'),
    spaceId: 'space-1',
    references: [SERVICE + '#201'],
    intakeStore: { listTakeovers: () => [child, root] },
    readIssue: async ({ ref }) => issue({ number: ref.number, title: 'x', url: ref.url }),
  })
  assert.equal(cancelled.plan.authorization.mode, 'none')
  assert.equal(cancelled.plan.dispatch.started, false)
})

test('confirmation IDs and plan identity bind to the issue content version', () => {
  const base = entry(COORD + '#101', { labels: ['business-change'] })
  const changed = entry(COORD + '#101', { labels: ['business-change'], title: '标题被外部改动' })
  const planA = planOf([base])
  const idA = planA.businessChanges[0].id
  assert.match(idA, /^bc:github\.com\/acme-org\/hive-coord#101:1:[0-9a-f]{8}$/)
  // Same content -> same ID; external change -> new ID, old confirmation string no longer exists.
  const planB = planOf([entry(COORD + '#101', { labels: ['business-change'] })])
  assert.equal(planB.businessChanges[0].id, idA)
  const planC = planOf([changed])
  assert.notEqual(planC.businessChanges[0].id, idA)
  assert.equal(planC.businessChanges[0].approved, false, 'a confirmation of the old content version is never reused')
  assert.equal(planOf([base], { confirmedBusinessChangeIds: [idA] }).businessChanges[0].approved, true)
  assert.equal(planOf([changed], { confirmedBusinessChangeIds: [idA] }).businessChanges[0].approved, false)
  // Plan identity: same batch + same content dedups; substantive change produces a new plan version.
  assert.equal(planA.planId, planB.planId)
  assert.notEqual(planA.planId, planC.planId)
})

test('a failed issue read becomes a visible gap and does not abort the batch', async () => {
  const boundSpace = space()
  const text = '制定迭代计划：' + COORD + '#101 和 ' + SERVICE + '#201'
  const result = await executeCoordinateIteration({
    listSpaces: () => [boundSpace],
    workspaceRegistry: registryOf(boundSpace),
    agent: agentIn('/repo/coord', text),
    spaceId: 'space-1',
    references: [COORD + '#101', SERVICE + '#201'],
    readIssue: async ({ ref }) => {
      if (ref.number === 201) throw new Error('gh 读取失败')
      return issue({ number: ref.number, title: '可读工单', url: ref.url })
    },
  })
  const gap = result.plan.items.find(item => item.number === 201)
  assert.equal(gap.role, 'gap')
  assert.ok(gap.missing[0].includes('gh 读取失败'))
  assert.equal(result.plan.participants.length, 1)
})

test('the plan ID is stable for the same batch and the rendered plan carries the handoff facts', () => {
  const entries = [entry(COORD + '#101'), entry(SERVICE + '#201')]
  const first = planOf(entries)
  const second = planOf([...entries].reverse(), { now: () => '2026-12-22T09:09:09.000Z' })
  assert.equal(first.planId, second.planId)
  assert.notEqual(planOf([entry(COORD + '#101')]).planId, first.planId)
  const rendered = renderCoordinatePlan(first)
  assert.match(rendered, /迭代协调计划 plan-[0-9a-f]{16}-[0-9a-f]{8}/)
  assert.match(rendered, /不逐单唤醒/)
  assert.match(rendered, /交接：2 个仓库信封/)
  assert.match(rendered, /已派单=false/)
  assert.match(rendered, /授权依据：当前用户直接指令/)
})

test('renderCoordinatePlan emits one exact copyable next step per state without weakening read-only gating', () => {
  // Single read-only ticket: prefer one most direct takeover command.
  const singleReadOnly = planOf([entry(COORD + '#101')], { userReferenceKeys: [], startRequested: true })
  assert.equal(singleReadOnly.dispatch.state, 'read-only-discussion')
  const singleRendered = renderCoordinatePlan(singleReadOnly)
  assert.match(singleRendered, /新建工单回执不自动授权，勿重复只读规划/)
  const singleMatch = /请用户直接发送：([^\n]+)/.exec(singleRendered)
  assert.ok(singleMatch, 'single read-only plan provides one copyable command')
  assert.equal(singleMatch[1], `接管 ${COORD}#101 并开工`)
  const parsedTakeover = analyzeUserInstruction(singleMatch[1])
  assert.equal(parsedTakeover.kind, 'takeover')
  assert.equal(parsedTakeover.startRequested, true)
  assert.deepEqual(parsedTakeover.references.map(ref => ref.key), [KEY(COORD + '#101')])
  assert.equal((singleRendered.match(/请用户直接发送：/g) ?? []).length, 1)

  // Multi-issue read-only plan with business change: single batch command carries exact bc ID.
  const bcId = changeIdOf(COORD + '#101', { labels: ['business-change'] })
  const batchReadOnly = planOf([
    entry(COORD + '#101', { labels: ['business-change'] }),
    entry(SERVICE + '#201'),
  ], { userReferenceKeys: [], startRequested: true })
  const batchRendered = renderCoordinatePlan(batchReadOnly)
  const batchMatch = /请用户直接发送：([^\n]+)/.exec(batchRendered)
  assert.ok(batchMatch)
  const parsedBatch = analyzePlanInstruction(batchMatch[1])
  assert.deepEqual(parsedBatch.references.map(ref => ref.key).sort(), [KEY(COORD + '#101'), KEY(SERVICE + '#201')].sort())
  assert.deepEqual(parsedBatch.confirmedBusinessChangeIds, [bcId])
  assert.equal(parsedBatch.startRequested, true)
  assert.equal(parsedBatch.handoffRequested, true)

  // Waiting for start: one exact start+handoff command.
  const waiting = planOf([entry(COORD + '#101'), entry(SERVICE + '#201')], { startRequested: false })
  assert.equal(waiting.dispatch.state, 'waiting-for-start')
  const waitingMatch = /请用户直接发送：([^\n]+)/.exec(renderCoordinatePlan(waiting))
  assert.ok(waitingMatch)
  const parsedWaiting = analyzePlanInstruction(waitingMatch[1])
  assert.equal(parsedWaiting.startRequested, true)
  assert.equal(parsedWaiting.handoffRequested, true)

  // Dependency cycle: no invalid auto-start command emitted.
  const cyclic = planOf([
    entry(COORD + '#101', { blockedBy: [dep(COORD + '#102')] }),
    entry(COORD + '#102', { blockedBy: [dep(COORD + '#101')] }),
  ])
  const cyclicRendered = renderCoordinatePlan(cyclic)
  assert.match(cyclicRendered, /存在依赖环/)
  assert.equal(/请用户直接发送：/.test(cyclicRendered), false)

  // Ready-for-dispatch: handoff prompt only before delivery.
  const ready = planOf([entry(COORD + '#101')], { startRequested: true })
  assert.equal(ready.dispatch.state, 'ready-for-dispatch')
  const readyMatch = /请用户直接发送：([^\n]+)/.exec(renderCoordinatePlan(ready))
  assert.ok(readyMatch)
  assert.equal(analyzePlanInstruction(readyMatch[1]).handoffRequested, true)
  ready.handoff.deliveries = [{ repoKey: 'github.com/' + COORD, delivered: true }]
  assert.equal(/请用户直接发送：/.test(renderCoordinatePlan(ready)), false)

  // Unbound sibling repo gap directs to hive_bind_workspace rather than Home Repo tools.
  const unboundPlan = planOf([entry('other-org/sibling#301')])
  const gapText = unboundPlan.items.find(item => item.key === 'github.com/other-org/sibling#301')?.missing[0] ?? ''
  assert.match(gapText, /hive_bind_workspace/)
  assert.match(gapText, /work_issue/)
})
