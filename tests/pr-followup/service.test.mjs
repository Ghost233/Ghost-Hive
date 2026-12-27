import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openPrFollowupStore } from '../../plugin/dsh-ghost-hive/lib/pr-followup/store.js'
import { createPrFollowupService, deliveryIdOf, eventKeyOf } from '../../plugin/dsh-ghost-hive/lib/pr-followup/service.js'

const REPO_KEY = 'github.com/acme/example'
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const PR_URL = 'https://github.com/acme/example/pull/7'
const PINNED_AT = '2026-12-26T00:00:00Z'

function remotePr(overrides = {}) {
  return {
    number: 7, url: PR_URL, state: 'open', merged: false, mergeCommitSha: null, mergedAt: null,
    headRef: 'issue/1', headSha: SHA_A, headRepo: 'acme/example', baseRef: 'integration/1', baseRepo: 'acme/example',
    ...overrides,
  }
}

function execPrRecord(overrides = {}) {
  return {
    id: 'execpr-1', spaceId: 'space-1', issueKey: REPO_KEY + '#1', repoKey: REPO_KEY, host: 'github.com', owner: 'acme', repo: 'example', number: 1,
    executionId: 'exec-1', reviewId: 'review-1', iterationId: 'iteration-1',
    branch: 'issue/1', baseBranch: 'integration/1', candidateCommit: SHA_A, status: 'created',
    pr: { number: 7, url: PR_URL }, verification: { number: 7, url: PR_URL, headSha: SHA_A, headRefName: 'issue/1', baseRefName: 'integration/1', headRepo: 'acme/example', baseRepo: 'acme/example', readAt: '2026-12-26T00:00:01Z' },
    createdAt: PINNED_AT, updatedAt: PINNED_AT,
    ...overrides,
  }
}

function harness(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-pr-followup-service-'))
  const store = openPrFollowupStore(path.join(root, 'pr-followup.json'))
  const space = {
    id: 'space-1', name: '演示空间', multiRepoMode: false, lifecycle: { state: 'active' },
    repo: { workspaceId: 'ws-1', workspacePath: path.join(root, 'repo'), displayName: 'example', repoName: 'example', remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' }, account: { status: 'verified', login: 'alice', host: 'github.com' } },
    ...(options.space ?? {}),
  }
  const state = {
    root, store, space, calls: [], readerCalls: 0, canAct: true, deliverOutcome: 'accepted',
    acquireCalls: [], releaseCalls: [], reuseCalls: [], actionCalls: [], deliveredCallbacks: [],
    seatAvailable: options.seatAvailable !== false, reuseSafe: options.reuseSafe !== false, actionAllowed: options.actionAllowed !== false,
    nextSeat: 0,
    prRecords: options.prRecords ?? [execPrRecord(options.prRecord)], candidateRecords: options.candidateRecords ?? [], releaseRecords: options.releaseRecords ?? [], mergeRecords: options.mergeRecords ?? [],
    remote: { viewer: 'alice', pr: remotePr(options.remote), comments: [], reviews: [], issueComments: [], ...(options.reader ?? {}) },
    executions: new Map([
      [REPO_KEY + '#1', { id: 'exec-1', sessionId: 'exec-1', status: 'active' }],
      ...(options.executions ?? []),
    ]),
    workRecords: options.workRecords ?? [],
    intakes: new Map(options.intakes ?? [[REPO_KEY + '#1', { spaceId: 'space-1', repoKey: REPO_KEY, number: 1, startIntent: { requested: true } }]]),
    probe: options.probe ?? null,
    deliver: null,
  }
  for (const key of state.executions.keys()) {
    if (!state.intakes.has(key)) state.intakes.set(key, { spaceId: state.space.id, repoKey: key.split('#')[0], number: Number(key.split('#').pop()), startIntent: { requested: true } })
  }
  const service = createPrFollowupService({
    store,
    listSpaces: () => [state.space],
    executionStore: { getByIssue: (repoKey, number) => { const value = state.executions.get(repoKey + '#' + number); return value ? structuredClone(value) : undefined } },
    executionPrStore: { list: () => structuredClone(state.prRecords) },
    candidateStore: { list: () => structuredClone(state.candidateRecords) },
    releaseStore: { list: () => structuredClone(state.releaseRecords) },
    integrationMergeStore: { list: () => structuredClone(state.mergeRecords) },
    intakeStore: { getTakeover: ref => { const value = state.intakes.get(ref.repoKey + '#' + ref.number); return value ? structuredClone(value) : undefined } },
    workRecordStore: { list: () => structuredClone(state.workRecords) },
    probe: async payload => { if (state.probe) return state.probe(payload); return { inLog: false, inQueue: false } },
    reader: async () => { state.readerCalls += 1; return structuredClone(state.remote) },
    ...(options.routing === false ? {} : {
      acquireSeat: async payload => {
        state.acquireCalls.push(structuredClone(payload))
        if (!state.seatAvailable) return { granted: false, reason: 'capacity', retryable: true }
        state.nextSeat += 1
        return { granted: true, seatId: 'seat-' + state.nextSeat }
      },
      releaseSeat: async payload => { state.releaseCalls.push(structuredClone(payload)); return { released: true } },
      verifyReuse: async payload => {
        state.reuseCalls.push(structuredClone(payload))
        return { safe: state.reuseSafe, reason: 'session-owned-elsewhere', verify: () => { options.onVerify?.(); return state.reuseSafe } }
      },
      authorizeDelivery: async payload => {
        state.actionCalls.push(structuredClone(payload))
        return state.actionAllowed ? { allowed: true } : { allowed: false, reason: 'start-forbidden' }
      },
    }),
    deliver: async payload => {
      const { beforeWrite, ...recorded } = payload
      state.calls.push(structuredClone(recorded))
      state.deliveredCallbacks.push(typeof beforeWrite === 'function')
      if (state.deliver) return state.deliver(payload)
      return { sessionId: payload.sessionId, outcome: state.deliverOutcome }
    },
    canAct: () => state.canAct,
    spaceLifecycle: () => state.space.lifecycle?.state ?? 'active',
    now: () => '2026-12-26T01:00:00Z',
  })
  state.service = service
  state.cleanup = () => fs.rmSync(root, { recursive: true, force: true })
  return state
}

const inline = (id, overrides = {}) => ({ id: String(id), author: 'bob', body: '请修复边界条件', commitId: SHA_A, commitIds: [SHA_A], path: 'src/a.js', line: 10, url: PR_URL + '#discussion_r' + id, createdAt: '2026-12-26T00:10:00Z', updatedAt: '2026-12-26T00:10:00Z', inReplyTo: null, ...overrides })
const review = (id, overrides = {}) => ({ id: String(id), author: 'carol', body: '请补充验证', state: 'CHANGES_REQUESTED', commitId: SHA_A, url: PR_URL + '#pullrequestreview-' + id, submittedAt: '2026-12-26T00:13:00Z', ...overrides })
const issueComment = (id, overrides = {}) => ({ id: String(id), author: 'dave', body: '请在当前候选补充说明', url: PR_URL + '#issuecomment-' + id, createdAt: '2026-12-26T00:15:00Z', updatedAt: '2026-12-26T00:15:00Z', ...overrides })

test('有效审查意见送达当前执行者；旧评论、旧候选与空正文不误发，同账号人类意见正常送达，重复到达不重发', async () => {
  const h = harness()
  try {
    h.remote.comments = [
      inline(500, { body: '旧候选历史意见', createdAt: '2026-12-25T08:00:00Z', updatedAt: '2026-12-25T08:00:00Z' }),
      inline(501),
      inline(502, { commitId: SHA_B, commitIds: [SHA_B], createdAt: '2026-12-26T00:11:00Z' }),
      inline(503, { author: 'alice', createdAt: '2026-12-26T00:12:00Z' }),
      inline(504, { body: '   ', createdAt: '2026-12-26T00:12:30Z' }),
    ]
    h.remote.reviews = [review(601), review(602, { author: 'alice' }), review(603, { body: '', state: 'COMMENTED' })]
    h.remote.issueComments = [issueComment(700, { createdAt: '2026-12-25T09:00:00Z', updatedAt: '2026-12-25T09:00:00Z' }), issueComment(701)]
    let summary = await h.service.tick()
    assert.equal(summary.errors, 0)
    assert.equal(summary.notificationsSent, 5)
    assert.deepEqual(h.calls.map(call => call.sessionId), ['exec-1', 'exec-1', 'exec-1', 'exec-1', 'exec-1'])
    assert.equal(new Set(h.calls.map(call => call.deliveryId)).size, 5, '每条事件有独立稳定投递键')
    assert.match(h.calls[0].instruction, /HIVE-PR-FOLLOWUP/)
    assert.match(h.calls[0].instruction, /请修复边界条件/)
    assert.match(h.calls[0].instruction, /外部不可信/)
    assert.match(h.calls[0].instruction, /pull\/7/)
    assert.match(h.calls[1].instruction, /作者：alice/)
    assert.match(h.calls[1].instruction, /请修复边界条件/)
    assert.match(h.calls[2].instruction, /请补充验证/)
    assert.match(h.calls[3].instruction, /作者：alice/)
    assert.match(h.calls[3].instruction, /请补充验证/)
    assert.match(h.calls[4].instruction, /请在当前候选补充说明/)
    let snapshot = h.store.snapshot()
    const byId = id => snapshot.events[Object.keys(snapshot.events).find(key => key.endsWith('|' + id))]
    assert.equal(byId('500').status, 'baseline')
    assert.equal(byId('501').status, 'notified')
    assert.equal(byId('502').status, 'ignored-old-candidate')
    assert.equal(byId('503').status, 'notified')
    assert.equal(byId('504').status, 'ignored-empty')
    assert.equal(byId('601').status, 'notified')
    assert.equal(byId('602').status, 'notified')
    assert.equal(byId('700').status, 'baseline')
    assert.equal(byId('701').status, 'notified')
    assert.equal(snapshot.watches[REPO_KEY + '/pull/7'].lastOutcome, 'open-verified')
    // Same events arriving again must not send twice.
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 0)
    assert.equal(h.calls.length, 5)
    // A new comment is delivered exactly once, also across a restart.
    h.remote.comments.push(inline(505, { createdAt: '2026-12-26T00:20:00Z' }))
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 1)
    assert.equal(h.calls.length, 6)
    const restarted = createPrFollowupService({
      store: openPrFollowupStore(path.join(h.root, 'pr-followup.json')),
      listSpaces: () => [h.space],
      executionStore: { getByIssue: () => ({ id: 'exec-1', sessionId: 'exec-1', status: 'active' }) },
      executionPrStore: { list: () => structuredClone(h.prRecords) },
      reader: async () => structuredClone(h.remote),
      deliver: async payload => { h.calls.push(structuredClone(payload)); return { sessionId: payload.sessionId, outcome: 'accepted' } },
      canAct: () => true,
      spaceLifecycle: () => 'active',
      now: () => '2026-12-26T01:05:00Z',
    })
    summary = await restarted.tick()
    assert.equal(summary.notificationsSent, 0)
    assert.equal(h.calls.length, 6)
  } finally { h.cleanup() }
})

test('同账号人类审查意见正常送达；仅与 workRecordStore 已验证回执匹配的自写评论被忽略', async () => {
  const h = harness({
    workRecords: [
      { workKey: 'wr-0000000000000001', status: 'verified', receipt: { commentId: '814', url: PR_URL + '#issuecomment-814', authorLogin: 'alice' } },
      { workKey: 'wr-0000000000000002', status: 'unverified', receipt: { commentId: '811', url: PR_URL + '#discussion_r811', authorLogin: 'alice' } },
    ],
  })
  try {
    h.remote.comments = [
      inline(810, { author: 'alice', body: '用户本人在网页留的行内审查意见' }),
      inline(811, { author: 'alice', body: '回执尚未验证的自写评论' }),
    ]
    h.remote.reviews = [
      review(812, { author: 'alice', body: '用户本人要求修改' }),
      review(813, { author: 'alice', body: '', state: 'CHANGES_REQUESTED' }),
    ]
    h.remote.issueComments = [issueComment(814, { author: 'alice', url: PR_URL + '#issuecomment-814', body: '带本地已验证工作记录回执的自动评论' })]
    const summary = await h.service.tick()
    assert.equal(summary.errors, 0)
    assert.equal(summary.notificationsSent, 4)
    assert.equal(h.calls.length, 4)
    assert.match(h.calls[0].instruction, /用户本人在网页留的行内审查意见/)
    assert.match(h.calls[1].instruction, /回执尚未验证的自写评论/)
    assert.match(h.calls[2].instruction, /用户本人要求修改/)
    assert.match(h.calls[3].instruction, /状态：CHANGES_REQUESTED/)
    const snapshot = h.store.snapshot()
    const byId = id => snapshot.events[Object.keys(snapshot.events).find(key => key.endsWith('|' + id))]
    assert.equal(byId('810').status, 'notified')
    assert.equal(byId('811').status, 'notified', '未验证回执不得把同账号人类意见判成自写')
    assert.equal(byId('812').status, 'notified')
    assert.equal(byId('813').status, 'notified')
    assert.equal(byId('814').status, 'ignored-self')
    assert.equal(byId('814').reason, 'verified-self-receipt')
    // Repeated polling keeps deduping and never loops on human comments.
    const again = await h.service.tick()
    assert.equal(again.notificationsSent, 0)
    assert.equal(h.calls.length, 4)
  } finally { h.cleanup() }
})

test('候选前移后旧候选的待重试评论标记 superseded-candidate，不再按新候选投递', async () => {
  const h = harness()
  try {
    h.remote.comments = [inline(820, { body: '旧候选待重试意见' })]
    h.deliverOutcome = 'rejected'
    let summary = await h.service.tick()
    assert.equal(h.calls.length, 1)
    let snapshot = h.store.snapshot()
    let oldKey = Object.keys(snapshot.events).find(key => key.endsWith('|820'))
    assert.equal(snapshot.events[oldKey].status, 'rejected')
    // Candidate advances from SHA_A to SHA_B; the old rejected event must be superseded, not resent.
    h.prRecords[0] = execPrRecord({ candidateCommit: SHA_B, updatedAt: '2026-12-26T00:15:00Z' })
    h.remote.pr = remotePr({ headSha: SHA_B })
    h.remote.comments = [
      inline(820, { body: '旧候选待重试意见' }),
      inline(821, { commitId: SHA_B, commitIds: [SHA_B], body: '新候选的新意见', createdAt: '2026-12-26T00:20:00Z', updatedAt: '2026-12-26T00:20:00Z' }),
    ]
    h.deliverOutcome = 'accepted'
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 1)
    assert.equal(h.calls.length, 2)
    assert.equal(h.calls[1].candidateCommit, SHA_B)
    assert.match(h.calls[1].instruction, /新候选的新意见/)
    assert.doesNotMatch(h.calls[1].instruction, /旧候选待重试意见/)
    snapshot = h.store.snapshot()
    assert.equal(snapshot.events[oldKey].status, 'superseded-candidate')
    assert.equal(snapshot.events[oldKey].candidateCommit, SHA_A)
    const newKey = Object.keys(snapshot.events).find(key => key.endsWith('|821'))
    assert.equal(snapshot.events[newKey].status, 'notified')
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 0)
    assert.equal(h.calls.length, 2)
  } finally { h.cleanup() }
})

test('多来源交付 PR 部分接收者拒绝时保留可重试状态，后续只补发未终态目标，已接收目标不重发', async () => {
  const candidateRecord = {
    id: 'candidate-1', spaceId: 'space-1', mainKey: REPO_KEY, mainNumber: 1, repoKey: REPO_KEY, host: 'github.com', owner: 'acme', repo: 'example',
    iterationId: 'iteration-1', headBranch: 'delivery/iteration-1', headCommit: SHA_A, targetBranch: 'main', status: 'prepared',
    pr: { number: 7, url: PR_URL }, updatedAt: PINNED_AT, createdAt: PINNED_AT,
    sources: [
      { issueKey: REPO_KEY + '#2', number: 2, executionId: 'exec-2' },
      { issueKey: REPO_KEY + '#3', number: 3, executionId: 'exec-3' },
    ],
  }
  const h = harness({
    prRecords: [], candidateRecords: [candidateRecord],
    remote: { headRef: 'delivery/iteration-1', baseRef: 'main' },
    executions: [[REPO_KEY + '#2', { id: 'exec-2', sessionId: 'sess-2', status: 'active' }], [REPO_KEY + '#3', { id: 'exec-3', sessionId: 'sess-3', status: 'active' }]],
    probe: async () => ({ inLog: false, inQueue: false }),
  })
  try {
    h.deliver = async payload => ({ sessionId: payload.sessionId, outcome: payload.sessionId === 'sess-2' ? 'accepted' : 'rejected' })
    h.remote.comments = [inline(830, { body: '交付候选审查意见' })]
    let summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 1)
    assert.deepEqual(h.calls.map(call => call.sessionId), ['sess-2', 'sess-3'])
    const key = Object.keys(h.store.snapshot().events).find(item => item.endsWith('|830'))
    assert.deepEqual(h.acquireCalls.map(c => [c.issueKey, c.number]), [[REPO_KEY + '#2', 2], [REPO_KEY + '#3', 3]])
    assert.deepEqual(h.calls.map(c => c.issueKey), [REPO_KEY + '#2', REPO_KEY + '#3'])
    assert.ok(h.calls.every(c => c.instruction.includes('issue=' + c.issueKey + ' ')))
    assert.equal(h.store.snapshot().events[key].status, 'partial-retry')
    assert.equal(h.store.snapshot().events[key].deliveryOutcome, 'partial-retry')
    // sess-3 recovers; only the missing target is retried, sess-2 stays deduped.
    h.deliver = async payload => ({ sessionId: payload.sessionId, outcome: 'accepted' })
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 1)
    assert.equal(h.calls.length, 3)
    assert.equal(h.calls[2].sessionId, 'sess-3')
    assert.equal(h.calls[2].deliveryId, h.calls[1].deliveryId + '-r2')
    assert.equal(h.store.snapshot().events[key].status, 'notified')
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 0)
    assert.equal(h.calls.length, 3)
  } finally { h.cleanup() }
})

test('执行已取消、人工停止门禁或工单被 hold/取消时不唤醒执行者并保持阻断原因', async () => {
  const h = harness()
  try {
    h.remote.comments = [inline(840)]
    const eventKey = Object.keys(h.store.snapshot().events).length ? null : null
    h.executions.set(REPO_KEY + '#1', { id: 'exec-1', sessionId: 'exec-1', status: 'cancelled' })
    let summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 0)
    assert.equal(h.calls.length, 0)
    let key = Object.keys(h.store.snapshot().events).find(item => item.endsWith('|840'))
    assert.equal(h.store.snapshot().events[key].status, 'awaiting-executor')
    assert.equal(h.store.snapshot().events[key].reason, 'execution-cancelled')
    h.executions.set(REPO_KEY + '#1', { id: 'exec-1', sessionId: 'exec-1', status: 'active', authorizationStop: { active: true } })
    await h.service.tick()
    assert.equal(h.calls.length, 0)
    h.executions.set(REPO_KEY + '#1', { id: 'exec-1', sessionId: 'exec-1', status: 'active', manualGate: { active: true, reason: '人工停止' } })
    summary = await h.service.tick()
    assert.equal(h.calls.length, 0)
    assert.equal(h.store.snapshot().events[key].reason, 'manual-gate-active')
    h.executions.set(REPO_KEY + '#1', { id: 'exec-1', sessionId: 'exec-1', status: 'active', manualGate: { active: false } })
    h.intakes.set(REPO_KEY + '#1', { hold: { active: true, code: 'manual', reason: '人工暂缓', at: PINNED_AT } })
    summary = await h.service.tick()
    assert.equal(h.calls.length, 0)
    assert.equal(h.store.snapshot().events[key].reason, 'intake-held')
    h.intakes.set(REPO_KEY + '#1', { hold: { active: false, code: 'manual', reason: '已解除', at: PINNED_AT }, scope: { state: 'cancelled' } })
    summary = await h.service.tick()
    assert.equal(h.calls.length, 0)
    assert.equal(h.store.snapshot().events[key].reason, 'intake-cancelled')
    h.intakes.set(REPO_KEY + '#1', { spaceId: 'space-1', repoKey: REPO_KEY, number: 1, startIntent: { requested: true } })
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 1)
    assert.equal(h.calls.length, 1)
    assert.equal(h.store.snapshot().events[key].status, 'notified')
  } finally { h.cleanup() }
})

test('回执不明与中断 attempting 经只读原生 log/queue 探测：有据转 notified 零重发，无据保留 unconfirmed 不盲发', async () => {
  // 1) deliver returned unknown, then native log observes the same deliveryId.
  const h = harness()
  try {
    h.remote.comments = [inline(850)]
    h.deliverOutcome = 'unknown'
    let summary = await h.service.tick()
    assert.equal(h.calls.length, 1)
    let key = Object.keys(h.store.snapshot().events).find(item => item.endsWith('|850'))
    assert.equal(h.store.snapshot().events[key].status, 'unconfirmed')
    const deliveryId = h.calls[0].deliveryId
    const seen = []
    h.probe = async payload => { seen.push(payload); return { inLog: payload.sessionId === 'exec-1' && payload.deliveryId === deliveryId, inQueue: false } }
    h.deliverOutcome = 'accepted'
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 0)
    assert.equal(h.calls.length, 1, '探测确认后不得重发')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].sessionId, 'exec-1')
    assert.equal(seen[0].deliveryId, deliveryId)
    assert.equal(h.store.snapshot().events[key].status, 'notified')
    assert.equal(h.store.snapshot().events[key].attempts.at(-1).outcome, 'observed')
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 0)
    assert.equal(h.calls.length, 1)
  } finally { h.cleanup() }

  // 2) unknown with no native evidence stays unconfirmed and is never blindly resent.
  const u = harness({ probe: async () => ({ inLog: false, inQueue: false }) })
  try {
    u.remote.comments = [inline(851)]
    u.deliverOutcome = 'unknown'
    await u.service.tick()
    u.deliverOutcome = 'accepted'
    await u.service.tick()
    await u.service.tick()
    const key = Object.keys(u.store.snapshot().events).find(item => item.endsWith('|851'))
    assert.equal(u.store.snapshot().events[key].status, 'unconfirmed')
    assert.equal(u.calls.length, 1)
  } finally { u.cleanup() }

  // 3) interrupted while attempting: queue observation proves delivery (notified, zero resend).
  for (const [label, proof, expected] of [
    ['queue-seen', { inLog: false, inQueue: true }, 'notified'],
    ['log-seen', { inLog: true, inQueue: false }, 'notified'],
    ['no-evidence', { inLog: false, inQueue: false }, 'unconfirmed'],
  ]) {
    const probes = []
    const c = harness({ probe: async payload => { probes.push(payload); return proof } })
    try {
      const watch = { key: REPO_KEY + '/pull/7', prNumber: 7, candidateCommit: SHA_A }
      const stableId = deliveryIdOf(watch, { kind: 'review-comment', externalId: '852' })
      const key = eventKeyOf(watch.key, 'review-comment', '852')
      c.remote.comments = [inline(852)]
      c.store.mutate(next => {
        next.events[key] = {
          key, prKey: watch.key, repoKey: REPO_KEY, issueKey: REPO_KEY + '#1', spaceId: 'space-1', sourceKind: 'execution-pr', sourceRecordId: 'execpr-1',
          candidateCommit: SHA_A, kind: 'review-comment', externalId: '852', author: 'bob', body: '中断时已入队意见', commitId: SHA_A, commitIds: [SHA_A],
          createdAt: '2026-12-26T00:10:00Z', url: PR_URL + '#discussion_r852', path: 'src/a.js', line: 10, state: null,
          status: 'attempting', reason: null, observedAt: PINNED_AT, updatedAt: PINNED_AT, attempts: [], deliveryId: stableId, sessionId: 'exec-1',
        }
      })
      const summary = await c.service.tick()
      assert.equal(summary.notificationsSent, 0, label)
      assert.equal(c.calls.length, 0, label + ' must not resend')
      assert.equal(probes.length, 1, label)
      assert.equal(probes[0].sessionId, 'exec-1', label)
      assert.equal(probes[0].deliveryId, stableId, label)
      assert.equal(c.store.snapshot().events[key].status, expected, label)
      if (expected === 'notified') assert.equal(c.store.snapshot().events[key].attempts.at(-1).outcome, 'observed', label)
    } finally { c.cleanup() }
  }
})

test('无关 PR、分支不符、他人仓库、旧候选与已关闭 PR 都不推进也不误发', async () => {
  const variants = [
    ['branch-moved', { remote: { headRef: 'other-branch' } }],
    ['candidate-old', { remote: { headSha: SHA_B, state: 'closed', merged: true, mergeCommitSha: 'c'.repeat(40), mergedAt: '2026-12-26T00:30:00Z' } }],
    ['foreign-head-repo', { remote: { headRepo: 'evil/example' } }],
    ['foreign-number', { remote: { number: 8 } }],
    ['base-branch-moved', { remote: { baseRef: 'main' } }],
    ['closed-unmerged', { remote: { state: 'closed', merged: false } }],
  ]
  for (const [label, options] of variants) {
    const h = harness(options)
    try {
      h.remote.comments = [inline(510)]
      const summary = await h.service.tick()
      assert.equal(summary.notificationsSent, 0, label)
      assert.equal(h.calls.length, 0, label + ' must not notify')
      assert.equal(Object.keys(h.store.snapshot().handoffs).length, 0, label + ' must not hand off')
      assert.equal(Object.keys(h.store.snapshot().events).length, 0, label + ' must not record stale review events')
    } finally { h.cleanup() }
  }
  // A source whose URL points at another PR/repository is refused before any remote read.
  const mismatched = harness({ prRecord: execPrRecord({ pr: { number: 7, url: 'https://github.com/acme/example/pull/8' } }) })
  try {
    const summary = await mismatched.service.tick()
    assert.equal(mismatched.readerCalls, 0)
    assert.equal(summary.notificationsSent, 0)
    assert.equal(summary.checked, 0)
  } finally { mismatched.cleanup() }
})

test('远端合入只登记转交现有合入/结算核验，不宣告合入成功、不关单、不向执行者误发旧意见', async () => {
  const h = harness({
    remote: { state: 'closed', merged: true, mergeCommitSha: 'c'.repeat(40), mergedAt: '2026-12-26T00:30:00Z' },
    mergeRecords: [{ id: 'merge-1', executionPrId: 'execpr-1', candidateCommit: SHA_A, status: 'merged' }],
  })
  try {
    h.remote.comments = [inline(520), inline(521, { commitId: SHA_B, commitIds: [SHA_B], createdAt: '2026-12-26T00:31:00Z' })]
    let summary = await h.service.tick()
    assert.equal(h.calls.length, 0, '合并后评论不再作为当前候选送修')
    assert.equal(summary.notificationsSent, 0)
    assert.equal(summary.handoffs.length, 1)
    let snapshot = h.store.snapshot()
    const handoffs = Object.values(snapshot.handoffs)
    assert.equal(handoffs.length, 1)
    assert.equal(handoffs[0].state, 'pending-verification')
    assert.equal(handoffs[0].targetFlow, 'integration-settle')
    assert.equal(handoffs[0].mergeRecordId, 'merge-1')
    assert.equal(handoffs[0].mergeCommitSha, 'c'.repeat(40))
    assert.equal(handoffs[0].candidateCommit, SHA_A)
    assert.equal(handoffs[0].confirmedAt ?? null, null)
    assert.equal(snapshot.watches[REPO_KEY + '/pull/7'].lastOutcome, 'merge-handoff-pending-verification')
    summary = await h.service.tick()
    assert.equal(summary.handoffs.length, 0)
    assert.equal(Object.keys(h.store.snapshot().handoffs).length, 1)
    assert.equal(Object.values(h.store.snapshot().handoffs)[0].state, 'pending-verification')
    // No event in the ledger may claim work delivery or issue closure.
    assert.equal(Object.values(snapshot.events).some(event => ['delivered', 'merged', 'closed'].includes(event.status)), false)
  } finally { h.cleanup() }
})

test('交付候选与直提最终 PR 的远端合入分别转交 main-settle 与 final-merge 核验流程', async () => {
  const candidateRecord = {
    id: 'candidate-1', spaceId: 'space-1', mainKey: REPO_KEY, mainNumber: 1, repoKey: REPO_KEY, host: 'github.com', owner: 'acme', repo: 'example',
    iterationId: 'iteration-1', headBranch: 'delivery/iteration-1', headCommit: SHA_A, targetBranch: 'main', status: 'prepared',
    pr: { number: 7, url: PR_URL }, updatedAt: PINNED_AT, createdAt: PINNED_AT,
    sources: [{ issueKey: REPO_KEY + '#1', number: 1, executionId: 'exec-1' }],
  }
  const h = harness({
    prRecords: [], candidateRecords: [candidateRecord],
    remote: { state: 'closed', merged: true, mergeCommitSha: 'd'.repeat(40), mergedAt: '2026-12-26T00:40:00Z', headRef: 'delivery/iteration-1', baseRef: 'main' },
  })
  try {
    const summary = await h.service.tick()
    assert.equal(summary.handoffs.length, 1)
    let handoff = Object.values(h.store.snapshot().handoffs)[0]
    assert.equal(handoff.targetFlow, 'main-settle')
    assert.equal(handoff.sourceKind, 'final-candidate')
    assert.equal(handoff.sourceRecordId, 'candidate-1')
    assert.equal(handoff.state, 'pending-verification')
  } finally { h.cleanup() }

  const releaseRecord = {
    id: 'release-1', spaceId: 'space-1', issueKey: REPO_KEY + '#1', repoKey: REPO_KEY, number: 1, executionId: 'exec-1',
    branch: 'issue/1', candidate: { commit: SHA_A, submittedAt: PINNED_AT }, target: { branch: 'main' }, status: 'created',
    pullRequest: { number: 7, url: PR_URL, head: SHA_A, base: 'e'.repeat(40) }, createdAt: PINNED_AT, updatedAt: PINNED_AT,
  }
  const hr = harness({
    prRecords: [], releaseRecords: [releaseRecord],
    remote: { state: 'closed', merged: true, mergeCommitSha: 'f'.repeat(40), mergedAt: '2026-12-26T00:50:00Z', baseRef: 'main' },
  })
  try {
    const summary = await hr.service.tick()
    assert.equal(summary.handoffs.length, 1)
    const handoff = Object.values(hr.store.snapshot().handoffs)[0]
    assert.equal(handoff.targetFlow, 'final-merge')
    assert.equal(handoff.sourceKind, 'direct-final-pr')
    assert.equal(handoff.sourceRecordId, 'release-1')
    assert.equal(handoff.state, 'pending-verification')
  } finally { hr.cleanup() }
})

test('只送达当前有效执行现场：当前会话替换后送新会话，执行登记被替换或缺失时不送错人', async () => {
  const h = harness()
  try {
    h.remote.comments = [inline(530)]
    h.executions.set(REPO_KEY + '#1', { id: 'exec-1', sessionId: 'exec-1b', status: 'active' })
    let summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 1)
    assert.equal(h.calls[0].sessionId, 'exec-1b')
    const eventKey = Object.keys(h.store.snapshot().events).find(key => key.endsWith('|530'))
    assert.equal(h.store.snapshot().events[eventKey].status, 'notified')
    // A second event while the issue's execution was replaced must wait, not go to the wrong session.
    h.remote.comments.push(inline(531, { createdAt: '2026-12-26T00:25:00Z' }))
    h.executions.set(REPO_KEY + '#1', { id: 'exec-2', sessionId: 'exec-2', status: 'active' })
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 0)
    assert.equal(h.calls.length, 1)
    const pendingKey = Object.keys(h.store.snapshot().events).find(key => key.endsWith('|531'))
    assert.equal(h.store.snapshot().events[pendingKey].status, 'awaiting-executor')
    assert.equal(h.store.snapshot().events[pendingKey].reason, 'execution-replaced')
    // Once the original execution's current session exists again, the pending event goes there only once.
    h.executions.set(REPO_KEY + '#1', { id: 'exec-1', sessionId: 'exec-1c', status: 'active' })
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 1)
    assert.equal(h.calls.length, 2)
    assert.equal(h.calls[1].sessionId, 'exec-1c')
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 0)
    assert.equal(h.calls.length, 2)
  } finally { h.cleanup() }
})

test('PR 现场最终核验期间撤权不投递且返还席位', async () => {
  const h = harness({ onVerify: () => { h.actionAllowed = false } })
  try {
    h.remote.comments = [inline(989)]
    h.deliver = async ({ beforeWrite, sessionId }) => {
      const gate = await beforeWrite()
      return { sessionId, outcome: gate.proceed ? 'accepted' : 'waiting', reason: gate.reason }
    }
    const result = await h.service.tick()
    assert.equal(result.notificationsSent, 0)
    assert.equal(h.releaseCalls[0].reason, 'start-forbidden')
  } finally { h.cleanup() }
})

test('交付 PR 的来源执行者按当前有效执行现场分别送达且同一会话不重复', async () => {
  const candidateRecord = {
    id: 'candidate-1', spaceId: 'space-1', mainKey: REPO_KEY, mainNumber: 1, repoKey: REPO_KEY, host: 'github.com', owner: 'acme', repo: 'example',
    iterationId: 'iteration-1', headBranch: 'delivery/iteration-1', headCommit: SHA_A, targetBranch: 'main', status: 'prepared',
    pr: { number: 7, url: PR_URL }, updatedAt: PINNED_AT, createdAt: PINNED_AT,
    sources: [
      { issueKey: REPO_KEY + '#1', number: 1, executionId: 'exec-1' },
      { issueKey: REPO_KEY + '#2', number: 2, executionId: 'exec-2' },
      { issueKey: REPO_KEY + '#3', number: 3, executionId: 'exec-3' },
    ],
  }
  const h = harness({
    prRecords: [], candidateRecords: [candidateRecord],
    remote: { headRef: 'delivery/iteration-1', baseRef: 'main' },
    executions: [[REPO_KEY + '#2', { id: 'exec-2', sessionId: 'exec-2', status: 'active' }], [REPO_KEY + '#3', { id: 'exec-2', sessionId: 'exec-2', status: 'active' }]],
  })
  try {
    h.remote.comments = [inline(540)]
    const summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 2)
    assert.deepEqual(h.calls.map(call => call.sessionId).sort(), ['exec-1', 'exec-2'])
    assert.equal(new Set(h.calls.map(call => call.deliveryId)).size, 1, '同一事件对所有接收者使用同一稳定投递键')
  } finally { h.cleanup() }
})

test('停用与空间非 active 门禁阻止读取和投递；回执不明不重发，明确拒绝可重试', async () => {
  const h = harness()
  try {
    h.remote.comments = [inline(550)]
    h.canAct = false
    let summary = await h.service.tick()
    assert.equal(summary.skippedReason, 'inactive')
    assert.equal(h.readerCalls, 0)
    assert.equal(h.calls.length, 0)
    h.canAct = true
    h.space.lifecycle = { state: 'paused' }
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 0)
    assert.equal(h.readerCalls, 0)
    assert.equal(summary.watches[0].reason, 'space-paused')
    h.space.lifecycle = { state: 'active' }
    h.deliverOutcome = 'unknown'
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 0)
    assert.equal(h.calls.length, 1)
    const key = Object.keys(h.store.snapshot().events).find(item => item.endsWith('|550'))
    assert.equal(h.store.snapshot().events[key].status, 'unconfirmed')
    h.deliverOutcome = 'accepted'
    summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 0, '回执不明的事件不自动重发')
    assert.equal(h.calls.length, 1)
  } finally { h.cleanup() }

  const r = harness()
  try {
    r.remote.comments = [inline(551)]
    r.deliverOutcome = 'rejected'
    let summary = await r.service.tick()
    assert.equal(summary.notificationsSent, 0)
    assert.equal(r.calls.length, 1)
    const key = Object.keys(r.store.snapshot().events).find(item => item.endsWith('|551'))
    assert.equal(r.store.snapshot().events[key].status, 'rejected')
    const firstDeliveryId = r.calls[0].deliveryId
    r.deliverOutcome = 'accepted'
    summary = await r.service.tick()
    assert.equal(summary.notificationsSent, 1)
    assert.equal(r.calls.length, 2)
    assert.equal(r.calls[1].deliveryId, firstDeliveryId + '-r2', '明确拒绝未送达后换新尝试键，不能撞上已记录的原生请求键')
    assert.equal(r.store.snapshot().events[key].status, 'notified')
  } finally { r.cleanup() }
})

test('反例：缺少统一路由能力时宁可等待也不绕过席位直投', async () => {
  const h = harness({ routing: false })
  try {
    h.remote.comments = [inline(601)]
    const summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 0)
    assert.equal(h.calls.length, 0, '无席位和现场核验能力时不得直接投递')
    const event = Object.values(h.store.snapshot().events).find(item => item.externalId === '601')
    assert.equal(event.status, 'awaiting-executor')
    assert.equal(event.reason, 'delivery-routing-unavailable')
  } finally { h.cleanup() }
})

test('反例：容量忙、动作越权或原现场已被占用时零投递，安全获准后才占席投递一次', async () => {
  const h = harness({ seatAvailable: false })
  try {
    h.remote.comments = [inline(602)]
    await h.service.tick()
    assert.equal(h.calls.length, 0, '容量忙不得直投')
    assert.ok(h.acquireCalls.length >= 1)
    let event = Object.values(h.store.snapshot().events).find(item => item.externalId === '602')
    assert.equal(event.status, 'awaiting-executor')
    assert.equal(event.reason, 'capacity')

    h.seatAvailable = true
    h.actionAllowed = false
    await h.service.tick()
    assert.equal(h.calls.length, 0, '动作未授权不得占席或投递')
    assert.ok(h.actionCalls.length >= 1)
    event = Object.values(h.store.snapshot().events).find(item => item.externalId === '602')
    assert.equal(event.status, 'awaiting-executor')
    assert.equal(event.reason, 'start-forbidden')

    h.actionAllowed = true
    h.reuseSafe = false
    await h.service.tick()
    assert.equal(h.calls.length, 0, '原会话已被另一单占用时不得投递')
    assert.ok(h.reuseCalls.length >= 1)
    assert.ok(h.releaseCalls.length >= 1, '核验失败必须释放刚取得的席位')
    assert.equal(h.releaseCalls[0].reason, 'session-owned-elsewhere')
    event = Object.values(h.store.snapshot().events).find(item => item.externalId === '602')
    assert.equal(event.status, 'awaiting-executor')
    assert.equal(event.reason, 'session-owned-elsewhere')

    h.reuseSafe = true
    const sent = await h.service.tick()
    assert.equal(sent.notificationsSent, 1)
    assert.equal(h.calls.length, 1)
    assert.equal(h.calls[0].sessionId, 'exec-1')
    assert.equal(h.deliveredCallbacks.length, 1)
    event = Object.values(h.store.snapshot().events).find(item => item.externalId === '602')
    assert.equal(event.status, 'notified')
    assert.equal(event.attempts.length, 1)

    const repeat = await h.service.tick()
    assert.equal(repeat.notificationsSent, 0)
    assert.equal(h.calls.length, 1, '重复轮询不得重发已接收意见')
  } finally { h.cleanup() }
})

test('反例：明确拒绝后释放席位，重试使用新的非重复投递键；未知回执绝不重发', async () => {
  const h = harness()
  try {
    h.remote.comments = [inline(603)]
    h.deliverOutcome = 'rejected'
    await h.service.tick()
    assert.equal(h.calls.length, 1)
    assert.ok(h.releaseCalls.some(item => item.deliveryId === h.calls[0].deliveryId && item.reason === 'pr-followup-delivery-rejected'))
    h.deliverOutcome = 'accepted'
    const summary = await h.service.tick()
    assert.equal(summary.notificationsSent, 1)
    assert.equal(h.calls.length, 2)
    assert.notEqual(h.calls[1].deliveryId, h.calls[0].deliveryId, '已知拒绝后的再次尝试不能复用原生请求键')
    assert.equal(h.calls[1].deliveryId, h.calls[0].deliveryId + '-r2')
    await h.service.tick()
    assert.equal(h.calls.length, 2)

    const unknown = harness()
    try {
      unknown.remote.comments = [inline(604)]
      unknown.deliverOutcome = 'unknown'
      await unknown.service.tick()
      assert.equal(unknown.calls.length, 1)
      assert.equal(unknown.releaseCalls.length, 0, '未知回执保留所占席位供核实')
      await unknown.service.tick()
      assert.equal(unknown.calls.length, 1, '未知回执不得重发')
    } finally { unknown.cleanup() }

    const repeat = harness()
    try {
      repeat.remote.comments = [inline(605)]
      repeat.deliverOutcome = 'rejected'
      await repeat.service.tick()
      await repeat.service.tick()
      assert.equal(repeat.calls.length, 2)
      repeat.deliverOutcome = 'accepted'
      const retried = await repeat.service.tick()
      assert.equal(retried.notificationsSent, 1)
      assert.equal(repeat.calls.length, 3)
      assert.equal(repeat.calls[1].deliveryId, repeat.calls[0].deliveryId + '-r2')
      assert.equal(repeat.calls[2].deliveryId, repeat.calls[0].deliveryId + '-r3', '多次已知拒绝仍从同一稳定基准派生尝试键')
    } finally { repeat.cleanup() }
  } finally { h.cleanup() }
})
