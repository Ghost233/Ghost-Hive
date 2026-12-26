import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openMainSettleStore } from '../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { deriveLedgerCloseReceipt, classifyClose, buildReview } from '../plugin/dsh-ghost-hive/lib/external-change.js'
import { openJointSource } from '../plugin/dsh-ghost-hive/lib/joint-source.js'
import { parseRepoDeliveryFields, mainSettleGate, REPO_DELIVERY_FORMAT_TEXT, buildDeliverySummary, approveRepoDelivery, settleMainIssue, deliverApprovedRepo, resolveMainTarget, planFingerprintOf } from '../plugin/dsh-ghost-hive/lib/main-settle.js'

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_T1 = '1'.repeat(40)
const SHA_T2 = '2'.repeat(40)
const NOW = '2026-12-22T03:00:00.000Z'

function tempStorePath(name = 'main-settle.json') {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-main-settle-test-')), name)
}

function approvalInput(overrides = {}) {
  return {
    spaceId: 'space-1',
    mainKey: 'github.com/acme-org/service',
    mainNumber: 60,
    repoKey: 'github.com/acme-org/service',
    candidateId: 'final-candidate-1',
    pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' },
    approval: {
      candidateCommit: SHA_A,
      targetBranch: 'dev',
      approvedBy: 'alice',
      approvedAt: NOW,
      instruction: '批准交付 main=github.com/acme-org/service#60 repo=github.com/acme-org/service candidate=' + SHA_A,
      source: { kind: 'native-user-turn', sessionId: 'session-main-1', seq: 900, at: NOW },
    },
    target: { branch: 'dev', head: SHA_T1, verifiedAt: NOW },
    ...overrides,
  }
}

test('approve binds one active delivery per main issue and repository', () => {
  const store = openMainSettleStore(tempStorePath())
  const { record, created } = (() => { const r = store.approve(approvalInput()); return { record: r, created: true } })()
  assert.equal(record.status, 'approved')
  assert.equal(record.mergeAuthorized, false)
  assert.equal(store.list().length, 1)
  const active = store.getActiveByRepo({ spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60, repoKey: 'github.com/acme-org/service' })
  assert.equal(active.id, record.id)
  // 另一仓不受益：不同 repoKey 没有活跃登记。
  assert.equal(store.getActiveByRepo({ spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60, repoKey: 'github.com/acme-org/other' }), undefined)
})

test('re-approval supersedes atomically and leaves history', () => {
  const store = openMainSettleStore(tempStorePath())
  const first = store.approve(approvalInput())
  const second = store.approve(approvalInput({
    approval: { ...approvalInput().approval, candidateCommit: SHA_B, instruction: 'x' },
    target: { branch: 'dev', head: SHA_T2, verifiedAt: NOW },
    supersedes: first.id,
  }))
  assert.equal(second.status, 'approved')
  const stale = store.getById(first.id)
  assert.equal(stale.status, 'superseded')
  assert.equal(stale.supersededBy, second.id)
  const active = store.getActiveByRepo({ spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60, repoKey: 'github.com/acme-org/service' })
  assert.equal(active.id, second.id)
})

test('active uniqueness is enforced per main issue and repository', () => {
  const store = openMainSettleStore(tempStorePath())
  store.approve(approvalInput())
  assert.throws(() => store.approve(approvalInput()), error => error.code === 'DELIVERY_ALREADY_ACTIVE')
})

test('confirmed merge receipt advances to delivered; unconfirmed holds', () => {
  const store = openMainSettleStore(tempStorePath())
  const record = store.approve(approvalInput())
  const held = store.recordReceipt(record.id, { state: 'pending', phase: 'merge', prNumber: 1000, prUrl: 'https://github.com/acme-org/service/pull/1000', head: null, base: SHA_T1, detail: 'lost' })
  assert.equal(held.status, 'approved')
  assert.equal(held.holdReason.code, 'RECEIPT_UNCONFIRMED')
  const delivered = store.recordReceipt(record.id, { state: 'confirmed', phase: 'merge', prNumber: 1000, prUrl: 'https://github.com/acme-org/service/pull/1000', head: SHA_T2, base: SHA_T1, detail: 'proved' })
  assert.equal(delivered.status, 'delivered')
  assert.equal(delivered.delivery.headAfter, SHA_T2)
  assert.equal(delivered.delivery.headBefore, SHA_T1)
  assert.equal(delivered.pendingWrite, null)
})

test('write seal pins candidate and base and clears only explicitly', () => {
  const store = openMainSettleStore(tempStorePath())
  const record = store.approve(approvalInput())
  const sealed = store.markPendingWrite(record.id, { phase: 'merge', candidateCommit: SHA_A, base: SHA_T1, prNumber: 1000 })
  assert.equal(sealed.pendingWrite.phase, 'merge')
  assert.throws(() => store.markPendingWrite(record.id, { phase: 'merge', candidateCommit: SHA_B, base: SHA_T1, prNumber: 1000 }), error => error.code === 'PENDING_CANDIDATE_MISMATCH')
  const cleared = store.clearPendingWrite(record.id)
  assert.equal(cleared.pendingWrite, null)
})

test('corrupt persisted store fails closed on load', () => {
  const file = tempStorePath()
  fs.writeFileSync(file, JSON.stringify({ version: 1, deliveries: [{ id: '' }] }))
  assert.throws(() => openMainSettleStore(file), /invalid main settle store/)
})

test('summary upserts per main issue and enforces settled shape', () => {
  const store = openMainSettleStore(tempStorePath())
  const summary = {
    id: 'main-summary-1', spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60,
    status: 'partial', generatedAt: NOW,
    repos: [{ repoKey: 'github.com/acme-org/service', candidateId: 'final-candidate-1', status: 'awaiting-approval', pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' }, approvedVersion: SHA_A, deliveredVersion: null, changes: [], risks: [], gaps: [], sources: [], detail: null, approvedBy: null }],
    remaining: ['github.com/acme-org/service'], mainClose: null, mainCloseAttempt: null, receipts: [],
  }
  store.saveSummary(summary)
  store.saveSummary({ ...summary, generatedAt: '2026-12-22T03:01:00.000Z' })
  assert.equal(store.getSummary({ spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60 }).generatedAt, '2026-12-22T03:01:00.000Z')
  assert.throws(() => store.saveSummary({ ...summary, status: 'settled', mainClose: null }), /invalid main settle store/)
})

test('approval format parses only the whole exact command', () => {
  const ok = parseRepoDeliveryFields('批准交付 main=github.com/acme-org/service#60 repo=github.com/acme-org/other candidate=' + SHA_A)
  assert.equal(ok.mainKey, 'github.com/acme-org/service')
  assert.equal(ok.mainNumber, 60)
  assert.equal(ok.repo, 'github.com/acme-org/other')
  assert.equal(ok.candidateCommit, SHA_A)
  assert.throws(() => parseRepoDeliveryFields('批准'), error => error.code === 'APPROVAL_FORMAT_INVALID')
  assert.throws(() => parseRepoDeliveryFields('批准交付 main=github.com/acme-org/service#60 repo=github.com/acme-org/other candidate=' + SHA_A + ' 谢谢'), error => error.code === 'APPROVAL_FORMAT_INVALID')
  assert.throws(() => parseRepoDeliveryFields('批准交付 main=github.com/acme-org/service#60 repo=github.com/acme-org/other candidate=' + SHA_A.slice(0, 39)), error => error.code === 'APPROVAL_FORMAT_INVALID')
  assert.throws(() => parseRepoDeliveryFields('先别批准交付 main=github.com/acme-org/service#60 repo=github.com/acme-org/other candidate=' + SHA_A), error => error.code === 'APPROVAL_NEGATED')
  assert.throws(() => parseRepoDeliveryFields('批准交付 main=github.com/acme-org/service#60 repo=github.com/acme-org/other candidate=' + SHA_A + '？'), error => error.code === 'APPROVAL_FORMAT_INVALID')
  assert.throws(() => parseRepoDeliveryFields('批准交付 main=acme-org/service#60 repo=github.com/acme-org/other candidate=' + SHA_A), error => error.code === 'APPROVAL_FORMAT_INVALID')
  assert.equal(REPO_DELIVERY_FORMAT_TEXT.includes('candidate='), true)
})

test('delivery gate never grants merge authority', () => {
  const gate = mainSettleGate({ status: 'delivered', mergeAuthorized: false })
  assert.equal(gate.allowed, false)
  assert.equal(gate.mergeAuthorized, false)
  assert.equal(mainSettleGate(null).mergeAuthorized, false)
})

function planTrusted(repoKeys, extra = {}) {
  return {
    repoKey: 'github.com/acme-org/service', number: 60, mainSessionId: 'session-main-1',
    scope: { state: 'active' },
    plan: {
      items: [
        { role: 'root', included: true, cancelled: false, key: 'github.com/acme-org/service#60', repoKey: 'github.com/acme-org/service' },
        ...repoKeys.map((repoKey, index) => ({ role: 'child', included: true, cancelled: false, key: repoKey + '#' + (61 + index), repoKey })),
      ],
    },
    ...extra,
  }
}

function spaceBinding(repoKey, checkout) {
  const [host, owner, repo] = repoKey.split('/')
  return {
    id: 'space-1',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1', workspacePath: checkout, repoName: repo, displayName: repo,
      remote: { name: 'origin', url: 'https://' + repoKey + '.git', host, owner, repo },
      account: { status: 'verified', login: 'alice', host },
      devBranch: { name: 'dev' },
    },
  }
}

function candidateRecord(overrides = {}) {
  return {
    id: 'final-candidate-1', spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60,
    repoKey: 'github.com/acme-org/service', status: 'prepared', stale: false, bodySync: 'synced', pendingPush: null,
    complete: true, headCommit: SHA_A, targetBranch: 'dev', headBranch: 'dev-final', createdAt: NOW,
    pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' },
    sources: [{ issueKey: 'github.com/acme-org/service#61', changedFiles: ['a.js'] }],
    risks: ['r1'], gaps: [], drift: { advancedFiles: [] },
    ...overrides,
  }
}

test('buildDeliverySummary tracks remaining scope and per-repo facts', () => {
  const store = openMainSettleStore(tempStorePath())
  const candidateStore = { list: () => [candidateRecord()] }
  const space = spaceBinding('github.com/acme-org/service', '/tmp')
  const intake = { repoKey: 'github.com/acme-org/service', number: 60 }
  const summary = buildDeliverySummary({ space, intake, trusted: planTrusted(['github.com/acme-org/service']), candidateStore, mainSettleStore: store })
  assert.equal(summary.status, 'partial')
  assert.deepEqual(summary.remaining, ['github.com/acme-org/service'])
  assert.equal(summary.repos[0].status, 'awaiting-approval')
  assert.equal(summary.repos[0].pr.number, 1000)
  assert.deepEqual(summary.repos[0].changes, ['a.js'])
  assert.deepEqual(summary.repos[0].risks, ['r1'])
})

test('summary scope comes from the trusted plan: a planned repo without any candidate stays in scope', () => {
  const store = openMainSettleStore(tempStorePath())
  const candidateStore = { list: () => [candidateRecord()] }
  const space = spaceBinding('github.com/acme-org/service', '/tmp')
  const intake = { repoKey: 'github.com/acme-org/service', number: 60 }
  const trusted = planTrusted(['github.com/acme-org/service', 'github.com/acme-org/other'])
  const summary = buildDeliverySummary({ space, intake, trusted, candidateStore, mainSettleStore: store })
  const missing = summary.repos.find(repo => repo.repoKey === 'github.com/acme-org/other')
  assert.equal(summary.repos.length, 2)
  assert.equal(missing.status, 'missing-candidate')
  assert.equal(missing.pr, null)
  assert.equal(missing.approvedVersion, null)
  assert.ok(missing.gaps.some(gap => gap.includes('尚无最终交付候选')))
  assert.deepEqual(summary.remaining.sort(), ['github.com/acme-org/other', 'github.com/acme-org/service'])
})

test('summary marks stale, incomplete and mismatched candidates without dropping them', () => {
  const store = openMainSettleStore(tempStorePath())
  const space = spaceBinding('github.com/acme-org/service', '/tmp')
  const intake = { repoKey: 'github.com/acme-org/service', number: 60 }
  const trusted = planTrusted(['github.com/acme-org/service'])
  const stale = buildDeliverySummary({ space, intake, trusted, candidateStore: { list: () => [candidateRecord({ status: 'pending-verification', pr: null })] }, mainSettleStore: store })
  assert.equal(stale.repos[0].status, 'candidate-stale')
  const incomplete = buildDeliverySummary({ space, intake, trusted, candidateStore: { list: () => [candidateRecord({ complete: false, gaps: ['J2 待核实'] })] }, mainSettleStore: store })
  assert.equal(incomplete.repos[0].status, 'candidate-incomplete')
  assert.deepEqual(incomplete.repos[0].gaps, ['J2 待核实'])
  const approved = store.approve(approvalInput({ pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' } }))
  const mismatched = buildDeliverySummary({ space, intake, trusted, candidateStore: { list: () => [candidateRecord({ headCommit: SHA_B })] }, mainSettleStore: store })
  assert.equal(approved.status, 'approved')
  assert.equal(mismatched.repos[0].status, 'candidate-mismatch')
})

test('summary regeneration preserves an undecided close seal, watermark and receipts', () => {
  const store = openMainSettleStore(tempStorePath())
  const space = spaceBinding('github.com/acme-org/service', '/tmp')
  const intake = { repoKey: 'github.com/acme-org/service', number: 60 }
  const trusted = planTrusted(['github.com/acme-org/service'])
  const candidateStore = { list: () => [candidateRecord()] }
  store.saveSummary({
    id: 'main-summary-1', spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60,
    status: 'partial', generatedAt: NOW, repos: [], remaining: [],
    mainClose: null, mainCloseAttempt: null, closeWatermark: '41', closeSealAt: NOW,
    receipts: [{ state: 'pending', eventId: null, phase: 'close', prNumber: null, prUrl: null, head: null, base: null, detail: 'lost', receivedAt: NOW }],
  })
  const summary = buildDeliverySummary({ space, intake, trusted, candidateStore, mainSettleStore: store })
  assert.equal(summary.closeSealAt, NOW)
  assert.equal(summary.closeWatermark, '41')
  assert.equal(summary.receipts.length, 1)
  assert.equal(summary.mainCloseAttempt, null)
})


async function settleScene() {
  const store = openMainSettleStore(tempStorePath())
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-main-settle-ws-'))
  const space = spaceBinding('github.com/acme-org/service', checkout)
  const intake = {
    repoKey: 'github.com/acme-org/service', number: 60, spaceId: 'space-1', mainSessionId: 'session-main-1',
    title: 'main issue', url: 'https://github.com/acme-org/service/issues/60', issueState: 'OPEN', takeover: { state: 'taken-over' },
    bodyExcerpt: '完成后需要正式合入，不要求发布或部署。', bodyTruncated: false,
    baseline: { version: 1, capturedAt: NOW, title: 'main issue', body: '完成后需要正式合入，不要求发布或部署。', bodyTruncated: false, state: 'OPEN', labels: [], subIssues: [] },
  }
  const trusted = planTrusted(['github.com/acme-org/service'])
  const intakeFor = (n = 60, base = trusted) => ({ ...intake, ...base, number: n, url: 'https://github.com/acme-org/service/issues/' + n })
  const intakeStore = { getTakeover: ({ number } = {}) => intakeFor(Number(number) || 60) }
  const candidateStore = { list: () => [candidateRecord()] }
  const mergeAdapter = {
    authenticate: async () => ({ login: 'alice' }),
    readPr: async () => null,
    readProtection: async () => ({}),
    readCheckConclusions: async () => [],
    merge: async () => ({ merged: true, sha: SHA_T2 }),
  }
  const scene = { store, space, intake, intakeStore, intakeFor, candidateStore, mergeAdapter, checkout }
  scene.issue = { state: 'open', events: [], unreadable: false, closeCount: 0 }
  scene.issueAdapter = {
    readIntegrationState: async () => ({ containsMerge: true, parents: [SHA_T1, SHA_A], affectedPaths: [{ path: 'a.js' }], revertedPaths: [], modifiedPaths: [] }),
    readIssue: async ({ number } = {}) => {
      if (scene.issue.unreadable) throw new Error('gh: Internal Server Error (HTTP 500)')
      const n = Number(number) || 60
      return { number: n, url: 'https://github.com/acme-org/service/issues/' + n, title: intake.title, body: intake.bodyExcerpt, state: scene.issue.state }
    },
    readIssueEvents: async () => scene.issue.events,
    closeIssue: async () => {
      scene.issue.closeCount += 1
      scene.issue.state = 'closed'
      scene.issue.events = [{ id: '11', event: 'closed', actor: 'alice', at: NOW }]
      return { number: 60, state: 'closed', closedAt: NOW }
    },
  }
  scene.settle = () => settleMainIssue({
    space, intake, intakeStore, candidateStore, mainSettleStore: store,
    mergeAdapter, issueAdapter: scene.issueAdapter,
  })
  const record = store.approve(approvalInput())
  store.recordReceipt(record.id, { state: 'confirmed', phase: 'merge', prNumber: 1000, prUrl: 'https://github.com/acme-org/service/pull/1000', head: SHA_T2, base: SHA_T1, detail: 'proved' })
  scene.summary = {
    id: 'main-summary-1', spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60,
    status: 'partial', generatedAt: NOW, repos: [], remaining: [], mainClose: null, mainCloseAttempt: null,
    closeWatermark: '5', closeSealAt: NOW, receipts: [],
    planFingerprint: planFingerprintOf({ ...intake, ...trusted }),
  }
  store.saveSummary(scene.summary)
  return scene
}

test('#216 迭代逐仓：合入前必要记录待补时零合入，不回写封条', async () => {
  const delivery = await deliveryScene({ trustedNow: planTrusted(['github.com/acme-org/service']) })
  delivery.args.beforeMerge = async () => ({ allow: false, reason: 'DELIVERY_RECORDS_MISSING', readiness: { ready: false, pending: [{ kind: 'work-record', node: 'execution', status: 'deferred' }] } })
  const blocked = await deliverApprovedRepo(delivery.args)
  assert.equal(blocked.delivered, false); assert.equal(blocked.held, true); assert.equal(blocked.reason, 'DELIVERY_RECORDS_MISSING')
  assert.equal(blocked.readiness.ready, false); assert.equal(blocked.record.status, 'approved'); assert.equal(blocked.record.pendingWrite, null)
  assert.equal(delivery.scene.mergeCalls, 0); assert.equal(delivery.scene.authenticateCalls, 0)
})

test('#215 核档期间新增后置联验失败，不写关单封条，修复核实后可继续', async () => {
  const scene = await settleScene()
  scene.store.saveSummary({ ...scene.summary, closeSealAt: null, closeWatermark: null, receipts: [] })
  const args = { space: scene.space, intake: scene.intake, intakeStore: scene.intakeStore, candidateStore: scene.candidateStore, mainSettleStore: scene.store, mergeAdapter: scene.mergeAdapter, issueAdapter: scene.issueAdapter }
  const repairs = []
  const repairStore = { listByMain: () => repairs }
  const pending = await settleMainIssue({ ...args, repairStore, beforeClose: async () => {
    repairs.push({ id: 'urgent', repoKey: scene.intake.repoKey, status: 'repair-sent', jointId: 'J-late' })
    return { allow: true }
  } })
  assert.equal(scene.issue.closeCount, 0)
  assert.equal(pending.closed, false)
  assert.equal(pending.pendingRepairs[0].repairId, 'urgent')
  assert.equal(pending.summary.closeSealAt, null)
  repairs.length = 0
  const resumed = await settleMainIssue({ ...args, repairStore })
  assert.equal(resumed.closed, true)
  assert.equal(scene.issue.closeCount, 1)
})

test('#216 迭代逐仓：真实合入成功后回执待补不关主单，补齐后只关单不重放合入', async () => {
  const scene = await settleScene()
  scene.store.saveSummary({ ...scene.summary, closeSealAt: null, closeWatermark: null, receipts: [] })
  const args = { space: scene.space, intake: scene.intake, intakeStore: scene.intakeStore, candidateStore: scene.candidateStore, mainSettleStore: scene.store, mergeAdapter: scene.mergeAdapter, issueAdapter: scene.issueAdapter }
  const pending = await settleMainIssue({ ...args, beforeClose: async () => ({ allow: false, reason: 'DELIVERY_ARCHIVE_PENDING', detail: '合入回执待补。', readiness: { ready: false, completed: [{ repoKey: 'github.com/acme-org/service', status: 'delivered', commit: SHA_T2 }], archive: { ready: false, status: 'deferred' } } }) })
  assert.equal(pending.settled, false); assert.equal(pending.closed, false); assert.equal(pending.held, true); assert.equal(pending.reason, 'DELIVERY_ARCHIVE_PENDING')
  assert.equal(pending.readiness.completed.length, 1); assert.equal(pending.readiness.archive.ready, false)
  assert.equal(scene.issue.closeCount, 0); assert.equal(scene.store.getSummary({ spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60 }).status, 'partial')
  assert.equal(scene.store.getActiveByRepo({ spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60, repoKey: 'github.com/acme-org/service' }).status, 'delivered')
  const resumed = await settleMainIssue({ ...args, beforeClose: async () => ({ allow: true }) })
  assert.equal(resumed.settled, true); assert.equal(resumed.closed, true); assert.equal(scene.issue.closeCount, 1)
  assert.equal(scene.store.getActiveByRepo({ spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60, repoKey: 'github.com/acme-org/service' }).status, 'delivered')
})

test('a close seal without a saved receipt is an unknown result: never resend, whatever the readback says', async () => {
  const scene = await settleScene()
  const open = await scene.settle().catch(error => error)
  assert.equal(open.code, 'CLOSE_UNCONFIRMED')
  assert.equal(scene.issue.closeCount, 0)
  assert.equal(scene.store.getSummary({ spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60 }).closeSealAt, NOW)
  scene.issue.state = 'closed'
  const closed = await scene.settle().catch(error => error)
  assert.equal(closed.code, 'ISSUE_CLOSED_SOURCE_UNVERIFIED')
  assert.equal(scene.issue.closeCount, 0)
  scene.issue.state = 'open'
  scene.issue.unreadable = true
  const unreadable = await scene.settle().catch(error => error)
  assert.equal(unreadable.code, 'CLOSE_UNCONFIRMED')
  assert.equal(scene.issue.closeCount, 0)
})
test('a verified child close cannot acknowledge a manually closed main issue', () => {
  const main = { key: 'github.com/acme-org/service#60', decision: 'pause-verify', hiveCloseAcknowledged: false }
  const child = { key: 'github.com/acme-org/service#61', decision: 'continue', hiveCloseAcknowledged: true }
  const result = buildReview({ requestedKey: main.key, targets: [main, child] })
  assert.equal(result.decision, 'pause-verify')
  assert.equal(result.hiveCloseAcknowledged, false)
  assert.equal(result.targets[1].hiveCloseAcknowledged, true)
})


test('a saved close receipt is attributed read-only and settles without a second write', async () => {
  const scene = await settleScene()
  scene.issue.state = 'closed'
  scene.issue.events = [{ id: '5', event: 'labeled', actor: 'alice', at: NOW }, { id: '6', event: 'closed', actor: 'alice', at: NOW }]
  scene.store.saveSummary({ ...scene.summary, mainCloseAttempt: { number: 60, state: 'closed', closedAt: NOW, responseAt: NOW } })
  const result = await scene.settle()
  assert.equal(result.settled, true)
  assert.equal(scene.issue.closeCount, 0)
  assert.equal(result.summary.mainClose.eventId, '6')
  const { spaceId, mainKey: repoKey, mainNumber: number } = result.summary
  const record = { spaceId, repoKey, number }
  const receipt = deriveLedgerCloseReceipt({ record, mainSettleStore: scene.store })
  assert.equal(receipt?.actorLogin, 'alice')
  const event = { event: 'closed', id: '6', actorLogin: 'alice', createdAt: NOW }
  const check = update => classifyClose({ key: repoKey + '#' + number, current: { closedAt: NOW }, events: [{ ...event, ...update }], receipt })
  assert.equal(check({}).source, 'hive-receipt')
  for (const update of [{ id: '7' }, { actorLogin: 'bob' }, { event: 'reopened' }]) assert.equal(check(update).severity, 'pause')
  for (const update of [{ receipts: [] }, { mainCloseAttempt: null }, { spaceId: 'other' }, { mainNumber: number + 1 },
    { status: 'pending' }, { mainClose: { ...result.summary.mainClose, actor: undefined } }]) {
    const mainSettleStore = { getSummary: () => ({ ...result.summary, ...update }) }
    assert.equal(deriveLedgerCloseReceipt({ record, mainSettleStore }), null)
  }
})

test('closed delivery of an old source set does not settle after adding a member of the same repository', async () => {
  const scene = await settleScene()
  const original = scene.intakeStore.getTakeover()
  const trusted = planTrusted(['github.com/acme-org/service', 'github.com/acme-org/service'])
  scene.intakeStore.getTakeover = ({ number } = {}) => ({ ...scene.intakeFor(Number(number) || 60, trusted) })
  const result = await scene.settle()
  assert.equal(result.settled, false)
  assert.equal(result.remainingReasons['github.com/acme-org/service'], 'CANDIDATE_EVIDENCE_STALE')
  assert.equal(result.summary.repos[0].status, 'candidate-incomplete')
  assert.equal(scene.issue.closeCount, 0)
  const saved = scene.store.getSummary({ spaceId: scene.space.id, mainKey: scene.intake.repoKey, mainNumber: scene.intake.number })
  assert.equal(saved.planFingerprint, scene.summary.planFingerprint)
})

test('one real close write is attributed; a settled summary is only reused after a real readback', async () => {
  const scene = await settleScene()
  scene.store.saveSummary({ ...scene.summary, closeSealAt: null, closeWatermark: null })
  const result = await scene.settle()
  assert.equal(result.settled, true)
  assert.equal(scene.issue.closeCount, 1)
  assert.equal(result.summary.mainClose.eventId, '11')
  const reused = await scene.settle()
  assert.equal(reused.reused, true)
  assert.equal(scene.issue.closeCount, 1)
  scene.issue.events = []
  const unverified = await scene.settle().catch(error => error)
  assert.equal(unverified.code, 'MAIN_STATE_UNVERIFIED')
  assert.equal(scene.issue.closeCount, 1)
})

test('first close after an earlier partial summary refreshes repos and remaining in the saved settled summary', async () => {
  const scene = await settleScene()
  const stalePartial = {
    ...scene.summary,
    status: 'partial', closeSealAt: null, closeWatermark: null, mainClose: null, mainCloseAttempt: null, receipts: [],
    remaining: ['github.com/acme-org/service'],
    repos: [{ repoKey: 'github.com/acme-org/service', candidateId: 'final-candidate-1', status: 'awaiting-approval', pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' }, approvedVersion: SHA_A, deliveredVersion: null, changes: [], risks: [], gaps: [], sources: [], detail: null, approvedBy: null }],
  }
  scene.store.saveSummary(stalePartial)
  const result = await scene.settle()
  assert.equal(result.settled, true)
  const saved = scene.store.getSummary({ spaceId: scene.space.id, mainKey: scene.intake.repoKey, mainNumber: scene.intake.number })
  assert.equal(saved.status, 'settled')
  assert.deepEqual(saved.remaining, [])
  assert.equal(saved.repos.length, 1)
  assert.equal(saved.repos[0].status, 'delivered')
  assert.equal(saved.repos[0].deliveredVersion, SHA_T2)
})

function mergeAdapterStub(scene) {
  return {
    authenticate: async () => { scene.authenticateCalls += 1; return { login: 'alice' } },
    readPr: async () => { scene.prReads += 1; return null },
    readProtection: async () => ({}),
    readCheckConclusions: async () => [],
    merge: async () => { scene.mergeCalls += 1; return { merged: true, sha: SHA_T2 } },
  }
}

async function deliveryScene({ trustedNow, candidateOverrides = {}, reviewOverrides = {}, preapproved = true }) {
  const store = openMainSettleStore(tempStorePath())
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-main-settle-ws-'))
  const space = spaceBinding('github.com/acme-org/service', checkout)
  const intake = {
    repoKey: 'github.com/acme-org/service', number: 60, spaceId: 'space-1', mainSessionId: 'session-main-1',
    title: 'main issue', url: 'https://github.com/acme-org/service/issues/60', issueState: 'OPEN', takeover: { state: 'taken-over' },
  }
  const candidate = candidateRecord({
    sources: [{ issueKey: 'github.com/acme-org/service#61', executionId: 'exec-61', reviewId: 'review-61', candidateCommit: SHA_A, changedFiles: ['a.js'] }],
    ...candidateOverrides,
  })
  if (preapproved) store.approve(approvalInput())
  const scene = { store, space, intake, authenticateCalls: 0, prReads: 0, mergeCalls: 0 }
  const review = {
    id: 'review-61', spaceId: 'space-1', issueKey: 'github.com/acme-org/service#61', executionId: 'exec-61',
    status: 'passed', currentCandidate: { commit: SHA_A }, manualChanges: [], reverification: null, ...reviewOverrides,
  }
  return {
    scene,
    args: {
      space, intake, intakeStore: { getTakeover: () => ({ ...intake, ...trustedNow }) }, repoKey: 'github.com/acme-org/service',
      candidateStore: { list: () => [candidate] },
      reviewStore: { getByExecution: id => (id === 'exec-61' ? review : undefined), getById: id => (id === 'review-61' ? review : undefined) },
      mainSettleStore: store,
      mergeAdapter: mergeAdapterStub(scene),
      issueAdapter: { closeIssue: async () => ({}), readIssue: async () => null, readIssueEvents: async () => [], readIntegrationState: async () => null },
      exec: async () => { throw new Error('unexpected git call') },
    },
  }
}

test('deliverApprovedRepo checks production review evidence before any write path when reverification is pending', async () => {
  const ok = await deliveryScene({ trustedNow: planTrusted(['github.com/acme-org/service']) })
  const passedThrough = await deliverApprovedRepo(ok.args)
  assert.equal(passedThrough.reason, 'PR_STATE_UNKNOWN')
  assert.equal(ok.scene.authenticateCalls, 1)

  const stale = await deliveryScene({ trustedNow: planTrusted(['github.com/acme-org/service']), reviewOverrides: { reverification: { kind: 'uncommitted', at: NOW } } })
  const blocked = await deliverApprovedRepo(stale.args).catch(error => error)
  assert.equal(blocked.code, 'EVIDENCE_NOT_USABLE')
  assert.equal(stale.scene.authenticateCalls, 0)
  assert.equal(stale.scene.prReads, 0)
  assert.equal(stale.scene.mergeCalls, 0)

  const wrongSpace = await deliveryScene({ trustedNow: planTrusted(['github.com/acme-org/service']), reviewOverrides: { spaceId: 'space-foreign' } })
  const mismatch = await deliverApprovedRepo(wrongSpace.args).catch(error => error)
  assert.equal(mismatch.code, 'EVIDENCE_NOT_USABLE')
  assert.equal(wrongSpace.scene.mergeCalls, 0)

  const sealed = await deliveryScene({ trustedNow: planTrusted(['github.com/acme-org/service']), reviewOverrides: { reverification: { kind: 'remote', at: NOW } } })
  sealed.args.mainSettleStore.markPendingWrite(sealed.args.mainSettleStore.list()[0].id, { phase: 'merge', candidateCommit: SHA_A, base: SHA_T1, prNumber: 1000 })
  const recovered = await deliverApprovedRepo(sealed.args).catch(error => error)
  assert.notEqual(recovered.code, 'EVIDENCE_NOT_USABLE')
  assert.equal(sealed.scene.mergeCalls, 0)
})

test('reads the final PR when GitHub returns the repository display casing', async () => {
  const { args, scene } = await deliveryScene({ trustedNow: planTrusted(['github.com/acme-org/service']) })
  args.mergeAdapter.readPr = async request => ({
    number: 1000,
    base: { owner: 'Acme-Org', repo: 'Service' },
    head: { owner: 'Acme-Org', repo: 'Service' },
    baseRefName: 'dev',
    headRefName: request.head,
    headSha: SHA_A,
    state: 'open',
    mergeable: false,
  })
  const delivery = await deliverApprovedRepo(args)
  assert.equal(delivery.reason, 'PR_NOT_MERGEABLE')
  assert.equal(scene.mergeCalls, 0)
})

test('a repository revoked from the trusted scope cannot write even with an old approval', async () => {
  const { args, scene } = await deliveryScene({ trustedNow: planTrusted(['github.com/acme-org/other']) })
  const refused = await deliverApprovedRepo(args).catch(error => error)
  assert.equal(refused.code, 'APPROVAL_SCOPE_REVOKED')
  assert.equal(scene.mergeCalls, 0)
  assert.equal(scene.authenticateCalls, 0)
  assert.equal(scene.prReads, 0)
})

test('adding a member to the same repository rejects the old approval even at an unchanged SHA', async () => {
  const { args, scene } = await deliveryScene({ trustedNow: planTrusted(['github.com/acme-org/service', 'github.com/acme-org/service']), candidateOverrides: {} })
  // planTrusted adds #61 and #62 for the same repo; the candidate only carries #61.
  const refused = await deliverApprovedRepo(args).catch(error => error)
  assert.equal(refused.code, 'CANDIDATE_EVIDENCE_STALE')
  assert.equal(scene.mergeCalls, 0)
})

test('a truncated plan refuses settlement even when its root identity is present', async () => {
  const store = openMainSettleStore(tempStorePath())
  const space = spaceBinding('github.com/acme-org/service', '/tmp')
  const intake = { repoKey: 'github.com/acme-org/service', number: 60, spaceId: 'space-1', mainSessionId: 'session-main-1', title: 'main', url: 'https://github.com/acme-org/service/issues/60', issueState: 'OPEN', takeover: { state: 'taken-over' } }
  const truncated = { ...planTrusted(['github.com/acme-org/service']) }
  truncated.plan = { ...truncated.plan, truncated: true }
  const refused = await settleMainIssue({
    space, intake, intakeStore: { getTakeover: () => ({ ...intake, ...truncated }) }, candidateStore: { list: () => [] },
    mainSettleStore: store,
    mergeAdapter: { authenticate: async () => ({ login: 'alice' }), readPr: async () => null, readProtection: async () => ({}), readCheckConclusions: async () => [], merge: async () => ({}) },
    issueAdapter: { closeIssue: async () => { throw new Error('must not close') }, readIssue: async () => null, readIssueEvents: async () => [], readIntegrationState: async () => null },
  }).catch(error => error)
  assert.equal(refused.code, 'PLAN_INCOMPLETE')
})

test('resolveMainTarget requires a real session, the recorded main session and workspace membership', async () => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-main-target-'))
  const space = spaceBinding('github.com/acme-org/service', checkout)
  const intake = {
    repoKey: 'github.com/acme-org/service', number: 60, spaceId: space.id, mainSessionId: 'session-main-1',
    owner: 'acme-org', repo: 'service', parentKey: null, takeover: { state: 'taken-over' }, issueState: 'OPEN',
    plan: { items: [{ role: 'root', key: 'github.com/acme-org/service#60', repoKey: 'github.com/acme-org/service' }] },
  }
  const store = { getSpace: id => (id === space.id ? space : null) }
  const intakeStore = { listTakeovers: () => [intake], getTakeover: () => intake }
  const workspaceRegistry = { get: id => (id === 'ws-1' ? { path: checkout, sessionIds: ['session-main-1'] } : null) }
  const agent = { session: { id: 'session-main-1', header: { cwd: checkout } } }
  const resolved = resolveMainTarget({ store, intakeStore, workspaceRegistry, agent, reference: 'acme-org/service#60' })
  assert.equal(resolved.intake.number, 60)
  assert.throws(() => resolveMainTarget({ store, intakeStore, workspaceRegistry, agent: { session: {} }, reference: 'acme-org/service#60' }), error => error.code === 'SESSION_REQUIRED')
  assert.throws(() => resolveMainTarget({ store, intakeStore, workspaceRegistry, agent: { session: { id: 'session-other', header: { cwd: checkout } } }, reference: 'acme-org/service#60' }), error => error.code === 'MAIN_SESSION_MISMATCH')
  assert.throws(() => resolveMainTarget({ store, intakeStore, workspaceRegistry: { get: () => ({ path: checkout, sessionIds: [] }) }, agent, reference: 'acme-org/service#60' }), error => error.code === 'WORKSPACE_MISMATCH')
})

function jointFor(phase, jointId = 'J-' + phase) {
  const jointSource = openJointSource({ agreementsFile: tempStorePath('joint-agreements.json'), evidenceFile: tempStorePath('joint-evidence.json') })
  const agreement = jointSource.registerAgreement({
    spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60,
    jointId, summary: phase + ' 联验', repos: ['github.com/acme-org/service'], phase,
  })
  return { jointSource, agreement }
}

test('approveRepoDelivery and deliverApprovedRepo wait for missing pre-merge evidence before any remote write path', async () => {
  const { jointSource } = jointFor('pre-merge')
  const approvalScene = await deliveryScene({ trustedNow: planTrusted(['github.com/acme-org/service']), preapproved: false })
  approvalScene.args.jointSource = jointSource
  approvalScene.args.exec = async () => ({ stdout: SHA_T1 + '\n' })
  approvalScene.args.candidateCommit = SHA_A
  approvalScene.args.userTurn = { sessionId: 'session-main-1', seq: 1, at: NOW, text: '批准交付 main=github.com/acme-org/service#60 repo=github.com/acme-org/service candidate=' + SHA_A }
  const refused = await approveRepoDelivery(approvalScene.args).catch(error => error)
  assert.equal(refused.code, 'JOINT_EVIDENCE_REQUIRED')
  assert.match(refused.message, /J-pre-merge/)
  assert.equal(approvalScene.scene.authenticateCalls, 0)
  assert.equal(approvalScene.scene.prReads, 0)
  assert.equal(approvalScene.scene.mergeCalls, 0)

  const delivery = await deliveryScene({ trustedNow: planTrusted(['github.com/acme-org/service']) })
  delivery.args.jointSource = jointSource
  const blocked = await deliverApprovedRepo(delivery.args).catch(error => error)
  assert.equal(blocked.code, 'JOINT_EVIDENCE_REQUIRED')
  assert.equal(delivery.scene.authenticateCalls, 0)
  assert.equal(delivery.scene.mergeCalls, 0)
})

test('post-delivery joint pending does not block approval or delivery of an eligible repository', async () => {
  const { jointSource } = jointFor('post-delivery')
  const approvalScene = await deliveryScene({ trustedNow: planTrusted(['github.com/acme-org/service']), preapproved: false })
  approvalScene.args.jointSource = jointSource
  approvalScene.args.exec = async () => ({ stdout: SHA_T1 + '\n' })
  approvalScene.args.candidateCommit = SHA_A
  approvalScene.args.userTurn = { sessionId: 'session-main-1', seq: 1, at: NOW, text: '批准交付 main=github.com/acme-org/service#60 repo=github.com/acme-org/service candidate=' + SHA_A }
  const approved = await approveRepoDelivery(approvalScene.args)
  assert.equal(approved.record.approval.candidateCommit, SHA_A)
  assert.equal(approvalScene.scene.authenticateCalls, 1)

  const delivery = await deliveryScene({ trustedNow: planTrusted(['github.com/acme-org/service']) })
  delivery.args.jointSource = jointSource
  const passedGate = await deliverApprovedRepo(delivery.args)
  assert.equal(passedGate.reason, 'PR_STATE_UNKNOWN')
  assert.equal(delivery.scene.authenticateCalls, 1)
  assert.equal(delivery.scene.mergeCalls, 0)
})

test('settlement stays open for pending post-delivery evidence and closes only after current-candidate proof arrives', async () => {
  const { jointSource } = jointFor('post-delivery')
  const scene = await settleScene()
  scene.summary.closeSealAt = null
  scene.summary.closeWatermark = null
  scene.store.saveSummary(scene.summary)
  scene.settle = () => settleMainIssue({
    space: scene.space, intake: scene.intake, intakeStore: scene.intakeStore, candidateStore: scene.candidateStore, mainSettleStore: scene.store,
    mergeAdapter: scene.mergeAdapter, issueAdapter: scene.issueAdapter, jointSource,
  })
  const held = await scene.settle()
  assert.equal(held.settled, false)
  assert.equal(held.remainingReasons['github.com/acme-org/service'], 'joint-post-delivery-pending')
  assert.equal(scene.issue.closeCount, 0)

  jointSource.recordEvidence({
    spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60, jointId: 'J-post-delivery',
    repoKey: 'github.com/acme-org/service', command: 'node scripts/joint-post-check.mjs', exitCode: 0, commit: SHA_A,
    summary: 'actual post-delivery pass',
  })
  const settled = await scene.settle()
  assert.equal(settled.settled, true)
  assert.equal(scene.issue.closeCount, 1)
})

test('settlement refuses to close when pre-merge joint evidence is missing for a delivered candidate', async () => {
  const { jointSource } = jointFor('pre-merge')
  const scene = await settleScene()
  scene.summary.closeSealAt = null
  scene.summary.closeWatermark = null
  scene.store.saveSummary(scene.summary)
  const result = await settleMainIssue({
    space: scene.space, intake: scene.intake, intakeStore: scene.intakeStore, candidateStore: scene.candidateStore, mainSettleStore: scene.store,
    mergeAdapter: scene.mergeAdapter, issueAdapter: scene.issueAdapter, jointSource,
  })
  assert.equal(result.settled, false)
  assert.equal(result.remainingReasons['github.com/acme-org/service'], 'joint-pre-merge-pending')
  assert.equal(scene.issue.closeCount, 0)
})
