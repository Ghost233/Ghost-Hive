import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeScene, recoverWorkRecordsAutomatically, enableMultiRepo, inputFor, REF, submit, read, submitReceipt, submitAnomaly, executeRecordWork, readWorkRecords } from './helpers.mjs'
import { deriveActionReceipt } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'

const COMMIT = 'b'.repeat(40)
const BASE = {
  summary: '角色按职责记录决定与依据。',
  tradeoffs: ['保留主机绑定角色，不接受模型自报角色。'],
  verification: [{ command: 'node scripts/run-work-record-check.mjs', exitCode: 0, passed: true, result: '通过' }],
  evidence: [{ label: '依据', url: 'https://github.com/acme/example/issues/1#issuecomment-900' }],
}

function managerInput(overrides = {}) {
  return { reference: REF.key, role: 'manager', kind: 'handoff', title: '分配决定：保留原执行者并固定候选', ...BASE, ...overrides }
}
function ownerInput(overrides = {}) {
  return { reference: REF.key, role: 'owner', kind: 'handoff', title: '负责人安排：拆分集成与验收', ...BASE, ...overrides }
}
function reviewerInput(overrides = {}) {
  return { reference: REF.key, role: 'reviewer', kind: 'review', title: '初审结论：通过并保留全部依据', summary: '六轴核对通过，未发现漏项；依据见审查轮次与测试。', verification: [{ command: 'node --test tests/review.test.mjs', exitCode: 0, passed: true, result: '六轴通过' }], evidence: [{ label: '审查记录', url: 'https://github.com/acme/example/pull/7#discussion_r1' }], ...overrides }
}
function arbiterInput(overrides = {}) {
  return { reference: REF.key, role: 'arbiter', kind: 'arbitration', title: '仲裁结论：漏修退回原执行者', summary: '依据审查轮次与证据判定漏修，退回原执行者补交。', evidence: [{ label: '仲裁依据', url: 'https://github.com/acme/example/pull/7#issuecomment-901' }], ...overrides }
}

test('审查者首次提交前读回提示前置条件，不授予读写权限或暴露其他工单', async () => {
  const scene = makeScene()
  try {
    const review = { id: 'review-1', spaceId: 'space-1', repoKey: 'github.com/acme/example', number: 1,
      reviewer: { sessionId: 'reviewer-1' }, status: 'in-review', rounds: [] }
    scene.reviews.push(review)
    const reviewer = scene.agent('reviewer-1')
    await assert.rejects(read(scene.deps, reviewer), err => err.code === 'WORK_RECORD_ACCESS_DENIED' && /hive_submit_review_round.*hive_read_work_records/.test(err.message))
    await assert.rejects(submit(scene.deps, reviewerInput(), reviewer), err => err.code === 'WORK_RECORD_ROLE_MISMATCH')
    const denied = err => err.code === 'WORK_RECORD_ACCESS_DENIED' && !err.message.includes('hive_submit_review_round')
    await assert.rejects(read(scene.deps, reviewer, 'acme/example#2'), denied)
    await assert.rejects(read(scene.deps, scene.agent('bystander-1')), denied)
    review.status = 'passed'
    await assert.rejects(read(scene.deps, reviewer), denied)
    assert.equal(scene.gh.calls.length, 0)
    review.rounds.push({ round: 1, reviewerSessionId: 'reviewer-1', candidateCommit: COMMIT, verdict: 'pass' })
    assert.ok(Array.isArray((await read(scene.deps, reviewer)).records))
    assert.equal(scene.gh.writes, 0)
  } finally { scene.cleanup() }
})

test('角色身份由宿主绑定：主管、负责人、执行者、审查者、仲裁者各归其位，冒名与越职被拒绝', async () => {
  const scene = makeScene()
  try {
    // Before any submitted round a reviewer session has no bound duty.
    const beforeReview = { reference: REF.key, ...reviewerInput() }
    await assert.rejects(submit(scene.deps, beforeReview, scene.agent('reviewer-1')), error => error.code === 'WORK_RECORD_ROLE_MISMATCH')
    scene.reviews.push({ id: 'review-1', spaceId: 'space-1', repoKey: 'github.com/acme/example', number: 1, reviewer: { sessionId: 'reviewer-1' }, rounds: [{ round: 1, reviewerSessionId: 'reviewer-1', candidateCommit: COMMIT, verdict: 'pass' }] })
    scene.adjudications.push({ id: 'adjudication-1', spaceId: 'space-1', repoKey: 'github.com/acme/example', number: 1, reviewId: 'review-1', adjudicator: { sessionId: 'arbiter-1' }, status: 'returned', conclusion: 'missed-fix' })

    const mgr = await submit(scene.deps, managerInput(), scene.agent('main-1'))
    assert.equal(mgr.status, 'verified')
    assert.equal(mgr.role, 'manager')
    assert.equal(mgr.node, 'allocation')
    assert.equal(mgr.record.source.binding.type, 'manager')
    assert.equal(mgr.effects.grantsPermission, false)
    assert.equal(mgr.effects.redispatches, false)

    const owner = await submit(scene.deps, ownerInput(), scene.agent('owner-1'))
    assert.equal(owner.status, 'verified')
    assert.equal(owner.role, 'owner')
    assert.equal(owner.node, 'allocation')
    assert.equal(owner.record.source.binding.type, 'owner')

    const exec = await submit(scene.deps, inputFor(REF), scene.agent('exec-1'))
    assert.equal(exec.status, 'verified')
    assert.equal(exec.role, 'execution')
    assert.equal(exec.node, 'execution')

    const review = await submit(scene.deps, reviewerInput(), scene.agent('reviewer-1'))
    assert.equal(review.status, 'verified')
    assert.equal(review.role, 'reviewer')
    assert.equal(review.node, 'review')
    assert.equal(review.record.source.binding.type, 'review')
    assert.equal(review.record.source.binding.reviewId, 'review-1')
    assert.equal(review.record.source.binding.round, 1)
    assert.equal(review.record.source.binding.verdict, 'pass')

    const arbiter = await submit(scene.deps, arbiterInput(), scene.agent('arbiter-1'))
    assert.equal(arbiter.status, 'verified')
    assert.equal(arbiter.role, 'arbiter')
    assert.equal(arbiter.node, 'review')
    assert.equal(arbiter.record.source.binding.type, 'arbitration')
    assert.equal(arbiter.record.source.binding.conclusion, 'missed-fix')

    // Wrong explicit role, wrong node, out-of-duty kind, mismatched review id.
    await assert.rejects(submit(scene.deps, reviewerInput(), scene.agent('exec-1')), error => error.code === 'WORK_RECORD_ROLE_MISMATCH')
    await assert.rejects(submit(scene.deps, managerInput({ kind: 'review' }), scene.agent('main-1')), error => error.code === 'WORK_RECORD_ROLE_DUTY')
    await assert.rejects(submit(scene.deps, reviewerInput({ kind: 'milestone' }), scene.agent('reviewer-1')), error => error.code === 'WORK_RECORD_ROLE_DUTY')
    await assert.rejects(submit(scene.deps, managerInput({ node: 'review' }), scene.agent('main-1')), error => error.code === 'WORK_RECORD_ROLE_DUTY')
    await assert.rejects(submit(scene.deps, reviewerInput({ reviewId: 'someone-else' }), scene.agent('reviewer-1')), error => error.code === 'WORK_RECORD_ROLE_MISMATCH')
    await assert.rejects(submit(scene.deps, { reference: REF.key, role: 'supervisor', kind: 'anomaly', title: '自我介绍监督者', summary: '不应通过', verification: [{ command: 'x', exitCode: 0, passed: true, result: 'ok' }], evidence: BASE.evidence }, scene.agent('main-1')), error => error.code === 'WORK_RECORD_ROLE_ATTESTATION_REQUIRED')
    await assert.rejects(submit(scene.deps, managerInput({ evidence: [] }), scene.agent('main-1')), error => error.code === 'INCOMPLETE_WORK_RECORD')
    await assert.rejects(submit(scene.deps, reviewerInput({ evidence: [] }), scene.agent('reviewer-1')), error => error.code === 'INCOMPLETE_WORK_RECORD')

    // Wrong issue scope: another managed issue does not inherit this review/adjudication binding.
    await assert.rejects(submit(scene.deps, { ...reviewerInput({ reference: undefined }), reference: 'acme/example#2' }, scene.agent('reviewer-1')), error => error.code === 'WORK_RECORD_ROLE_MISMATCH')
    assert.equal(scene.gh.writes, 5)
  } finally { scene.cleanup() }
})

test('读回从分配、审查和交付节点给出角色来源与依据，关键取舍、修复和验证不丢失', async () => {
  const scene = makeScene()
  try {
    scene.reviews.push({ id: 'review-1', spaceId: 'space-1', repoKey: 'github.com/acme/example', number: 1, reviewer: { sessionId: 'reviewer-1' }, rounds: [{ round: 1, reviewerSessionId: 'reviewer-1', candidateCommit: COMMIT, verdict: 'pass' }] })
    await submit(scene.deps, managerInput(), scene.agent('main-1'))
    await submit(scene.deps, ownerInput({ kind: 'verification', node: 'delivery', title: '验收确认：集成候选与证据齐备', summary: '负责人验收通过，交付节点读回对应依据。' }), scene.agent('owner-1'))
    await submit(scene.deps, inputFor(REF, { title: '执行者：修复并复验', summary: '修复评论核对缺口并补足取舍、版本与测试。', tradeoffs: ['保留缺失回执待核实，不自动重复写入。', '证据必须与评论地址、作者和正文一致。'] }), scene.agent('exec-1'))
    await submit(scene.deps, reviewerInput(), scene.agent('reviewer-1'))

    const back = await read(scene.deps, scene.agent('main-1'))
    assert.equal(back.nodes.allocation.length, 1)
    assert.equal(back.nodes.review.length, 1)
    assert.equal(back.nodes.delivery.length, 1)
    assert.equal(back.nodes.execution.length, 1)
    assert.equal(back.effects.grantsPermission, false)
    assert.equal(back.effects.redispatches, false)
    const review = back.nodes.review[0]
    assert.equal(review.role, 'reviewer')
    assert.equal(review.source.binding.reviewId, 'review-1')
    assert.equal(review.basis.evidence[0].label, '审查记录')
    assert.equal(review.basis.verification[0].passed, true)
    const delivery = back.nodes.delivery[0]
    assert.equal(delivery.role, 'owner')
    assert.equal(delivery.source.binding.type, 'owner')
    assert.equal(delivery.basis.evidence[0].url, 'https://github.com/acme/example/issues/1')
    const execution = back.nodes.execution[0]
    assert.equal(execution.role, 'execution')
    assert.equal(execution.basis.tradeoffs.length, 2)
    assert.equal(execution.basis.verification[0].exitCode, 0)
    assert.equal(execution.version.commit, 'a'.repeat(40))
    const allocation = back.nodes.allocation[0]
    assert.equal(allocation.role, 'manager')
    assert.equal(allocation.source.binding.type, 'manager')
    assert.match(back.records.find(item => item.role === 'reviewer').markdown, /\*\*留档来源\*\*：审查者 · 审查 · 审查 review-1 第 1 轮/)
    assert.equal(scene.gh.writes, 4)
  } finally { scene.cleanup() }
})

test('监督与诊断只记录宿主核实的重大异常；日常进展、未核实与冒名记录不写入', async () => {
  const scene = makeScene()
  try {
    // Model-facing submission cannot self-attest as supervisor/diagnostician.
    await assert.rejects(submit(scene.deps, { reference: REF.key, role: 'diagnostician', kind: 'anomaly', title: '日常巡检', summary: '一切正常', verification: [{ command: 'x', exitCode: 0, passed: true, result: 'ok' }], evidence: BASE.evidence }, scene.agent('main-1')), error => error.code === 'WORK_RECORD_ROLE_ATTESTATION_REQUIRED')
    // Host attestation must be verified, important and match the source role.
    const baseAnomaly = { reference: REF.key, title: '核实异常：监督发现回执长期未确认', summary: '连续只读核对确认同一评论回执缺失且无法自动恢复，需要人工处理。', verification: [{ command: 'node scripts/run-supervisor-check.mjs', exitCode: 0, passed: true, result: '已复现并核实异常' }], evidence: [{ label: '监督现场', url: 'https://github.com/acme/example/issues/1#issuecomment-902' }] }
    await assert.rejects(submitAnomaly(scene.deps, { ...baseAnomaly, role: 'supervisor', attestation: { role: 'supervisor', source: 'supervision', id: 'sup-1', verified: false, important: true, verifiedAt: '2026-12-25T10:00:00Z' } }), error => error.code === 'WORK_RECORD_ANOMALY_UNVERIFIED')
    await assert.rejects(submitAnomaly(scene.deps, { ...baseAnomaly, role: 'supervisor', attestation: { role: 'supervisor', source: 'supervision', id: 'sup-1', verified: true, important: false, verifiedAt: '2026-12-25T10:00:00Z' } }), error => error.code === 'WORK_RECORD_ANOMALY_UNVERIFIED')
    await assert.rejects(submitAnomaly(scene.deps, { ...baseAnomaly, role: 'diagnostician', attestation: { role: 'diagnostician', source: 'supervision', id: 'sup-1', verified: true, important: true, verifiedAt: '2026-12-25T10:00:00Z' } }), error => error.code === 'WORK_RECORD_ROLE_ATTESTATION_REQUIRED')
    await assert.rejects(submitAnomaly(scene.deps, { ...baseAnomaly, role: 'supervisor', verification: [{ command: 'x', exitCode: 1, passed: false, result: '未通过' }], attestation: { role: 'supervisor', source: 'supervision', id: 'sup-1', verified: true, important: true, verifiedAt: '2026-12-25T10:00:00Z' } }), error => error.code === 'WORK_RECORD_ANOMALY_UNVERIFIED')
    assert.equal(scene.gh.writes, 0)
    const sup = await submitAnomaly(scene.deps, { ...baseAnomaly, role: 'supervisor', attestation: { role: 'supervisor', source: 'supervision', id: 'sup-1', verified: true, important: true, verifiedAt: '2026-12-25T10:00:00Z' } })
    assert.equal(sup.status, 'verified')
    assert.equal(sup.role, 'supervisor')
    assert.equal(sup.node, 'oversight')
    assert.equal(sup.record.kind, 'anomaly')
    assert.equal(sup.record.source.binding.type, 'anomaly')
    assert.equal(sup.record.source.binding.source, 'supervision')
    const diag = await submitAnomaly(scene.deps, { ...baseAnomaly, title: '核实异常：诊断确认容量快照长期不可用', role: 'diagnostician', attestation: { role: 'diagnostician', source: 'diagnostics', id: 'diag-1', verified: true, important: true, verifiedAt: '2026-12-25T10:05:00Z' } })
    assert.equal(diag.status, 'verified')
    assert.equal(diag.role, 'diagnostician')
    assert.equal(diag.node, 'oversight')
    const back = await read(scene.deps, scene.agent('main-1'))
    assert.equal(back.nodes.oversight.length, 2)
    assert.deepEqual(back.nodes.oversight.map(item => item.source.binding.source).sort(), ['diagnostics', 'supervision'])
    assert.equal(back.nodes.allocation.length, 0)
    assert.equal(scene.gh.writes, 2)
  } finally { scene.cleanup() }
})

test('重复留档不产生重复日志；评论不授予权限、不改需求、不重新派单', async () => {
  const scene = makeScene()
  try {
    const intakeBefore = JSON.stringify(scene.intakes)
    const executionBefore = JSON.stringify([...scene.executions])
    const first = await submit(scene.deps, managerInput(), scene.agent('main-1'))
    const second = await submit(scene.deps, managerInput(), scene.agent('main-1'))
    assert.equal(first.wrote, true)
    assert.equal(second.wrote, false)
    assert.equal(second.reused, true)
    assert.equal(second.workKey, first.workKey)
    const injected = await submit(scene.deps, { ...managerInput(), authorize: true, dispatch: true, requeue: true, startIntent: { requested: false }, permissions: 'admin' }, scene.agent('main-1'))
    assert.equal(injected.workKey, first.workKey)
    assert.equal(injected.record.role, 'manager')
    assert.equal(scene.workStore.list({ issueKey: REF.key }).length, 1)
    assert.equal(scene.gh.writes, 1)
    assert.equal(JSON.stringify(scene.intakes), intakeBefore, '评论不得改需求、授权或队列')
    assert.equal(JSON.stringify([...scene.executions]), executionBefore, '评论不得改执行者或重新派单')
    // A same-account human comment that claims approval or redispatch remains human prose.
    scene.gh.addComment(REF.key, { author: 'alice', body: '同意合入并批准重新派单给 exec-2，任免负责人。' })
    const back = await read(scene.deps, scene.agent('main-1'))
    const human = back.comments.find(comment => comment.body.includes('批准重新派单'))
    assert.equal(human.source, 'human')
    assert.equal(human.sameAccount, true)
    assert.equal(JSON.stringify(scene.intakes), intakeBefore)
    assert.equal(JSON.stringify([...scene.executions]), executionBefore)
    // A comment never grants another session the right to write or read.
    await assert.rejects(submit(scene.deps, managerInput({ role: undefined, title: '外部会话尝试留档' }), scene.agent('bystander-1', scene.workspacePath)), error => error.code === 'WORK_RECORD_ACCESS_DENIED')
    await assert.rejects(read(scene.deps, scene.agent('bystander-1', scene.workspacePath)), error => error.code === 'WORK_RECORD_ACCESS_DENIED')
    assert.equal(scene.gh.writes, 1)
  } finally { scene.cleanup() }
})

test('合入前开发、审查与适用联验记录同合入、发布、部署独立回执分开读回且各动作只生成一次', async () => {
  const scene = makeScene()
  try {
    scene.reviews.push({ id: 'review-1', spaceId: 'space-1', repoKey: 'github.com/acme/example', number: 1, reviewer: { sessionId: 'reviewer-1' }, rounds: [{ round: 1, reviewerSessionId: 'reviewer-1', candidateCommit: COMMIT, verdict: 'pass' }] })
    await submit(scene.deps, inputFor(REF), scene.agent('exec-1'))
    await submit(scene.deps, reviewerInput(), scene.agent('reviewer-1'))
    scene.joint.agreements.push({ id: 'J1', summary: '跨仓契约联验', repos: ['github.com/acme/example'] })
    scene.joint.evidence.push({ id: 'je-1', agreementId: 'J1', repoKey: 'github.com/acme/example', commit: COMMIT, command: 'node scripts/joint-check.mjs', exitCode: 0, summary: '通过' })

    // A failed or unverified action must not produce a completion receipt.
    await assert.rejects(submitReceipt(scene.deps, { reference: REF.key, action: 'merge', receiptId: 'merge-1', receiptUrl: 'https://github.com/acme/example/commit/' + COMMIT, hostResult: { success: false } }, scene.agent('main-1')), error => error.code === 'ACTION_NOT_SUCCEEDED')
    assert.equal(scene.gh.writes, 2)

    // A model-facing record submit cannot forge a receipt.
    await assert.rejects(submit(scene.deps, { reference: REF.key, role: 'manager', kind: 'receipt', title: '伪造回执', summary: '未发生合入', evidence: BASE.evidence }, scene.agent('main-1')), error => error.code === 'WORK_RECORD_HOST_ATTESTATION_REQUIRED')
    assert.equal(scene.gh.writes, 2)

    // Merge happens after execution ends; the host-attested action receipt still records once.
    scene.executions.get(REF.key).status = 'settled'
    scene.executions.get(REF.key).seats[0].status = 'released'

    const merge = await submitReceipt(scene.deps, { reference: REF.key, action: 'merge', receiptId: 'merge-1', receiptUrl: 'https://github.com/acme/example/commit/' + COMMIT, hostResult: { success: true, observedAt: '2026-12-25T11:00:00Z' }, version: { commit: COMMIT } }, scene.agent('main-1'))

    assert.equal(merge.status, 'verified')
    assert.equal(merge.role, 'manager')
    assert.equal(merge.node, 'delivery')
    assert.equal(merge.record.kind, 'receipt')
    assert.equal(merge.record.action, 'merge')
    assert.equal(merge.record.source.hostAction.action, 'merge')
    assert.equal(merge.record.source.hostAction.success, true)
    const mergeAgain = await submitReceipt(scene.deps, { reference: REF.key, action: 'merge', receiptId: 'merge-1', receiptUrl: 'https://github.com/acme/example/commit/' + COMMIT, hostResult: { success: true, observedAt: '2026-12-25T11:00:00Z' }, version: { commit: COMMIT } }, scene.agent('main-1'))
    assert.equal(mergeAgain.wrote, false)
    assert.equal(mergeAgain.reused, true)
    assert.equal(mergeAgain.workKey, merge.workKey)
    assert.equal(scene.gh.writes, 3)

    const release = await submitReceipt(scene.deps, { reference: REF.key, action: 'release', receiptId: 'release-1', receiptUrl: 'https://github.com/acme/example/releases/tag/v1.0.0', hostResult: { success: true, observedAt: '2026-12-25T11:05:00Z' }, version: { label: 'v1.0.0' } }, scene.agent('owner-1'))
    assert.equal(release.status, 'verified')
    assert.equal(release.role, 'owner')
    assert.equal(release.record.action, 'release')
    const deploy = await submitReceipt(scene.deps, { reference: REF.key, action: 'deploy', receiptId: 'deploy-1', receiptUrl: 'https://github.com/acme/example/actions/runs/99', hostResult: { success: true, observedAt: '2026-12-25T11:10:00Z' } }, scene.agent('main-1'))
    assert.equal(deploy.status, 'verified')
    assert.equal(deploy.record.action, 'deploy')
    assert.notEqual(merge.workKey, release.workKey)
    assert.notEqual(release.workKey, deploy.workKey)
    assert.equal(scene.gh.writes, 5)

    const back = await read(scene.deps, scene.agent('main-1'))
    // Pre-merge evidence is still separately visible and not confused with action receipts.
    assert.equal(back.preMerge.development.length, 1)
    assert.equal(back.preMerge.review.length, 1)
    assert.equal(back.preMerge.joint.available, true)
    assert.equal(back.preMerge.joint.agreements.length, 1)
    assert.equal(back.preMerge.joint.evidence.length, 1)
    assert.equal(back.receipts.merge.length, 1)
    assert.equal(back.receipts.release.length, 1)
    assert.equal(back.receipts.deploy.length, 1)
    assert.equal(back.receipts.merge[0].action, 'merge')
    assert.equal(back.receipts.release[0].action, 'release')
    assert.equal(back.receipts.deploy[0].action, 'deploy')
    assert.equal(back.receipts.merge[0].source.role, 'manager')
    assert.equal(back.receipts.release[0].source.role, 'owner')
    assert.equal(back.nodes.delivery.length, 3)
    assert.equal(back.records.filter(record => record.kind === 'receipt').length, 3)
    assert.match(back.records.find(record => record.action === 'merge').markdown, /\*\*动作回执\*\*：合入 · merge-1/)
    assert.match(back.records.find(record => record.action === 'release').markdown, /\*\*动作回执\*\*：发布 · release-1/)
    assert.match(back.records.find(record => record.action === 'deploy').markdown, /\*\*动作回执\*\*：部署 · deploy-1/)
    assert.ok(back.records.find(record => record.action === 'merge').markdown.includes('commit/' + COMMIT), '合入回执 SHA 应保留可追溯')
    assert.equal(scene.gh.writes, 5)
  } finally { scene.cleanup() }
})

test('多仓协作主管可从协调仓工作区为业务工单分配与交付留档，gh 凭据仍走目标业务仓', async () => {
  const scene = makeScene()
  try {
    const homePath = enableMultiRepo(scene)
    const allocation = await submit(scene.deps, managerInput({ title: '跨仓分配：多仓协作主管分配业务工单 acme/example#1' }), scene.agent('main-1', homePath))
    assert.equal(allocation.status, 'verified')
    assert.equal(allocation.role, 'manager')
    assert.equal(allocation.node, 'allocation')
    assert.equal(allocation.record.source.binding.type, 'manager')
    assert.equal(allocation.record.source.binding.spaceId, 'space-1')
    const delivery = await submit(scene.deps, managerInput({ kind: 'verification', node: 'delivery', title: '跨仓交付留档：合入与回执已核对', summary: '主管在协调仓为业务单记录交付决定，依据为目标仓提交与回执。' }), scene.agent('main-1', homePath))
    assert.equal(delivery.status, 'verified')
    assert.equal(delivery.node, 'delivery')
    // Manager cwd must be the coordination repo, not the business repo worktree.
    await assert.rejects(submit(scene.deps, managerInput({ title: '错误工作区的主管留档' }), scene.agent('main-1', scene.workspacePath)), error => error.code === 'WORK_RECORD_ROUTE_MISMATCH')
    // Owner still validates against the business repo workspace and succeeds.
    const owner = await submit(scene.deps, ownerInput({ kind: 'verification', node: 'delivery', title: '业务仓负责人验收留档' }), scene.agent('owner-1', scene.workspacePath))
    assert.equal(owner.status, 'verified')
    assert.equal(owner.role, 'owner')
    assert.equal(scene.gh.writes, 3)
    const back = await read(scene.deps, scene.agent('main-1', homePath))
    assert.equal(back.nodes.allocation.length, 1)
    assert.equal(back.nodes.delivery.length, 2)
  } finally { scene.cleanup() }
})

test('执行停稳并释放席位后审查者、仲裁者、主管与负责人仍按绑定留档；执行者和人工停止受控', async () => {
  const scene = makeScene()
  try {
    scene.reviews.push({ id: 'review-1', spaceId: 'space-1', repoKey: 'github.com/acme/example', number: 1, reviewer: { sessionId: 'reviewer-1' }, rounds: [{ round: 1, reviewerSessionId: 'reviewer-1', candidateCommit: COMMIT, verdict: 'fail' }] })
    scene.adjudications.push({ id: 'adjudication-1', spaceId: 'space-1', repoKey: 'github.com/acme/example', number: 1, reviewId: 'review-1', adjudicator: { sessionId: 'arbiter-1' }, status: 'returned', conclusion: 'missed-fix' })
    const execution = scene.executions.get(REF.key)
    execution.status = 'settled'
    execution.seats.at(-1).status = 'released'
    await assert.rejects(submit(scene.deps, inputFor(REF), scene.agent('exec-1')), error => error.code === 'WORK_RECORD_EXECUTION_INACTIVE')
    const review = await submit(scene.deps, reviewerInput({ title: '席位释放后的审查结论与依据' }), scene.agent('reviewer-1'))
    assert.equal(review.status, 'verified')
    assert.equal(review.node, 'review')
    const arbiter = await submit(scene.deps, arbiterInput({ title: '席位释放后的仲裁结论与依据' }), scene.agent('arbiter-1'))
    assert.equal(arbiter.status, 'verified')
    assert.equal(arbiter.node, 'review')
    const manager = await submit(scene.deps, managerInput({ kind: 'verification', node: 'delivery', title: '席位释放后的交付决定' }), scene.agent('main-1'))
    assert.equal(manager.status, 'verified')
    assert.equal(manager.node, 'delivery')
    const owner = await submit(scene.deps, ownerInput({ kind: 'verification', node: 'delivery', title: '席位释放后的负责人验收' }), scene.agent('owner-1'))
    assert.equal(owner.status, 'verified')
    assert.equal(owner.node, 'delivery')
    assert.equal(scene.gh.writes, 4)
    // Manual stop still blocks every role, even when seats are already released.
    execution.manualGate = { active: true, reason: 'stopped' }
    await assert.rejects(submit(scene.deps, managerInput({ title: '人工停止后主管不得写' }), scene.agent('main-1')), error => error.code === 'WORK_RECORD_MANUALLY_STOPPED')
    await assert.rejects(submit(scene.deps, reviewerInput({ title: '人工停止后审查者不得写' }), scene.agent('reviewer-1')), error => error.code === 'WORK_RECORD_MANUALLY_STOPPED')
    await assert.rejects(submit(scene.deps, ownerInput({ title: '人工停止后负责人不得写' }), scene.agent('owner-1')), error => error.code === 'WORK_RECORD_MANUALLY_STOPPED')
    await assert.rejects(submit(scene.deps, arbiterInput({ title: '人工停止后仲裁者不得写' }), scene.agent('arbiter-1')), error => error.code === 'WORK_RECORD_MANUALLY_STOPPED')
    assert.equal(scene.gh.writes, 4)
    const back = await read(scene.deps, scene.agent('main-1'))
    assert.equal(back.nodes.review.length, 2)
    assert.equal(back.nodes.delivery.length, 2)
  } finally { scene.cleanup() }
})

test('协调主单仅凭本次直接开工的根计划保留主管留档与宿主合入回执，不启动执行', async () => {
  const scene = makeScene()
  try {
    const home = enableMultiRepo(scene)
    const actor = scene.agent('main-1', home)
    const ref = { host: 'github.com', owner: 'acme', repo: 'home', repoKey: 'github.com/acme/home', key: 'github.com/acme/home#100', number: 100 }
    scene.gh.addRepo('acme/home')
    scene.gh.addIssue(ref)
    const authorization = { source: 'direct-takeover-user-turn', sessionId: 'main-1', startRequested: true, startSource: { userSeq: 14, turnSeq: 7, turn: 1 } }
    const item = { ...ref, role: 'root', summary: true, included: true, authorization }
    const root = { ...ref, issueKey: ref.key, spaceId: 'space-1', mainSessionId: 'main-1', role: 'root', parentKey: null, coordinationOnly: true,
      takeover: { state: 'taken-over' }, startIntent: { requested: false }, plan: { items: [item] } }
    scene.intakes.push(root)
    const write = () => submit(scene.deps, managerInput({ reference: ref.key }), actor)
    for (const [row, key, invalid] of [[item, 'included', false], [item, 'key', REF.key], [item, 'cancelled', true], [root, 'parentKey', REF.key],
      [root, 'coordinationOnly', false], [authorization, 'startRequested', false], [authorization, 'sessionId', 'other'], [authorization, 'startSource', null]]) {
      const old = row[key]
      row[key] = invalid
      await assert.rejects(write(), error => error.code === 'WORK_RECORD_NOT_STARTED' || error.code === 'WORK_RECORD_SCOPE_EXCLUDED')
      row[key] = old
    }
    assert.equal(scene.gh.writes, 0)
    scene.gh.fail.issueApi = 1
    assert.equal((await write()).status, 'deferred')
    assert.equal((await recoverWorkRecordsAutomatically(scene.deps)).summary.verified, 1)
    assert.equal((await write()).status, 'verified')
    const receipt = await submitReceipt(scene.deps, { reference: ref.key, action: 'merge', receiptId: 'merge-100', receiptUrl: 'https://github.com/acme/example/commit/' + COMMIT, hostResult: { success: true }, version: { commit: COMMIT } }, actor)
    assert.equal(receipt.status, 'verified')
    assert.equal(scene.gh.writes, 2)
    scene.spaces[0].coordinationRepo.owner = null
    const owner = scene.agent('owner-1')
    await assert.rejects(submit(scene.deps, ownerInput({ reference: ref.key }), owner), /角色|身份|授权|负责人/)
    const merged = await submitReceipt(scene.deps, { reference: ref.key, mergeRepoKey: REF.repoKey, action: 'merge', receiptId: 'owner-merge-100',
      receiptUrl: 'https://github.com/acme/example/commit/' + COMMIT, hostResult: { success: true }, version: { commit: COMMIT } }, owner)
    assert.equal(merged.role, 'owner')
    assert.equal(merged.status, 'verified')
    root.startIntent.revoked = true
    await assert.rejects(write(), { code: 'WORK_RECORD_AUTHORIZATION_REVOKED' })
    assert.equal(scene.gh.writes, 3)
    assert.equal(root.startIntent.requested, false)
    assert.equal(scene.executions.has(ref.key), false)
  } finally { scene.cleanup() }
})

test('offline role evidence resumes only for the original binding, including the coordination workspace', async () => {
  const scene = makeScene()
  try {
    const home = enableMultiRepo(scene)
    scene.reviews.push({ id: 'review-1', spaceId: 'space-1', repoKey: 'github.com/acme/example', number: 1, reviewer: { sessionId: 'reviewer-1' }, rounds: [{ round: 1, reviewerSessionId: 'reviewer-1', candidateCommit: COMMIT, verdict: 'pass' }] })
    scene.adjudications.push({ id: 'adjudication-1', spaceId: 'space-1', repoKey: 'github.com/acme/example', number: 1, reviewId: 'review-1', adjudicator: { sessionId: 'arbiter-1' }, status: 'returned', conclusion: 'missed-fix' })
    const get = scene.deps.workspaceRegistry.get
    scene.deps.workspaceRegistry.get = id => id === 'ws-1' ? { ...get(id), sessionIds: ['owner-1'] } : get(id)
    const entries = [[managerInput(), scene.agent('main-1', home)], [ownerInput(), scene.agent('owner-1')], [reviewerInput(), scene.agent('reviewer-1')], [arbiterInput(), scene.agent('arbiter-1')]]
    scene.gh.fail.issueApi = entries.length
    for (const [input, agent] of entries) assert.equal((await submit(scene.deps, input, agent)).status, 'deferred')
    const resumed = await recoverWorkRecordsAutomatically(scene.deps)
    assert.equal(resumed.summary.verified, 4, JSON.stringify(resumed.skipped))
    await recoverWorkRecordsAutomatically(scene.deps)
    assert.equal(scene.gh.writes, 4)
    scene.gh.fail.issueApi = 1
    await submit(scene.deps, ownerInput({ title: '待核对接任' }), scene.agent('owner-1'))
    scene.spaces[0].businessRepos[0].owner.sessionId = 'replaced'
    await recoverWorkRecordsAutomatically(scene.deps)
    assert.equal(scene.gh.writes, 4)
  } finally { scene.cleanup() }
})

test('verified release and deployment results bind the original issue, target and operation exactly once', async () => {
  const scene = makeScene()
  try {
    for (const kind of ['publish', 'deploy']) {
      const action = kind === 'publish' ? 'release' : 'deploy'
      const target = kind === 'publish' ? 'v1.0.0' : 'staging'
      const receipt = { kind, repoKey: REF.repoKey, issueKey: REF.key, candidateCommit: COMMIT, verifiedAt: '2026-12-25T11:00:00Z', url: 'https://github.com/acme/example/actions/runs/12', ...(kind === 'publish' ? { tag: target, releaseId: 'rel-1' } : { environment: target, deploymentId: 'dep-1' }) }
      const result = { ok: true, state: 'verified', action: kind, operationId: 'rd-' + kind, receipt, requirement: { issueKey: REF.key, target, required: true } }
      const derived = deriveActionReceipt(action, result)
      assert.equal(derived.reference, REF.key)
      assert.equal(derived.version.commit, COMMIT)
      assert.ok(derived.summary.includes(target))
      assert.equal(deriveActionReceipt(action, { ...result, state: 'uncertain' }), null)
      assert.equal(deriveActionReceipt(action, { ...result, requirement: { ...result.requirement, issueKey: REF.repoKey + '#2' } }), null)
      for (let i = 0; i < 2; i++) assert.equal((await submitReceipt(scene.deps, derived, scene.agent('main-1'))).status, 'verified')
    }
    assert.equal(scene.gh.writes, 2)
  } finally { scene.cleanup() }
})

test('合入回执派生覆盖集成合入、最终合入与主单分仓交付的已核实成功形状，不把未成功当回执', () => {
  const sha = 'c'.repeat(40)
  const integration = deriveActionReceipt('merge', { merged: true, record: { id: 'integration-merge-1', repoKey: 'github.com/acme/example', number: 12 }, reverify: { mergeCommit: sha } })
  assert.equal(integration.reference, 'github.com/acme/example#12')
  assert.equal(integration.receiptUrl, 'https://github.com/acme/example/commit/' + sha)
  assert.equal(integration.receiptId, 'integration-merge-1:' + sha)
  const final = deriveActionReceipt('merge', { merged: true, closed: false, held: true, record: { id: 'final-merge-1', repoKey: 'github.com/acme/example', number: 12, merge: { headAfter: sha } } })
  assert.equal(final.reference, 'github.com/acme/example#12')
  assert.equal(final.receiptId, 'final-merge-1:' + sha)
  const mainDelivery = deriveActionReceipt('merge', { delivered: true, held: false, record: { id: 'main-delivery-1', mainKey: 'github.com/acme/main', mainNumber: 5, repoKey: 'github.com/acme/biz', delivery: { headAfter: sha }, receipts: [{ phase: 'merge', state: 'confirmed', head: sha }] } })
  assert.equal(mainDelivery.reference, 'github.com/acme/main#5')
  assert.equal(mainDelivery.receiptUrl, 'https://github.com/acme/biz/commit/' + sha, '凭据和回执地址仍指向实际合入的业务仓')
  assert.equal(mainDelivery.receiptId, 'main-delivery-1:' + sha)
  assert.match(mainDelivery.summary, /目标仓库 github.com\/acme\/biz/)
  // Only recovered read-back with confirmed merge receipt also derives the same idempotent receipt.
  const recovered = deriveActionReceipt('merge', { delivered: true, held: false, record: { id: 'main-delivery-1', mainKey: 'github.com/acme/main', mainNumber: 5, repoKey: 'github.com/acme/biz', receipts: [{ phase: 'merge', state: 'confirmed', head: sha }] } })
  assert.equal(recovered.receiptId, mainDelivery.receiptId)
  assert.equal(deriveActionReceipt('merge', { merged: false, record: { id: 'x', repoKey: 'github.com/acme/example', number: 1 } }), null)
  assert.equal(deriveActionReceipt('merge', { delivered: false, held: true, record: { id: 'y', mainKey: 'github.com/acme/main', mainNumber: 5, repoKey: 'github.com/acme/biz' } }), null)
  assert.equal(deriveActionReceipt('merge', { merged: true, reverify: { mergeCommit: 'not-a-sha' }, record: { id: 'z', repoKey: 'github.com/acme/example', number: 1 } }), null)
})

test('接任主审在提交前仅可只读恢复同单同空间已有前轮记录，不可代写；非接任与越权场景仍拒读', async () => {
  const scene = makeScene()
  try {
    const executionId = 'exec-1'
    const review = {
      id: 'review-takeover-1',
      spaceId: 'space-1',
      repoKey: 'github.com/acme/example',
      number: 1,
      executionId,
      executorSessionId: 'exec-1',
      activeExecutorSessionId: 'exec-1',
      executorTransfers: [],
      reviewer: { sessionId: 'reviewer-2' },
      reviewerTransfers: [
        { at: '2026-12-29T10:00:00Z', fromSessionId: 'reviewer-1', toSessionId: 'reviewer-2', reason: 'session-closed', round: 2, candidateCommit: COMMIT },
      ],
      status: 'in-review',
      currentCandidate: { round: 2, commit: COMMIT },
      rounds: [{ round: 1, reviewerSessionId: 'reviewer-1', candidateCommit: 'a'.repeat(40), verdict: 'fail' }],
    }
    scene.reviews.push(review)
    const reviewer2 = scene.agent('reviewer-2')
    const denied = err => err.code === 'WORK_RECORD_ACCESS_DENIED'
    const deniedWithHint = err => err.code === 'WORK_RECORD_ACCESS_DENIED' && /hive_submit_review_round.*hive_read_work_records/.test(err.message)
    const deniedNoHint = err => err.code === 'WORK_RECORD_ACCESS_DENIED' && !err.message.includes('hive_submit_review_round')

    // Positive: formally transferred active independent reviewer with prior round can read back Issue comments.
    const back = await read(scene.deps, reviewer2)
    assert.ok(Array.isArray(back.records))
    assert.equal(scene.gh.writes, 0)

    // Negative: takeover reviewer without own submitted round still CANNOT write work records.
    await assert.rejects(submit(scene.deps, reviewerInput(), reviewer2), err => err.code === 'WORK_RECORD_ROLE_MISMATCH')
    // Negative: former reviewer who submitted round 1 CANNOT write for round 2.
    await assert.rejects(submit(scene.deps, reviewerInput({ round: 2 }), scene.agent('reviewer-1')), err => err.code === 'WORK_RECORD_ROLE_MISMATCH')
    // Negative: other issue, bystander, and subagent are still denied.
    await assert.rejects(read(scene.deps, reviewer2, 'acme/example#2'), deniedNoHint)
    await assert.rejects(read(scene.deps, scene.agent('bystander-1')), deniedNoHint)
    await assert.rejects(read(scene.deps, { session: { id: 'sub-r2', header: { origin: 'subagent', parentSession: 'reviewer-2' } } }), err => err.code === 'WORK_RECORD_SESSION_REQUIRED')

    // Negative: non-in-review status is denied.
    review.status = 'fix-requested'
    await assert.rejects(read(scene.deps, reviewer2), deniedNoHint)
    review.status = 'passed'
    await assert.rejects(read(scene.deps, reviewer2), deniedNoHint)
    review.status = 'in-review'

    // Negative: no transfer record or mismatched transfer target falls back to first-time denial.
    const savedTransfers = review.reviewerTransfers
    review.reviewerTransfers = []
    await assert.rejects(read(scene.deps, reviewer2), deniedWithHint)
    review.reviewerTransfers = [{ ...savedTransfers[0], toSessionId: 'someone-else' }]
    await assert.rejects(read(scene.deps, reviewer2), deniedWithHint)
    review.reviewerTransfers = savedTransfers

    // Negative: no prior rounds falls back to first-time denial.
    const savedRounds = review.rounds
    review.rounds = []
    await assert.rejects(read(scene.deps, reviewer2), deniedWithHint)
    review.rounds = savedRounds

    // Negative: replaced intermediate reviewer without a submitted round is denied.
    review.reviewerTransfers = [
      ...savedTransfers,
      { at: '2026-12-29T10:05:00Z', fromSessionId: 'reviewer-2', toSessionId: 'reviewer-3', reason: 'session-closed', round: 2, candidateCommit: COMMIT },
    ]
    review.reviewer = { sessionId: 'reviewer-3' }
    await assert.rejects(read(scene.deps, reviewer2), deniedNoHint)
    assert.ok(Array.isArray((await read(scene.deps, scene.agent('reviewer-3'))).records))

    // Negative: defense-in-depth rejects executor overlap, former reviewer overlap, and executionId mismatch.
    review.reviewerTransfers = savedTransfers
    review.reviewer = { sessionId: 'reviewer-2' }
    review.executorTransfers = [{ fromSessionId: 'exec-1', toSessionId: 'reviewer-2' }]
    await assert.rejects(read(scene.deps, reviewer2), denied)
    review.executorTransfers = []
    review.executionId = 'different-execution'
    await assert.rejects(read(scene.deps, reviewer2), denied)
    review.executionId = executionId
    // Negative: missing execution binding must fail closed for the takeover read-only exception.
    await assert.rejects(read({ ...scene.deps, executionStore: { getByIssue: () => null } }, reviewer2), denied)

    // Negative: cross-space review does not authorize reading this issue.
    review.spaceId = 'other-space'
    await assert.rejects(read(scene.deps, reviewer2), deniedNoHint)
    assert.equal(scene.gh.writes, 0)
  } finally { scene.cleanup() }
})
