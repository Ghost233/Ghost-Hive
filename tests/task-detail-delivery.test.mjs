import test from 'node:test'
import assert from 'node:assert/strict'
import { buildTaskDetail } from '../plugin/dsh-ghost-hive/lib/task-detail.js'

const record = { spaceId: 'sp1', repoKey: 'github.com/acme-org/alpha', number: 103, key: 'github.com/acme-org/alpha#103', parentKey: 'github.com/acme-org/alpha#100', title: 't', url: 'u', issueState: 'OPEN' }
const base = { spaces: [], record, intakes: [record], executions: [{ issueKey: 'github.com/acme-org/alpha#103', sessionId: 's1', branch: 'b' }] }

test('task detail delivery projection stays null without connected stores (backward compatible)', () => {
  const d = buildTaskDetail(base)
  assert.deepEqual(d.delivery, { pr: null, tests: null, review: null })
  assert.equal(d.deliveryEvidence.finalPr, null)
  assert.equal(d.deliveryEvidence.review, null)
})

test('task detail connects exact integration/review/test/execution-PR/final-PR/main-delivery evidence of the same main issue', () => {
  const executionPrs = [{ id: 'epr-1', spaceId: 'sp1', issueKey: record.key, status: 'created', branch: 'issue/103', baseBranch: 'int', candidateCommit: 'c'.repeat(40), verification: { number: 1001, url: 'pr-url', headSha: 'c'.repeat(40) }, iterationId: 'it-1', reviewId: 'rv-1' }, { id: 'epr-other', spaceId: 'sp1', issueKey: record.key, status: 'created', branch: 'other' }]
  const reviews = [{ id: 'rv-1', spaceId: 'sp1', issueKey: record.key, status: 'passed', currentCandidate: { commit: 'c'.repeat(40) }, mergeAuthorized: false, rounds: [{ round: 1, verdict: 'pass', candidateCommit: 'c'.repeat(40), tests: [{ command: 'node --test x', exitCode: 0, summary: 'ok' }] }] }]
  const integrationMerges = [{ id: 'im-1', spaceId: 'sp1', issueKey: record.key, status: 'merged', executionPrId: 'epr-1', reviewId: 'rv-1', candidateCommit: 'c'.repeat(40), merge: { commit: 'm'.repeat(40) }, iterationId: 'it-1' }]
  const finalCandidates = [{ id: 'fc-1', spaceId: 'sp1', mainKey: 'github.com/acme-org/alpha', mainNumber: 100, repoKey: record.repoKey, status: 'prepared', complete: true, headCommit: 'h'.repeat(40), headBranch: 'fin', targetBranch: 'dev', iterationId: 'it-1', integrationBranch: 'int', pr: { number: 1004, url: 'final-url' }, sources: [{ issueKey: record.key, candidateCommit: 'c'.repeat(40) }] }, { id: 'fc-other-main', spaceId: 'sp1', mainKey: 'github.com/acme-org/alpha', mainNumber: 300, repoKey: record.repoKey, status: 'prepared', pr: { number: 9999 } }]
  const mainDeliveries = [{ id: 'md-1', spaceId: 'sp1', mainKey: 'github.com/acme-org/alpha', mainNumber: 100, repoKey: record.repoKey, status: 'delivered', approval: { candidateCommit: 'h'.repeat(40), targetBranch: 'dev' }, delivery: { headBefore: 'b0', headAfter: 'm'.repeat(40) }, mergeAuthorized: false }]
  const d = buildTaskDetail({ ...base, executionPrs, reviews, integrationMerges, finalCandidates, mainDeliveries })
  assert.equal(d.deliveryEvidence.executionPr.id, 'epr-1')
  assert.equal(d.deliveryEvidence.review.id, 'rv-1')
  assert.deepEqual(d.deliveryEvidence.review.lastRound.tests, [{ command: 'node --test x', exitCode: 0, summary: 'ok' }])
  assert.equal(d.deliveryEvidence.integration.mergeCommit, 'm'.repeat(40))
  assert.equal(d.deliveryEvidence.finalPr.number, 1004)
  assert.equal(d.deliveryEvidence.mainDelivery.headAfter, 'm'.repeat(40))
  assert.match(d.delivery.pr, /#1001/)
  assert.match(d.delivery.tests, /1\/1/)
  // A record of another main issue never leaks
  const other = buildTaskDetail({ ...base, record: { ...record, number: 200, parentKey: 'github.com/acme-org/alpha#200' }, executionPrs, reviews, integrationMerges, finalCandidates, mainDeliveries })
  assert.equal(other.deliveryEvidence.finalPr, null)
})


const SHA_1 = '1'.repeat(40)
const SHA_0 = '0'.repeat(40)
const SHA_OTHER = '9'.repeat(40)

function childRecord(overrides = {}) {
  return { ...record, ...overrides }
}

test('explicit merge reviewId/executionPrId missing their rows never fall back to another round of the same issue', () => {
  const child = childRecord()
  const executionPrs = [{ id: 'epr-old', spaceId: 'sp1', issueKey: child.key, status: 'created', branch: 'b-old', candidateCommit: SHA_0, reviewId: 'rv-old', verification: { number: 1010, headSha: SHA_0 } }]
  const reviews = [{ id: 'rv-old', spaceId: 'sp1', issueKey: child.key, status: 'passed', currentCandidate: { commit: SHA_0 }, rounds: [{ round: 1, verdict: 'pass', candidateCommit: SHA_0, tests: [{ command: 'npm test', exitCode: 0, summary: 'old' }] }] }]
  const integrationMerges = [{ id: 'im-strict', spaceId: 'sp1', issueKey: child.key, status: 'merged', executionPrId: 'epr-missing', reviewId: 'rv-missing', candidateCommit: SHA_1, merge: { commit: 'm'.repeat(40) } }]
  const finalCandidates = [{ id: 'fc-1', spaceId: 'sp1', mainKey: 'github.com/acme-org/alpha', mainNumber: 100, repoKey: child.repoKey, status: 'prepared', headCommit: 'h'.repeat(40), pr: { number: 1004 }, sources: [{ issueKey: record.key, candidateCommit: SHA_1 }] }]
  const d = buildTaskDetail({ ...base, record: child, executionPrs, reviews, integrationMerges, finalCandidates })
  assert.equal(d.deliveryEvidence.executionPr, null)
  assert.equal(d.deliveryEvidence.review, null)
  assert.equal(d.delivery.pr, null)
  assert.equal(d.delivery.review, null)
  assert.equal(d.delivery.tests, null)
  // The verified merge fact itself is still reported honestly on its own row, without claiming a PR row.
  assert.equal(d.deliveryEvidence.integration.mergeCommit, 'm'.repeat(40))
  assert.equal(d.deliveryEvidence.finalPr.number, 1004)
})

test('prepared final candidate on the same main/repo is linked only when sources contain this exact issue and candidate version', () => {
  const sibling = childRecord({ number: 104, key: 'github.com/acme-org/alpha#104' })
  const siblingPr = { id: 'epr-104', spaceId: 'sp1', issueKey: sibling.key, status: 'created', candidateCommit: SHA_OTHER, verification: { number: 1040, headSha: SHA_OTHER }, reviewId: 'rv-104' }
  const siblingRev = { id: 'rv-104', spaceId: 'sp1', issueKey: sibling.key, status: 'passed', currentCandidate: { commit: SHA_OTHER }, rounds: [{ round: 1, verdict: 'pass', candidateCommit: SHA_OTHER, tests: [{ command: 'node --test a', exitCode: 0, summary: 'ok' }] }] }
  const siblingMerge = { id: 'im-104', spaceId: 'sp1', issueKey: sibling.key, status: 'merged', executionPrId: 'epr-104', reviewId: 'rv-104', candidateCommit: SHA_OTHER, merge: { commit: 'n'.repeat(40) } }
  const baseArgs = { ...base, executionPrs: [siblingPr], reviews: [siblingRev], integrationMerges: [siblingMerge] }

  // Case A: sources omit this child issue entirely.
  const candMissingIssue = [{ id: 'fc-miss', spaceId: 'sp1', mainKey: 'github.com/acme-org/alpha', mainNumber: 100, repoKey: sibling.repoKey, status: 'prepared', headCommit: 'h'.repeat(40), pr: { number: 2004 }, sources: [{ issueKey: record.key, candidateCommit: SHA_1 }] }]
  const mainDeliveries = [{ id: 'md-1', spaceId: 'sp1', mainKey: 'github.com/acme-org/alpha', mainNumber: 100, repoKey: sibling.repoKey, status: 'delivered', approval: { candidateCommit: 'h'.repeat(40) }, delivery: { headAfter: 'z'.repeat(40) } }]
  const a = buildTaskDetail({ ...baseArgs, record: sibling, finalCandidates: candMissingIssue, mainDeliveries })
  assert.equal(a.deliveryEvidence.finalPr, null)
  assert.equal(a.deliveryEvidence.mainDelivery, null)
  assert.equal(a.delivery.pr.includes('2004'), false)
  // Own evidence still visible for this child.
  assert.equal(a.deliveryEvidence.executionPr.id, 'epr-104')
  assert.equal(a.deliveryEvidence.review.id, 'rv-104')

  // Case B: sources mention this issue, but with a stale/other candidateCommit version.
  const candWrongVersion = [{ ...candMissingIssue[0], id: 'fc-ver', sources: [{ issueKey: sibling.key, candidateCommit: SHA_1 }] }]
  const b = buildTaskDetail({ ...baseArgs, record: sibling, finalCandidates: candWrongVersion, mainDeliveries })
  assert.equal(b.deliveryEvidence.finalPr, null)
  assert.equal(b.deliveryEvidence.mainDelivery, null)

  // Case C: exact issue + exact candidate version -> linked, and sibling #103 with SHA_1 is not included by that source list.
  const candExact = [{ ...candMissingIssue[0], id: 'fc-exact', sources: [{ issueKey: sibling.key, candidateCommit: SHA_OTHER }] }]
  const c = buildTaskDetail({ ...baseArgs, record: sibling, finalCandidates: candExact, mainDeliveries })
  assert.equal(c.deliveryEvidence.finalPr.number, 2004)
  assert.equal(c.deliveryEvidence.mainDelivery.id, 'md-1')
  const siblingMiss = buildTaskDetail({ ...base, record, executionPrs: [], reviews: [], integrationMerges: [], finalCandidates: candExact, mainDeliveries })
  assert.equal(siblingMiss.deliveryEvidence.finalPr, null)
})

test('unmerged standalone task shows its own PR/review and never describes non-pass verdict or failed tests as passed', () => {
  const standalone = childRecord({ number: 105, key: 'github.com/acme-org/alpha#105' })
  const executionPrs = [{ id: 'epr-105', spaceId: 'sp1', issueKey: standalone.key, status: 'created', branch: 'issue/105', candidateCommit: SHA_1, reviewId: 'rv-105', verification: { number: 1088, url: 'pr105', headSha: SHA_1 } }]
  const mkReview = (verdict, tests) => [{ id: 'rv-105', spaceId: 'sp1', issueKey: standalone.key, status: verdict === 'pass' ? 'passed' : 'changes-requested', currentCandidate: { commit: SHA_1 }, rounds: [{ round: 1, verdict, candidateCommit: SHA_1, tests }] }]

  const rejected = buildTaskDetail({ ...base, record: standalone, executionPrs, reviews: mkReview('request-changes', [{ command: 'node --test', exitCode: 1, summary: 'failed' }]) })
  assert.equal(rejected.deliveryEvidence.executionPr.id, 'epr-105')
  assert.equal(rejected.deliveryEvidence.review.id, 'rv-105')
  assert.equal(rejected.deliveryEvidence.integration, null)
  assert.equal(rejected.deliveryEvidence.finalPr, null)
  assert.match(rejected.delivery.pr, /#1088/)
  assert.doesNotMatch(rejected.delivery.tests, /审查通过/)
  assert.doesNotMatch(rejected.delivery.tests, /1\/1/)
  assert.match(rejected.delivery.tests, /0\/1/)
  assert.match(rejected.delivery.tests, /request-changes/)

  const rejectedNoTests = buildTaskDetail({ ...base, record: standalone, executionPrs, reviews: mkReview('request-changes', []) })
  assert.doesNotMatch(rejectedNoTests.delivery.tests, /审查通过/)
  assert.match(rejectedNoTests.delivery.tests, /审查未通过（verdict=request-changes），本轮无测试条目记录/)

  const passNoTests = buildTaskDetail({ ...base, record: standalone, executionPrs, reviews: mkReview('pass', []) })
  assert.match(passNoTests.delivery.tests, /审查通过（verdict=pass），但本轮无测试条目记录/)

  // Non-zero test exit with pass verdict still must not claim all tests passed.
  const passFailTest = buildTaskDetail({ ...base, record: standalone, executionPrs, reviews: mkReview('pass', [{ command: 'npm test', exitCode: 2, summary: 'boom' }]) })
  assert.doesNotMatch(passFailTest.delivery.tests, /1\/1 通过/)
  assert.match(passFailTest.delivery.tests, /测试未全通过：0\/1/)
})

test('external close attribution matches this issue own target key and never splices another target or issue close event', () => {
  const ownKey = record.key
  const otherKey = 'github.com/acme-org/alpha#999'
  const rWithTwoTargets = childRecord({
    externalReview: {
      requestedKey: ownKey, decision: 'pause-verify', hiveCloseAcknowledged: false,
      targets: [
        { key: otherKey, close: { source: 'same-account-manual', eventId: '8888', receiptId: 'receipt-OTHER' } },
        { key: ownKey, close: { source: 'hive-receipt-mismatch', eventId: '1003', receiptId: 'receipt-OWN', summary: 'own mismatch' } },
      ],
    },
  })
  const d1 = buildTaskDetail({ ...base, record: rWithTwoTargets })
  assert.equal(d1.deliveryEvidence.closeAttribution.eventId, '1003')
  assert.equal(d1.deliveryEvidence.closeAttribution.receiptId, 'receipt-OWN')
  assert.equal(d1.deliveryEvidence.closeAttribution.source, 'hive-receipt-mismatch')

  // Only another issue target present -> never take targets[0] fields.
  const rOnlyOtherTarget = childRecord({
    externalReview: { requestedKey: ownKey, decision: 'pause-verify', targets: [{ key: otherKey, close: { source: 'same-account-manual', eventId: '8888', receiptId: 'receipt-OTHER' } }] },
  })
  const d2 = buildTaskDetail({ ...base, record: rOnlyOtherTarget })
  assert.equal(d2.deliveryEvidence.closeAttribution.source, null)
  assert.equal(d2.deliveryEvidence.closeAttribution.eventId, null)
  assert.equal(d2.deliveryEvidence.closeAttribution.receiptId, null)

  // externalReview requestedKey belongs to another issue -> closeAttribution is null, never shown on this task.
  const rOtherRequested = childRecord({
    externalReview: { requestedKey: otherKey, decision: 'continue', targets: [{ key: otherKey, close: { source: 'hive-receipt', eventId: '1004', receiptId: 'receipt-OTHER' } }] },
  })
  const d3 = buildTaskDetail({ ...base, record: rOtherRequested })
  assert.equal(d3.deliveryEvidence.closeAttribution, null)
})
