import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openJointSource, JointSourceError } from '../plugin/dsh-ghost-hive/lib/joint-source.js'

function tempSource() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-joint-'))
  return { root, agreementsFile: path.join(root, 'joint-agreements.json'), evidenceFile: path.join(root, 'joint-evidence.json') }
}

const MAIN = { spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 14 }
const A = 'github.com/acme-org/service'
const B = 'github.com/acme-org/billing'
const COMMIT_A = 'a'.repeat(40)
const COMMIT_B = 'b'.repeat(40)

test('registerAgreement persists one active scenario scoped to space and main', () => {
  const joint = openJointSource(tempSource())
  const agreement = joint.registerAgreement({ ...MAIN, jointId: 'J1', summary: '登录链路联调', repos: [A, B] })
  assert.equal(agreement.jointId, 'J1')
  assert.equal(agreement.active, true)
  assert.match(agreement.id, /^joint-agreement-/)
  assert.deepEqual(joint.listAgreements(MAIN).map(item => item.id), [agreement.id])
  assert.deepEqual(joint.listAgreements({ ...MAIN, mainNumber: 15 }), [])
  assert.deepEqual(joint.listAgreements({ ...MAIN, spaceId: 'space-2' }), [])
})

test('re-registering the same jointId updates in place and keeps the identity', () => {
  const joint = openJointSource(tempSource())
  const first = joint.registerAgreement({ ...MAIN, jointId: 'J1', summary: '旧说明', repos: [A] })
  const second = joint.registerAgreement({ ...MAIN, jointId: 'J1', summary: '新说明', repos: [A, B] })
  assert.equal(second.id, first.id)
  assert.equal(second.summary, '新说明')
  assert.deepEqual(second.repos, [A, B])
  assert.equal(joint.listAgreements(MAIN).length, 1)
})

test('evidence must bind a registered agreement of this round and a participating repository', () => {
  const joint = openJointSource(tempSource())
  assert.throws(() => joint.recordEvidence({ ...MAIN, jointId: 'J1', repoKey: A, command: 'npm test', exitCode: 0, commit: COMMIT_A }), error => error instanceof JointSourceError && error.code === 'AGREEMENT_NOT_FOUND')
  joint.registerAgreement({ ...MAIN, jointId: 'J1', summary: '联调', repos: [A] })
  assert.throws(() => joint.recordEvidence({ ...MAIN, jointId: 'J1', repoKey: B, command: 'npm test', exitCode: 0, commit: COMMIT_B }), error => error.code === 'REPO_NOT_IN_AGREEMENT')
  assert.throws(() => joint.recordEvidence({ ...MAIN, jointId: 'J1', repoKey: A, command: 'npm test', exitCode: 0, commit: 'abc' }), error => error.code === 'INVALID_EVIDENCE')
})

test('evidence is only visible under its own agreement id, space and main', () => {
  const joint = openJointSource(tempSource())
  const agreement = joint.registerAgreement({ ...MAIN, jointId: 'J1', summary: '联调', repos: [A] })
  const evidence = joint.recordEvidence({ ...MAIN, jointId: 'J1', repoKey: A, command: 'npm test', exitCode: 0, commit: COMMIT_A, summary: '通过' })
  assert.equal(evidence.agreementId, agreement.id)
  assert.deepEqual(joint.listEvidence({ ...MAIN, agreementId: agreement.id }).map(item => item.id), [evidence.id])
  assert.deepEqual(joint.listEvidence({ ...MAIN, agreementId: 'joint-agreement-other' }), [])
  assert.deepEqual(joint.listEvidence({ ...MAIN, mainNumber: 15, agreementId: agreement.id }), [])
  assert.deepEqual(joint.listEvidence({ ...MAIN, spaceId: 'space-2', agreementId: agreement.id }), [])
})

test('cancelling and re-registering mints a new identity that old evidence cannot satisfy', () => {
  const joint = openJointSource(tempSource())
  const first = joint.registerAgreement({ ...MAIN, jointId: 'J1', summary: '联调', repos: [A] })
  joint.recordEvidence({ ...MAIN, jointId: 'J1', repoKey: A, command: 'npm test', exitCode: 0, commit: COMMIT_A })
  joint.cancelAgreement({ ...MAIN, jointId: 'J1' })
  assert.deepEqual(joint.listAgreements(MAIN), [])
  const second = joint.registerAgreement({ ...MAIN, jointId: 'J1', summary: '联调', repos: [A] })
  assert.notEqual(second.id, first.id)
  assert.deepEqual(joint.listEvidence({ ...MAIN, agreementId: second.id }), [])
  assert.equal(joint.listEvidence({ ...MAIN, agreementId: first.id }).length, 1)
  assert.throws(() => joint.cancelAgreement({ ...MAIN, jointId: 'J2' }), error => error.code === 'AGREEMENT_NOT_FOUND')
})

test('explicit no-joint declaration is scoped to space and main and survives reopening', () => {
  const files = tempSource()
  const joint = openJointSource(files)
  assert.deepEqual(joint.listNoJointDeclarations(MAIN), [])
  assert.throws(() => joint.declareNoJoint({ ...MAIN, reason: '  ' }), error => error instanceof JointSourceError && error.code === 'INVALID_DECLARATION')
  const declaration = joint.declareNoJoint({ ...MAIN, reason: '本迭代无跨仓联调场景' })
  assert.match(declaration.id, /^joint-none-/)
  const again = joint.declareNoJoint({ ...MAIN, reason: '仍无跨仓联调' })
  assert.equal(again.id, declaration.id)
  assert.equal(again.reason, '仍无跨仓联调')
  assert.deepEqual(joint.listNoJointDeclarations({ ...MAIN, mainNumber: 15 }), [])
  assert.deepEqual(joint.listNoJointDeclarations({ ...MAIN, spaceId: 'space-2' }), [])
  assert.equal(openJointSource(files).listNoJointDeclarations(MAIN)[0].id, declaration.id)
})

test('agreements and evidence survive reopening the ledgers', () => {
  const files = tempSource()
  const agreement = openJointSource(files).registerAgreement({ ...MAIN, jointId: 'J1', summary: '联调', repos: [A] })
  openJointSource(files).recordEvidence({ ...MAIN, jointId: 'J1', repoKey: A, command: 'npm test', exitCode: 0, commit: COMMIT_A })
  const reopened = openJointSource(files)
  assert.deepEqual(reopened.listAgreements(MAIN).map(item => item.id), [agreement.id])
  assert.equal(reopened.listEvidence({ ...MAIN, agreementId: agreement.id }).length, 1)
})
