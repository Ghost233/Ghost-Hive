import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openReviewStore, REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { executeTakeover } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { createConsultService } from '../../plugin/dsh-ghost-hive/lib/consult.js'
import {
  classifyStandaloneTakeover, standaloneReviewSnapshot, resolveStandaloneActor, assertStandaloneOwner,
  assertStandaloneReviewCaller, resolveStandaloneResultRecipients, buildStandaloneOwnerHandoffInstruction,
  buildStandaloneResultInstruction, routeStandaloneReviewResult,
} from '../../plugin/dsh-ghost-hive/lib/standalone/index.js'

const CANDIDATE = '1'.repeat(40)
const BASE = '0'.repeat(40)
function nativeTest(f) { return [{ command: 'node --test', exitCode: 0, native: { sessionId: 'session-executor', seq: 7, head: CANDIDATE, cwd: f.bizDir } }] }
const ISSUE_NUMBER = 42
const BIZ_KEY = 'github.com/acme-org/business'

function facts(dir, name) {
  return {
    gitRoot: dir, repoName: name,
    remote: { name: 'origin', url: `https://github.com/acme-org/${name}.git`, host: 'github.com', owner: 'acme-org', repo: name },
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
  }
}

function fixture(t, { ownerSession = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-standalone-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const coordDir = path.join(root, 'coord')
  const bizDir = path.join(root, 'business')
  fs.mkdirSync(coordDir); fs.mkdirSync(bizDir)
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const created = store.createSpace({ name: 'Multi', multiRepoMode: true })
  store.enableMultiRepo({ spaceId: created.id, workspace: { id: 'ws-coord', title: 'coord', path: coordDir }, repoFacts: facts(coordDir, 'coord') })
  store.bindWorkspace({ spaceId: created.id, workspace: { id: 'ws-biz', title: 'business', path: bizDir }, repoFacts: facts(bizDir, 'business') })
  if (ownerSession) store.setOwnerSession({ spaceId: created.id, workspaceId: 'ws-biz', sessionId: 'session-owner' })
  const space = store.getSpace(created.id)
  const registry = {
    get(id) { return registry.rows.get(id) },
    list() { return [...registry.rows.values()] },
    rows: new Map([
      ['ws-coord', { id: 'ws-coord', title: 'coord', path: coordDir, sessionIds: ['session-coordinator'] }],
      ['ws-biz', { id: 'ws-biz', title: 'business', path: bizDir, sessionIds: ['session-owner', 'session-origin', 'session-executor', 'session-reviewer', 'session-outsider'] }],
    ]),
  }
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const reviewStore = openReviewStore(path.join(root, 'reviews.json'))
  return { root, coordDir, bizDir, store, space, registry, intakeStore, reviewStore, listSpaces: () => store.listSpaces(), workspaceRegistry: registry }
}
function agent({ id, cwd, text = '接管 acme-org/business#42', parentSession, origin } = {}) {
  return {
    session: {
      id, header: { id, cwd, ...(parentSession ? { parentSession } : {}), ...(origin ? { origin } : {}) },
      readEvents: async () => [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
        { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
      ],
    },
    model: { current: () => ({ provider: 'mock', model: 'mock-echo' }) },
  }
}

async function takeover(f, agentValue, reference = 'acme-org/business#42') {
  return executeTakeover({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agentValue, reference,
    async readIssue({ ref }) {
      return { number: ref.number, title: ref.repo === 'coord' ? '协调主单' : '业务仓独立单', bodyExcerpt: '实现并独立审查。', bodyTruncated: false, state: 'OPEN', labels: [], url: `https://github.com/${ref.owner}/${ref.repo}/issues/${ref.number}`, author: 'ghost233', updatedAt: '2026-12-25T10:00:00Z' }
    },
  })
}

function axes() { return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: `${key} 已核对。` }])) }

function startReview(f, intake, { executor = 'session-executor', reviewer = 'session-reviewer', id = 'exec-1' } = {}) {
  return f.reviewStore.start({
    space: f.space, intake, executionId: id, executorSessionId: executor, worktreePath: f.bizDir, branch: 'issue/42', baseCommit: BASE,
    requirements: { source: 'https://github.com/acme-org/business/issues/42', title: intake.title, body: '实现业务仓独立单并完成独立审查。' },
    reviewer: { sessionId: reviewer }, candidateCommit: CANDIDATE, standalone: standaloneReviewSnapshot(intake),
  })
}

test('classification is limited to multi-repo business repos and preserves both initiators', () => {
  const f = fixture({ after() {} })
  try {
    const biz = f.space.businessRepos[0]
    const ownerView = classifyStandaloneTakeover({ space: f.space, repo: biz, sessionId: 'session-owner', hasPlan: false })
    assert.equal(ownerView.kind, 'business-repo-standalone')
    assert.equal(ownerView.managerRole, 'repo-owner')
    assert.equal(ownerView.initiatedBy.kind, 'repo-owner')
    assert.equal(ownerView.initiatedBy.ownerId, biz.owner.id)
    assert.equal(ownerView.ownerSessionId, 'session-owner')
    const ordinaryView = classifyStandaloneTakeover({ space: f.space, repo: biz, sessionId: 'session-origin', hasPlan: false })
    assert.equal(ordinaryView.initiatedBy.kind, 'ordinary-main')
    assert.equal(ordinaryView.initiatedBy.ownerId, undefined)
    assert.equal(classifyStandaloneTakeover({ space: f.space, repo: f.space.coordinationRepo, sessionId: 'session-coordinator', hasPlan: false }), null)
    assert.equal(classifyStandaloneTakeover({ space: f.space, repo: biz, sessionId: 'session-owner', hasPlan: true }), null)
    assert.equal(classifyStandaloneTakeover({ space: f.space, repo: biz, sessionId: 'session-origin', hasParent: true }), null)
    assert.equal(classifyStandaloneTakeover({ space: f.space, repo: biz, sessionId: 'session-origin', existing: { parentKey: 'github.com/acme-org/coord#1' } }), null)
    assert.equal(classifyStandaloneTakeover({ space: { multiRepoMode: false, repo: biz }, repo: biz, sessionId: 'session-owner' }), null)
  } finally { fs.rmSync(f.root, { recursive: true, force: true }) }
})

test('business owner or ordinary main can take over standalone without claiming the coordination main session', async t => {
  const f = fixture(t)
  const ordinary = await takeover(f, agent({ id: 'session-origin', cwd: f.bizDir }))
  assert.equal(ordinary.created, true)
  assert.equal(ordinary.record.standalone.initiatedBy.kind, 'ordinary-main')
  assert.equal(ordinary.record.standalone.managerRole, 'repo-owner')
  assert.equal(ordinary.record.standalone.ownerId, f.space.businessRepos[0].owner.id)
  assert.equal(ordinary.record.mainSessionId, null)
  assert.equal(ordinary.record.plan, undefined)
  const ownerTakeover = await takeover(f, agent({ id: 'session-owner', cwd: f.bizDir }))
  assert.equal(ownerTakeover.created, false)
  assert.equal(ownerTakeover.record.standalone.initiatedBy.kind, 'ordinary-main', 'repeated designation preserves the original initiator')
  const coord = await takeover(f, agent({ id: 'session-coordinator', cwd: f.coordDir, text: '接管 acme-org/coord#42' }), 'acme-org/coord#42')
  assert.equal(coord.record.standalone ?? null, null, 'coordination repo keeps the existing non-standalone path')
})

test('owner binding is persistent and owner-only management excludes coordinator and ordinary initiator', async t => {
  const f = fixture(t, { ownerSession: false })
  const taken = await takeover(f, agent({ id: 'session-origin', cwd: f.bizDir }))
  const ref = taken.ref
  const bound = f.intakeStore.bindStandaloneOwner({ ref, ownerId: taken.standalone.ownerId, ownerSessionId: 'session-owner' })
  assert.equal(bound.changed, true)
  assert.equal(bound.record.standalone.ownerSessionId, 'session-owner')
  f.store.setOwnerSession({ spaceId: f.space.id, workspaceId: 'ws-biz', sessionId: 'session-owner' })
  assert.equal(f.intakeStore.bindStandaloneOwner({ ref, ownerId: taken.standalone.ownerId, ownerSessionId: 'session-owner' }).changed, false)
  assert.throws(() => f.intakeStore.bindStandaloneOwner({ ref, ownerId: 'other-owner', ownerSessionId: 'session-owner' }), { code: 'OWNER_IDENTITY_CHANGED' })
  const existing = openIntakeStore(path.join(f.root, 'intakes.json')).getTakeover(ref)
  assert.equal(existing.standalone.ownerSessionId, 'session-owner')
  const args = { listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, existing }
  assert.equal(resolveStandaloneActor({ ...args, agent: agent({ id: 'session-owner', cwd: f.bizDir }) }).role, 'repo-owner')
  assert.equal(assertStandaloneOwner({ ...args, agent: agent({ id: 'session-owner', cwd: f.bizDir }) }).role, 'repo-owner')
  assert.equal(assertStandaloneReviewCaller({ ...args, agent: agent({ id: 'session-origin', cwd: f.bizDir }) }).role, 'origin-initiator')
  assert.throws(() => assertStandaloneOwner({ ...args, agent: agent({ id: 'session-origin', cwd: f.bizDir }) }), { code: 'OWNER_AUTHORITY_REQUIRED' })
  assert.throws(() => assertStandaloneReviewCaller({ ...args, agent: agent({ id: 'session-coordinator', cwd: f.coordDir }) }), { code: 'REPO_ACCESS_DENIED' })
  assert.throws(() => assertStandaloneReviewCaller({ ...args, agent: agent({ id: 'session-owner', cwd: f.coordDir }) }), { code: 'REPO_ACCESS_DENIED' })
  assert.throws(() => assertStandaloneReviewCaller({ ...args, agent: agent({ id: 'session-owner', cwd: f.bizDir, parentSession: 'session-parent' }) }), { code: 'MAIN_SESSION_REQUIRED' })
  const moved = { ...existing, standalone: { ...existing.standalone, ownerId: 'different-owner' } }
  assert.throws(() => assertStandaloneReviewCaller({ ...args, existing: moved, agent: agent({ id: 'session-owner', cwd: f.bizDir }) }), { code: 'OWNER_IDENTITY_CHANGED' })
  const review = startReview(f, bound.record)
  assert.notEqual(review.reviewer.sessionId, review.executorSessionId)
  assert.equal(review.standalone.initiatedBy.sessionId, 'session-origin')
  assert.throws(() => f.reviewStore.start({ space: f.space, intake: bound.record, executionId: 'bad', executorSessionId: 'same', worktreePath: f.bizDir, branch: 'issue/42', baseCommit: BASE, requirements: { source: 'x', title: 't', body: 'b' }, reviewer: { sessionId: 'same' }, candidateCommit: CANDIDATE, standalone: standaloneReviewSnapshot(bound.record) }), { code: 'REVIEWER_NOT_INDEPENDENT' })
})

test('provisioning uses the permanent read-only business owner session and has no coordination manager', async t => {
  const f = fixture(t, { ownerSession: false })
  // The default owner has no session yet. A create call assigns it and adds the live member.
  assert.equal(f.store.getSpace(f.space.id).businessRepos[0].owner.sessionId, null)
  const calls = []
  const sessions = new Map()
  const ctx = {
    logger: { info() {}, warn() {} }, on() {},
    workspaceRegistry: f.workspaceRegistry,
    sessionController: {
      async create({ workspaceId }) {
        const sessionId = 'session-owner-created'
        calls.push({ type: 'create', workspaceId, sessionId })
        f.registry.rows.get(workspaceId).sessionIds.push(sessionId)
        sessions.set(sessionId, { id: sessionId, events: [], append() {}, snapshotEvents() { return [] } })
        return { sessionId }
      },
      async rename(raw) { calls.push({ type: 'rename', raw }); return {} },
      async resolveAgent(id) { return { agent: { id, inject(message) { calls.push({ type: 'inject', sessionId: id, message }) } } } },
    },
    agents: { get() { return undefined } },
    sessions: { get(id) { return sessions.get(id) } },
    permissionPresets: { set(session, preset) { calls.push({ type: 'preset', sessionId: session.id, preset }) } },
  }
  const consult = createConsultService({ ctx, store: f.store, stateDir: path.join(f.root, 'state') })
  const ensured = await consult.ensureStandaloneOwnerSession({ spaceId: f.space.id, workspaceId: 'ws-biz' })
  assert.equal(ensured.accepted, true)
  assert.equal(ensured.createdSession, true)
  assert.equal(ensured.ownerSessionId, 'session-owner-created')
  assert.equal(ensured.formalSlotUsed, false)
  assert.equal(f.store.getSpace(f.space.id).businessRepos[0].owner.sessionId, 'session-owner-created')
  assert.equal(f.store.getSpace(f.space.id).coordinationRepo.owner.sessionId, null)
  assert.deepEqual(calls.filter(c => c.type === 'preset').map(c => c.preset), ['read-only'])
  const injected = calls.find(c => c.type === 'inject')?.message
  const charter = typeof injected === 'string' ? injected : (injected?.content ?? []).map(part => part?.text ?? '').join('')
  assert.match(charter, /本仓独立单可经用户明确指令交办/)
  const again = await consult.ensureStandaloneOwnerSession({ spaceId: f.space.id, workspaceId: 'ws-biz' })
  assert.equal(again.createdSession, false)
  assert.equal(again.ownerSessionId, 'session-owner-created')
  await assert.rejects(consult.ensureStandaloneOwnerSession({ spaceId: f.space.id, workspaceId: 'ws-coord' }), { code: 'NOT_BUSINESS_REPO' })
  await assert.rejects(consult.ensureStandaloneOwnerSession({ spaceId: 'missing', workspaceId: 'ws-biz' }), { code: 'SPACE_NOT_FOUND' })
})

test('handoff and result instructions bind ownership, audiences and no merge or cross-repo authority', async t => {
  const f = fixture(t)
  const taken = await takeover(f, agent({ id: 'session-origin', cwd: f.bizDir }))
  const bound = f.intakeStore.bindStandaloneOwner({ ref: taken.ref, ownerId: taken.standalone.ownerId, ownerSessionId: 'session-owner' }).record
  const handoff = buildStandaloneOwnerHandoffInstruction({ record: bound, ownerId: bound.standalone.ownerId, ownerSessionId: 'session-owner' })
  assert.match(handoff, /^\[HIVE-STANDALONE-OWNER-HANDOFF\] /)
  assert.match(handoff, /session-origin/)
  assert.match(handoff, /不接替空间主管/)
  assert.match(handoff, /不授予任何其他仓库的操作权/)
  const review = startReview(f, bound)
  const round = f.reviewStore.submitRound(review.id, { reviewerSessionId: 'session-reviewer', axes: axes(), findings: [], tests: nativeTest(f) })
  const ownerText = buildStandaloneResultInstruction({ record: round.record, round: round.round, audience: 'repo-owner', final: true, ownerId: bound.standalone.ownerId, ownerSessionId: 'session-owner' })
  assert.match(ownerText, /^\[HIVE-STANDALONE-RESULT\] /)
  assert.match(ownerText, /"mergeAuthorized":false/)
  assert.match(ownerText, /合入仍须仓库规则与用户针对该固定候选的明确批准/)
  const originText = buildStandaloneResultInstruction({ record: round.record, round: round.round, audience: 'origin-initiator', final: true, ownerId: bound.standalone.ownerId, ownerSessionId: 'session-owner' })
  assert.match(originText, /最终审查结果回传原发起人/)
  assert.match(originText, /始终由本仓负责人/)
})

function deliveriesFor(f, bound, { outcome = 'accepted' } = {}) {
  const calls = []
  const deliver = async input => { calls.push(input); return { sessionId: input.sessionId, outcome } }
  return { calls, deliver, bound }
}

test('owner-initiated final result returns only to this business owner and retries are idempotent', async t => {
  const f = fixture(t)
  f.store.setOwnerSession({ spaceId: f.space.id, workspaceId: 'ws-biz', sessionId: 'session-owner' })
  const taken = await takeover(f, agent({ id: 'session-owner', cwd: f.bizDir }))
  assert.equal(taken.standalone.initiatedBy.kind, 'repo-owner')
  const review = startReview(f, taken.record)
  const submitted = f.reviewStore.submitRound(review.id, { reviewerSessionId: 'session-reviewer', axes: axes(), findings: [], tests: nativeTest(f) })
  assert.equal(submitted.round.verdict, 'pass')
  const fake = deliveriesFor(f, taken.record)
  const routed = await routeStandaloneReviewResult({ reviewStore: f.reviewStore, listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, reviewId: review.id, deliver: fake.deliver })
  assert.equal(routed.standalone, true)
  assert.equal(routed.final, true)
  assert.equal(routed.ownerSessionId, 'session-owner')
  assert.equal(routed.deliveries.length, 1)
  assert.equal(routed.deliveries[0].audience, 'repo-owner')
  assert.equal(routed.deliveries[0].outcome, 'accepted')
  assert.equal(fake.calls.length, 1)
  assert.equal(fake.calls[0].sessionId, 'session-owner')
  assert.equal(fake.calls[0].deliveryId, `hive-standalone-${review.id}-round-1-owner`)
  const repeat = await routeStandaloneReviewResult({ reviewStore: f.reviewStore, listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, reviewId: review.id, deliver: fake.deliver })
  assert.equal(repeat.deliveries[0].outcome, 'accepted')
  assert.equal(fake.calls.length, 1, 'accepted result is not resent')
})

test('ordinary initiation: owner receives each round, only final outcomes reach origin initiator', async t => {
  const f = fixture(t)
  const taken = await takeover(f, agent({ id: 'session-origin', cwd: f.bizDir }))
  const bound = f.intakeStore.bindStandaloneOwner({ ref: taken.ref, ownerId: taken.standalone.ownerId, ownerSessionId: 'session-owner' }).record
  const failReview = startReview(f, bound, { id: 'exec-fail', reviewer: 'session-reviewer' })
  const failRound = f.reviewStore.submitRound(failReview.id, { reviewerSessionId: 'session-reviewer', axes: axes(), findings: [{ category: 'requirement-omission', summary: '未覆盖验收项', evidence: '缺少独立测试。' }], tests: nativeTest(f) })
  assert.equal(failRound.round.verdict, 'fail')
  const failCalls = []
  const failRoute = await routeStandaloneReviewResult({ reviewStore: f.reviewStore, listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, reviewId: failReview.id, deliver: async input => { failCalls.push(input); return { sessionId: input.sessionId, outcome: 'accepted' } } })
  assert.equal(failRoute.final, false)
  assert.deepEqual(failCalls.map(c => c.sessionId), ['session-owner'])
  assert.equal(failRoute.deliveries[0].final, false)
  assert.match(failRoute.deliveries[0].instruction, /未通过/)
  const passReview = startReview(f, { ...bound, number: 43 }, { id: 'exec-pass', reviewer: 'session-reviewer-2' })
  assert.equal(passReview.reviewer.sessionId, 'session-reviewer-2')
  const passRound = f.reviewStore.submitRound(passReview.id, { reviewerSessionId: 'session-reviewer-2', axes: axes(), findings: [], tests: nativeTest(f) })
  assert.equal(passRound.round.verdict, 'pass')
  const passCalls = []
  const passRoute = await routeStandaloneReviewResult({ reviewStore: f.reviewStore, listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, reviewId: passReview.id, deliver: async input => { passCalls.push(input); return { sessionId: input.sessionId, outcome: 'accepted' } } })
  assert.equal(passRoute.final, true)
  assert.deepEqual(passCalls.map(c => c.sessionId), ['session-owner', 'session-origin'])
  assert.deepEqual(passRoute.deliveries.map(d => d.audience), ['repo-owner', 'origin-initiator'])
  assert.equal(passCalls[0].deliveryId, `hive-standalone-${passReview.id}-round-1-owner`)
  assert.equal(passCalls[1].deliveryId, `hive-standalone-${passReview.id}-final-passed-origin`)
  assert.match(passCalls[1].instruction, /最终审查结果回传原发起人/)
})

test('stale or changed owner recipients are recorded honestly and cross-repo authority is denied', async t => {
  const f = fixture(t)
  const taken = await takeover(f, agent({ id: 'session-origin', cwd: f.bizDir }))
  const bound = f.intakeStore.bindStandaloneOwner({ ref: taken.ref, ownerId: taken.standalone.ownerId, ownerSessionId: 'session-owner' }).record
  const review = startReview(f, bound)
  f.reviewStore.submitRound(review.id, { reviewerSessionId: 'session-reviewer', axes: axes(), findings: [], tests: nativeTest(f) })
  f.registry.rows.get('ws-biz').sessionIds = f.registry.rows.get('ws-biz').sessionIds.filter(id => id !== 'session-owner')
  const calls = []
  const routed = await routeStandaloneReviewResult({ reviewStore: f.reviewStore, listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, reviewId: review.id, deliver: async input => { calls.push(input); return { sessionId: input.sessionId, outcome: 'accepted' } } })
  assert.equal(routed.deliveries[0].audience, 'repo-owner')
  assert.equal(routed.deliveries[0].outcome, 'unavailable')
  assert.equal(routed.deliveries[0].sessionId, 'session-owner')
  assert.deepEqual(calls.map(c => c.sessionId), ['session-origin'])
  assert.equal(routed.deliveries[1].audience, 'origin-initiator')
  const changed = { ...bound, standalone: { ...bound.standalone, ownerId: 'different-owner' } }
  const record = f.reviewStore.getById(review.id)
  assert.throws(() => resolveStandaloneResultRecipients({ listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, record: { ...record, standalone: { ...record.standalone, ownerId: changed.standalone.ownerId } } }), { code: 'OWNER_IDENTITY_CHANGED' })
})

test('delivery failures persist and retry under the same request key; non-standalone reviews are untouched', async t => {
  const f = fixture(t)
  const taken = await takeover(f, agent({ id: 'session-origin', cwd: f.bizDir }))
  const bound = f.intakeStore.bindStandaloneOwner({ ref: taken.ref, ownerId: taken.standalone.ownerId, ownerSessionId: 'session-owner' }).record
  const review = startReview(f, bound)
  f.reviewStore.submitRound(review.id, { reviewerSessionId: 'session-reviewer', axes: axes(), findings: [], tests: nativeTest(f) })
  const keys = []
  let attempt = 0
  const first = await routeStandaloneReviewResult({ reviewStore: f.reviewStore, listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, reviewId: review.id, deliver: async input => { keys.push(input.deliveryId); attempt += 1; if (attempt === 1) throw new Error('host unavailable'); if (input.audience === 'origin-initiator') return { sessionId: 'wrong-session', outcome: 'accepted' }; return { sessionId: input.sessionId, outcome: input.previousOutcome === 'error' ? 'accepted' : 'rejected' } } })
  assert.deepEqual(first.deliveries.map(d => d.outcome), ['error', 'rejected'])
  assert.equal(first.deliveries[0].deliveryId, `hive-standalone-${review.id}-round-1-owner`)
  assert.equal(first.deliveries[1].deliveryId, `hive-standalone-${review.id}-final-passed-origin`)
  const second = await routeStandaloneReviewResult({ reviewStore: f.reviewStore, listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, reviewId: review.id, deliver: async input => { keys.push(input.deliveryId); return { sessionId: input.sessionId, outcome: 'accepted' } } })
  assert.deepEqual(second.deliveries.map(d => d.outcome), ['accepted', 'accepted'])
  assert.equal(keys[0], `hive-standalone-${review.id}-round-1-owner`)
  assert.equal(keys[1], `hive-standalone-${review.id}-final-passed-origin`)
  assert.equal(keys[2], keys[0], 'failed owner delivery retries the same stable key')
  assert.equal(keys[3], keys[1], 'rejected origin delivery retries the same stable key')
  assert.equal(keys.length, 4)
  const single = f.reviewStore.start({ space: { id: 'single' }, intake: { repoKey: 'github.com/acme-org/plain', number: 9 }, executionId: 'exec-plain', executorSessionId: 'exec-1', worktreePath: f.bizDir, branch: 'dev', baseCommit: BASE, requirements: { source: 'u', title: 't', body: 'b' }, reviewer: { sessionId: 'reviewer-1' }, candidateCommit: CANDIDATE })
  assert.equal((await routeStandaloneReviewResult({ reviewStore: f.reviewStore, listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, reviewId: single.id, deliver: async () => { throw new Error('must not deliver') } })).standalone, false)
  assert.equal(f.reviewStore.getById(single.id).resultDeliveries, undefined)
})

test('existing non-standalone ownership keeps its relation and is never relabelled standalone', async t => {
  const f = fixture(t)
  const ref = { host: 'github.com', owner: 'acme-org', repo: 'business', number: 30, repoKey: 'github.com/acme-org/business', key: 'github.com/acme-org/business#30', url: 'https://github.com/acme-org/business/issues/30' }
  const issue = { number: 30, title: '既有归属业务单', bodyExcerpt: '保留原归属。', bodyTruncated: false, state: 'OPEN', labels: [], url: ref.url, author: 'ghost233', updatedAt: '2026-12-25T10:00:00Z', parent: { number: 2, key: 'github.com/acme-org/coord#2', url: 'https://github.com/acme-org/coord/issues/2' } }
  const seeded = f.intakeStore.takeOver({ space: f.space, ref, issue, sessionId: 'session-origin', claimMainSession: true })
  assert.equal(seeded.record.standalone, undefined)
  const result = await executeTakeover({
    listSpaces: f.listSpaces, workspaceRegistry: f.workspaceRegistry, intakeStore: f.intakeStore,
    agent: agent({ id: 'session-origin', cwd: f.bizDir, text: '接管 acme-org/business#30' }), reference: 'acme-org/business#30',
    async readIssue() { return issue },
  })
  assert.equal(result.created, false)
  assert.equal(result.record.standalone, undefined, 'a pre-existing non-standalone ownership must not be relabelled')
  assert.equal(result.standalone, null)
  assert.equal(result.record.mainSessionId, 'session-origin')
  assert.equal(openIntakeStore(path.join(f.root, 'intakes.json')).getTakeover(ref).standalone, undefined)
})

test('registered coordinator routes one explicit ticket to the business owner and rechecks identity', async t => {
  const f = fixture(t)
  const manager = agent({ id: 'session-coordinator', cwd: f.coordDir, text: '接管 acme-org/business#42 并开工' })
  await assert.rejects(takeover(f, manager), /主管|未绑定/)
  f.store.setManagerSession({ spaceId: f.space.id, sessionId: manager.session.id })
  const result = await takeover(f, manager)
  assert.equal(result.record.standalone.initiatedBy.kind, 'space-manager')
  assert.equal(result.record.standalone.initiatedBy.workspaceId, 'ws-coord')
  assert.equal(result.record.standalone.ownerSessionId, 'session-owner')
  assert.equal(result.record.startIntent.requested, true)
  assert.equal((await takeover(f, manager)).created, false)
  const reopened = openIntakeStore(path.join(f.root, 'intakes.json'))
  assert.equal(reopened.listTakeovers().length, 1)
  f.registry.rows.get('ws-coord').sessionIds.push('other')
  await assert.rejects(takeover(f, agent({ id: 'other', cwd: f.coordDir })), /主管|未绑定/)
  await assert.rejects(executeTakeover({ ...f, agent: manager, reference: 'acme-org/business#42', readIssue: async () => {
    f.registry.rows.get('ws-coord').sessionIds = []
    return { state: 'OPEN', labels: [], bodyExcerpt: '' }
  } }), /绑定|工作区/)
})
