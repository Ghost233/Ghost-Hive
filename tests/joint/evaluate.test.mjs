import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { JointSourceError, openJointSource } from '../../plugin/dsh-ghost-hive/lib/joint-source.js'
import {
  assessJointForSettlement, evaluateJointCoverage, jointDeliveryBlocker, jointHasUnknownApplicability, jointRepoView,
} from '../../plugin/dsh-ghost-hive/lib/joint/evaluate.js'

const A = 'github.com/acme-org/service'
const B = 'github.com/acme-org/billing'
const MAIN = { spaceId: 'space-1', mainKey: A, mainNumber: 60 }
const A1 = 'a'.repeat(40)
const A_OLD = '1'.repeat(40)
const B1 = 'b'.repeat(40)
const B_OLD = '2'.repeat(40)

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-joint-eval-'))
  const jointSource = openJointSource({
    agreementsFile: path.join(root, 'joint-agreements.json'),
    evidenceFile: path.join(root, 'joint-evidence.json'),
  })
  return { root, jointSource }
}

function candidates(overrides = []) {
  return {
    list: () => [
      { id: 'cand-a', ...MAIN, repoKey: A, status: 'prepared', headCommit: A1 },
      { id: 'cand-b', ...MAIN, repoKey: B, status: 'prepared', headCommit: B1 },
      ...overrides,
    ],
  }
}

function evidence(jointSource, jointId, repoKey, commit, exitCode = 0) {
  return jointSource.recordEvidence({
    ...MAIN, jointId, repoKey, command: 'node scripts/check-' + repoKey.split('/').pop() + '.mjs',
    exitCode, commit, summary: exitCode === 0 ? 'actual result passed' : 'actual result failed',
  })
}

test('pre-merge joint requires every repository evidence at its own current candidate, never another version', async () => {
  const { root, jointSource } = fixture()
  try {
    jointSource.registerAgreement({ ...MAIN, jointId: 'J1', summary: 'checkout flow', repos: [A, B], phase: 'pre-merge' })
    evidence(jointSource, 'J1', A, A1)
    const missingB = await evaluateJointCoverage({
      jointSource, candidateStore: candidates(), ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: new Set([A, B]),
    })
    assert.equal(missingB.complete, false)
    assert.equal(missingB.expectations[0].repoEvidence[1].status, 'missing')
    assert.match(jointDeliveryBlocker(missingB), /billing/)
    const C = 'github.com/acme-org/console'
    assert.throws(() => evidence(jointSource, 'J1', C, A1), error => error instanceof JointSourceError && error.code === 'REPO_NOT_IN_AGREEMENT')
    evidence(jointSource, 'J1', B, B_OLD)
    const atA = await evaluateJointCoverage({
      jointSource, candidateStore: candidates(), ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: new Set([A, B]),
    })
    assert.equal(atA.complete, false)
    assert.equal(atA.preMergeComplete, false)
    assert.equal(atA.allVerified, false)
    assert.equal(atA.expectations[0].verified, false)
    assert.deepEqual(atA.expectations[0].repoEvidence.map(item => [item.repoKey, item.status, item.expectedCommit]), [
      [A, 'verified', A1],
      [B, 'mismatch', B1],
    ])
    assert.equal(atA.expectations[0].repoEvidence[1].evidenceCommit, B_OLD)
    assert.equal(jointHasUnknownApplicability(atA), false)
    assert.match(jointDeliveryBlocker(atA), /J1.*B|billing/)

    const failed = await evaluateJointCoverage({
      jointSource, candidateStore: candidates(), ...MAIN, repoKey: B, headCommit: B1, planRepoKeys: new Set([A, B]),
    })
    assert.equal(failed.complete, false)
    assert.equal(failed.expectations[0].repoEvidence[1].status, 'mismatch')

    evidence(jointSource, 'J1', B, B1, 1)
    const red = await evaluateJointCoverage({
      jointSource, candidateStore: candidates(), ...MAIN, repoKey: B, headCommit: B1, planRepoKeys: new Set([A, B]),
    })
    assert.equal(red.complete, false)
    assert.equal(red.expectations[0].repoEvidence[1].status, 'failed')
    assert.equal(red.expectations[0].repoEvidence[1].exitCode, 1)

    evidence(jointSource, 'J1', B, B1, 0)
    const green = await evaluateJointCoverage({
      jointSource, candidateStore: candidates(), ...MAIN, repoKey: B, headCommit: B1, planRepoKeys: new Set([A, B]),
    })
    assert.equal(green.complete, true)
    assert.equal(green.preMergeComplete, true)
    assert.equal(green.postDeliveryComplete, true)
    assert.equal(green.allVerified, true)
    assert.equal(green.expectations[0].verified, true)
    assert.equal(green.expectations[0].boundCommit, B1)
    assert.equal(green.expectations[0].repoEvidence[0].evidenceCommit, A1)
    assert.equal(green.expectations[0].repoEvidence[1].evidenceCommit, B1)
    assert.equal(jointDeliveryBlocker(green), null)

    // A moved candidate keeps history but never counts old-version evidence; the compact view follows the new pin.
    const moved = await evaluateJointCoverage({
      jointSource, candidateStore: candidates(), ...MAIN, repoKey: A, headCommit: A_OLD,
      planRepoKeys: new Set([A, B]), expectedCommits: { [A]: A_OLD, [B]: B1 },
    })
    assert.equal(moved.complete, false)
    assert.equal(moved.expectations[0].repoEvidence[0].status, 'mismatch')
    assert.match(jointDeliveryBlocker(moved), /本仓证据绑定/)
    const view = jointRepoView(moved, A)
    assert.equal(view.applicable.length, 1)
    assert.equal(view.applicable[0].candidateCommit, A_OLD)
    assert.equal(view.applicable[0].verified, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('post-delivery joint never blocks an eligible repository from delivering first, but keeps settlement open until verified', async () => {
  const { root, jointSource } = fixture()
  try {
    jointSource.registerAgreement({ ...MAIN, jointId: 'J2', summary: 'after-delivery smoke', repos: [A, B], phase: 'post-delivery' })
    evidence(jointSource, 'J2', A, A1)
    evidence(jointSource, 'J2', B, B_OLD)
    const delivery = await evaluateJointCoverage({
      jointSource, candidateStore: candidates(), ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: new Set([A, B]),
    })
    assert.equal(delivery.complete, true)
    assert.equal(delivery.preMergeComplete, true)
    assert.equal(delivery.postDeliveryComplete, false)
    assert.equal(delivery.allVerified, false)
    assert.equal(jointDeliveryBlocker(delivery), null)
    assert.equal(jointHasUnknownApplicability(delivery), false)

    // A plan repo with no delivered/pinned commit yet is not a settlement blocker.
    const onlyA = await assessJointForSettlement({
      jointSource, ...MAIN, planRepoKeys: new Set([A, B]), expectedCommits: new Map([[A, A1]]),
    })
    assert.deepEqual([...onlyA.reasons.entries()], [[A, 'joint-post-delivery-pending']])

    const committed = new Map([[A, A1], [B, B1]])
    const held = await assessJointForSettlement({
      jointSource, ...MAIN, planRepoKeys: new Set([A, B]), expectedCommits: committed,
    })
    assert.equal(held.joint.allVerified, false)
    assert.equal(held.joint.complete, true)
    assert.deepEqual([...held.reasons.entries()].sort(), [
      [B, 'joint-post-delivery-pending'],
      [A, 'joint-post-delivery-pending'],
    ])

    evidence(jointSource, 'J2', B, B1)
    const settled = await assessJointForSettlement({
      jointSource, ...MAIN, planRepoKeys: new Set([A, B]), expectedCommits: committed,
    })
    assert.equal(settled.joint.allVerified, true)
    assert.equal(settled.reasons.size, 0)

    // Another version's result is kept as history but never satisfies the currently pinned candidate.
    const moved = await assessJointForSettlement({
      jointSource, ...MAIN, planRepoKeys: new Set([A, B]), expectedCommits: new Map([[A, A1], [B, 'c'.repeat(40)]]),
    })
    assert.equal(moved.joint.allVerified, false)
    assert.deepEqual([...moved.reasons.entries()].sort(), [
      [B, 'joint-post-delivery-pending'],
      [A, 'joint-post-delivery-pending'],
    ])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('unknown joint applicability is never defaulted to pass even with matching evidence; clarifying the phase unblocks it', async () => {
  const { root, jointSource } = fixture()
  try {
    assert.throws(() => jointSource.registerAgreement({ ...MAIN, jointId: 'J0', repos: [A], phase: 'during-merge' }), error => error?.code === 'INVALID_PHASE')
    jointSource.registerAgreement({ ...MAIN, jointId: 'J3', summary: 'unclarified', repos: [A, B], phase: 'unknown' })
    evidence(jointSource, 'J3', A, A1)
    evidence(jointSource, 'J3', B, B1)
    for (const [repoKey, headCommit] of [[A, A1], [B, B1]]) {
      const joint = await evaluateJointCoverage({
        jointSource, candidateStore: candidates(), ...MAIN, repoKey, headCommit, planRepoKeys: new Set([A, B]),
      })
      assert.equal(joint.complete, false)
      assert.equal(joint.allVerified, false)
      assert.equal(joint.expectations[0].verified, false)
      assert.equal(joint.expectations[0].phase, 'unknown')
      assert.equal(jointHasUnknownApplicability(joint), true)
      assert.match(jointDeliveryBlocker(joint), /适用性未知|先核实/)
    }
    const settlement = await assessJointForSettlement({
      jointSource, ...MAIN, planRepoKeys: new Set([A, B]), expectedCommits: new Map([[A, A1], [B, B1]]),
    })
    assert.deepEqual([...settlement.reasons.entries()].sort(), [
      [B, 'joint-applicability-unknown'],
      [A, 'joint-applicability-unknown'],
    ].sort())

    const clarified = jointSource.registerAgreement({ ...MAIN, jointId: 'J3', summary: 'now pre-merge', repos: [A, B], phase: 'pre-merge' })
    assert.equal(clarified.jointId, 'J3')
    const unblocked = await evaluateJointCoverage({
      jointSource, candidateStore: candidates(), ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: new Set([A, B]),
    })
    assert.equal(unblocked.complete, true)
    assert.equal(unblocked.allVerified, true)

    // Cancelling and re-registering mints a new agreement id: old evidence cannot satisfy it.
    jointSource.cancelAgreement({ ...MAIN, jointId: 'J3' })
    const restated = jointSource.registerAgreement({ ...MAIN, jointId: 'J3', summary: 'clarified again', repos: [A, B], phase: 'pre-merge' })
    assert.notEqual(restated.id, clarified.id)
    const missingAfter = await evaluateJointCoverage({
      jointSource, candidateStore: candidates(), ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: new Set([A, B]),
    })
    assert.equal(missingAfter.complete, false)
    assert.equal(missingAfter.expectations[0].repoEvidence[0].status, 'missing')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('multi-repository plan without an agreement or explicit no-joint declaration stays unknown; declaration clears it', async () => {
  const { root, jointSource } = fixture()
  try {
    const undeclared = await evaluateJointCoverage({
      jointSource, candidateStore: candidates(), ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: new Set([A, B]),
    })
    assert.equal(undeclared.complete, false)
    assert.equal(undeclared.unknown, true)
    assert.equal(jointHasUnknownApplicability(undeclared), true)
    const settlement = await assessJointForSettlement({
      jointSource, ...MAIN, planRepoKeys: new Set([A, B]), expectedCommits: new Map([[A, A1], [B, B1]]),
    })
    assert.deepEqual([...settlement.reasons.entries()].sort(), [
      [B, 'joint-applicability-unknown'],
      [A, 'joint-applicability-unknown'],
    ].sort())

    // A single-repository plan needs no joint declaration.
    const single = await evaluateJointCoverage({
      jointSource, candidateStore: candidates(), ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: new Set([A]),
    })
    assert.equal(single.complete, true)
    assert.equal(single.allVerified, true)

    jointSource.declareNoJoint({ ...MAIN, reason: 'none of the repositories interact this round' })
    const declared = await evaluateJointCoverage({
      jointSource, candidateStore: candidates(), ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: new Set([A, B]),
    })
    assert.equal(declared.complete, true)
    assert.equal(declared.unknown, false)

    // A later real agreement takes precedence over an old declaration.
    jointSource.registerAgreement({ ...MAIN, jointId: 'J1', summary: 'actual joint emerges', repos: [A], phase: 'pre-merge' })
    const overridden = await evaluateJointCoverage({
      jointSource, candidateStore: candidates(), ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: new Set([A, B]),
    })
    assert.equal(overridden.complete, false)
    assert.equal(overridden.expectations[0].repoEvidence[0].status, 'missing')

    const missingSource = await evaluateJointCoverage({ jointSource: null, ...MAIN, repoKey: A, planRepoKeys: new Set([A, B]) })
    assert.equal(missingSource.complete, false)
    assert.equal(missingSource.unknown, true)
    assert.equal(jointHasUnknownApplicability(missingSource), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('pinned candidate lookup is isolated by main identity as well as space and repository', async () => {
  const { root, jointSource } = fixture()
  try {
    jointSource.registerAgreement({ ...MAIN, jointId: 'J4', summary: 'main scoped', repos: [A, B], phase: 'pre-merge' })
    evidence(jointSource, 'J4', B, B1)
    const foreign = { id: 'foreign', spaceId: 'space-1', mainKey: 'github.com/acme-org/other#60', mainNumber: 60, repoKey: A, status: 'prepared', headCommit: A_OLD }
    const joint = await evaluateJointCoverage({
      jointSource, candidateStore: candidates([foreign]), ...MAIN, repoKey: B, headCommit: B1, planRepoKeys: new Set([A, B]),
    })
    assert.equal(joint.complete, false)
    assert.equal(joint.expectations[0].repoEvidence[0].expectedCommit, A1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('an unrelated repository pre-merge agreement never blocks repo A, while settlement still checks all repos and phases', async () => {
  const { root, jointSource } = fixture()
  try {
    const C = 'github.com/acme-org/console'
    const C1 = 'c'.repeat(40)
    const plan = new Set([A, B, C])
    const expectedCommits = { [A]: A1, [B]: B1, [C]: C1 }
    jointSource.registerAgreement({ ...MAIN, jointId: 'J_AB_POST', summary: 'A+B after delivery', repos: [A, B], phase: 'post-delivery' })
    jointSource.registerAgreement({ ...MAIN, jointId: 'J_BC_PRE', summary: 'B+C before merge', repos: [B, C], phase: 'pre-merge' })

    const atA = await evaluateJointCoverage({ jointSource, ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: plan, expectedCommits })
    assert.equal(atA.complete, true)
    assert.equal(atA.preMergeComplete, true)
    assert.equal(atA.postDeliveryComplete, false)
    assert.equal(atA.allVerified, false)
    assert.equal(jointDeliveryBlocker(atA), null)
    assert.equal(atA.expectations.find(item => item.id === 'J_BC_PRE').verified, false)
    assert.equal(jointHasUnknownApplicability(atA), false)

    const atC = await evaluateJointCoverage({ jointSource, ...MAIN, repoKey: C, headCommit: C1, planRepoKeys: plan, expectedCommits })
    assert.equal(atC.complete, false)
    assert.match(jointDeliveryBlocker(atC), /J_BC_PRE/)

    const atB = await evaluateJointCoverage({ jointSource, ...MAIN, repoKey: B, headCommit: B1, planRepoKeys: plan, expectedCommits })
    assert.equal(atB.complete, false)
    assert.match(jointDeliveryBlocker(atB), /J_BC_PRE/)
    assert.doesNotMatch(jointDeliveryBlocker(atB), /J_AB_POST/)

    const settlement = await assessJointForSettlement({ jointSource, ...MAIN, planRepoKeys: plan, expectedCommits })
    assert.equal(settlement.joint.preMergeComplete, false)
    assert.equal(settlement.joint.allVerified, false)
    assert.equal(settlement.reasons.get(C), 'joint-pre-merge-pending')
    assert.equal(settlement.reasons.get(A), 'joint-post-delivery-pending')
    assert.ok(settlement.reasons.has(B))
    assert.equal(settlement.reasons.size, 3)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('out-of-scope agreements are held for verification instead of being silently ignored', async () => {
  const { root, jointSource } = fixture()
  try {
    const C = 'github.com/acme-org/console'
    jointSource.registerAgreement({ ...MAIN, jointId: 'J1', summary: 'contains an out-of-plan repo', repos: [A, C], phase: 'pre-merge' })
    evidence(jointSource, 'J1', A, A1)
    evidence(jointSource, 'J1', C, 'c'.repeat(40))
    const evaluated = await evaluateJointCoverage({
      jointSource, ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: new Set([A, B]),
      expectedCommits: { [A]: A1, [B]: B1 },
    })
    assert.equal(evaluated.complete, false)
    assert.equal(evaluated.expectations[0].covered, false)
    assert.equal(evaluated.expectations[0].repoEvidence[0].status, 'out-of-scope')
    assert.equal(jointHasUnknownApplicability(evaluated), true)
    assert.match(jointDeliveryBlocker(evaluated), /超出 #19 可信计划/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
