import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildPostDeliveryRepairScene, MANAGER_SESSION, OWNER_ALPHA, OWNER_BETA } from './post-delivery-repair-scene.mjs'
import { openPostDeliveryRepairStore } from '../../plugin/dsh-ghost-hive/lib/integration/post-delivery-repair-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { createExecutionPr } from '../../plugin/dsh-ghost-hive/lib/execution-pr.js'
import { createGhExecutionPrAdapter } from '../../plugin/dsh-ghost-hive/lib/execution-pr-adapter.js'
import { mergeExecutionPr } from '../../plugin/dsh-ghost-hive/lib/integration-merge.js'
import { createGhIntegrationMergeAdapter } from '../../plugin/dsh-ghost-hive/lib/integration-merge-adapter.js'
import { settleIntegrationMerge } from '../../plugin/dsh-ghost-hive/lib/integration-settle.js'
import { createGhIntegrationSettleAdapter } from '../../plugin/dsh-ghost-hive/lib/integration-settle-adapter.js'
import { assembleFinalCandidate } from '../../plugin/dsh-ghost-hive/lib/final-candidate.js'

let seq = 0
async function makeScene(t, options = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive215-int-' + process.pid + '-' + (++seq) + '-'))
  const scene = await buildPostDeliveryRepairScene({ temp, businessNames: ['alpha', 'beta'], ...options })
  t.after(async () => { await scene.cleanup() })
  return scene
}
async function allowRepo(scene, name) {
  const repoKey = scene.repos[name].repoKey
  await scene.policy('set repo:' + repoKey + ' merge allowlist')
  await scene.policy('allow repo:' + repoKey + ' merge ' + repoKey + '@dev')
  return repoKey
}
function repairs(scene) {
  return openPostDeliveryRepairStore(path.join(scene.stateDir, 'post-delivery-repairs.json')).list()
}
async function deliveredScene(t, options = {}) {
  const scene = await makeScene(t, options)
  await scene.policy('set global merge manual')
  await allowRepo(scene, 'alpha')
  await allowRepo(scene, 'beta')
  const registered = await scene.tool('hive_register_joint').execute({ main: scene.mainRef, jointId: 'J-POST', summary: '交付后端到端合成联调', repos: [scene.alphaKey, scene.betaKey], phase: 'post-delivery' }, scene.execAs(MANAGER_SESSION))
  assert.equal(registered.agreement.phase, 'post-delivery')
  const report = await scene.callOrganize({ main: scene.mainRef }, MANAGER_SESSION)
  assert.equal(report.perRepo.find(item => item.repoKey === scene.alphaKey).status, 'delivered', JSON.stringify(report.perRepo.map(({ status, code, reason }) => ({ status, code, reason }))))
  assert.equal(report.perRepo.find(item => item.repoKey === scene.betaKey).status, 'delivered', JSON.stringify(report.perRepo.map(({ status, code, reason }) => ({ status, code, reason }))))
  assert.equal(report.closed, false, '后置联验未完成前主单保持开放')
  assert.equal(scene.mainIssueState(), 'open')
  return scene
}
async function failAlpha(scene, exitCode = 1, extra = {}) {
  return scene.tool('hive_record_joint_evidence').execute({
    main: scene.mainRef, jointId: 'J-POST', repo: scene.alphaKey,
    command: 'npm run joint:post-delivery', exitCode, commit: scene.repos.alpha.candidate.headCommit,
    summary: 'alpha 契约字段不兼容，beta 正常', ...extra,
  }, scene.execAs(MANAGER_SESSION))
}

test('真实插件入口：记录交付后联验失败后，原执行者经原生 prompt 实际收到定向修复，未受影响仓不派发', { timeout: 240000 }, async t => {
  const scene = await deliveredScene(t)
  const beforeRepo = openPostDeliveryRepairStore(path.join(scene.stateDir, 'post-delivery-repairs.json'))
  assert.equal(beforeRepo.list().length, 0)
  const out = await failAlpha(scene)
  assert.equal(out.evidence.exitCode, 1)
  assert.ok(out.repair?.id, '工具输出应报告打开的增量修复：' + JSON.stringify(out.repair))
  const list = repairs(scene)
  assert.equal(list.length, 1)
  const repair = list[0]
  assert.equal(repair.repoKey, scene.alphaKey)
  assert.ok(scene.native.prompts.some(item => item.sessionId === 'session-executor-alpha' && item.text.includes('HIVE-POST-DELIVERY-REPAIR') && item.text.includes(repair.id)), '原执行者必须实际收到原生修复指令；实际 prompts=' + JSON.stringify(scene.native.prompts))
  assert.equal(scene.native.prompts.some(item => item.sessionId === 'session-executor-beta'), false, '未受影响仓不得被派发返修')
  const exec = openExecutionStore(path.join(scene.stateDir, 'executions.json')).getByIssue(scene.alphaKey, scene.repos.alpha.childNumber)
  assert.equal(exec.sessionId, 'session-executor-alpha')
  const delivered = exec.deliveries.find(item => item.id.startsWith('hive-post-delivery-repair-'))
  assert.ok(delivered, '原生派发必须落入执行登记 delivery')
  assert.equal(delivered.status, 'accepted')
  assert.ok(scene.native.prompts.some(item => item.requestId === delivered.id && item.sessionId === 'session-executor-alpha'))
  assert.equal(repair.status, 'repair-sent')
})

async function gitOut(scene, name, cwd, args) {
  return (await scene.repos[name].exec('git', ['-C', cwd, ...args], {})).stdout.trim()
}
async function commitNewAlpha(scene) {
  const wt = scene.repos.alpha.worktreePath
  fs.writeFileSync(path.join(wt, 'feature-alpha.js'), 'export const value = "alpha-v2-contract-fixed"\n')
  await scene.repos.alpha.exec('git', ['-C', wt, 'add', '.'], {})
  await scene.repos.alpha.exec('git', ['-C', wt, 'commit', '-m', 'fix: alpha post-delivery contract'], {})
  const head = await gitOut(scene, 'alpha', wt, ['rev-parse', 'HEAD'])
  const branch = await gitOut(scene, 'alpha', wt, ['rev-parse', '--abbrev-ref', 'HEAD'])
  await scene.repos.alpha.exec('git', ['-C', wt, 'push', 'origin', 'HEAD:refs/heads/' + branch], {})
  return { head, branch, wt }
}

test('真实插件入口：失败→原执行者原生修复→真实复审工具自动绑定→主管核对前仍未修复保持主单开启，旧回执与另一仓不变', { timeout: 360000 }, async t => {
  const scene = await deliveredScene(t)
  const oldMain = scene.readMainStore()
  const alphaOld = oldMain.getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.alphaKey })
  const betaOld = oldMain.getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.betaKey })
  const first = await failAlpha(scene)
  assert.ok(first.repair?.id)
  const repairId = first.repair.id
  const fix = await commitNewAlpha(scene)
  const run = scene.native.recordTestRun({ repoName: 'alpha', command: 'node --version', exitCode: 0, head: fix.head })
  // 隔离原生替身模拟：执行者完成本轮修复回合并停稳，席位由原生停稳流程释放（测试替身只做这一项原生事实）。
  const host = getHostEntry('dsh-ghost-hive')
  const liveExecStore = host.executionStore
  const liveExec = liveExecStore.getByIssue(scene.alphaKey, scene.repos.alpha.childNumber)
  if (liveExec.seats.at(-1)?.status === 'held') liveExecStore.releaseSeat(liveExec.id, { reason: 'fixture: native repair turn settled', evidence: { deliveryId: liveExec.seats.at(-1).deliveryId } })
  // 通过真实注册工具启动独立复审（新候选在责任仓原工作树/分支）。
  const started = await scene.tool('hive_start_issue_review').execute({ reference: 'acme-org/alpha#71', reviewer: 'session-reviewer-alpha' }, scene.execAs(MANAGER_SESSION))
  const review = started.record ?? scene.reviewStore.getById(scene.reviewStore.getLatestByIssue(scene.alphaKey, 71)?.id)
  assert.ok(review?.id, '复审必须由真实工具建立：' + JSON.stringify(started).slice(0, 500))
  assert.equal(review.currentCandidate.commit, fix.head)
  const axes = Object.fromEntries(['requirements','scope','acceptance-evidence','standards','duplicate-implementation','regression'].map(key => [key, { checked: true, evidence: 'e2e ' + key }]))
  const submitted = await scene.tool('hive_submit_review_round').execute({ reviewId: review.id, axes, findings: [], tests: [{ command: 'node --version', nativeSeq: run.seq, summary: '新候选契约测试通过' }], skills: [] }, scene.execAs('session-reviewer-alpha'))
  assert.equal(submitted.verdict, 'pass')
  assert.ok(Array.isArray(submitted.postDeliveryRepair) && submitted.postDeliveryRepair.some(item => item.repairId === repairId && item.changed === true), '真实复审提交工具应自动绑定修复复审：' + JSON.stringify(submitted.postDeliveryRepair))
  const bound = repairs(scene).find(item => item.id === repairId)
  assert.equal(bound.status, 'review-passed')
  assert.equal(bound.candidate.commit, fix.head)
  assert.equal(bound.review.reviewId, review.id)
  // 主管经真实工具尝试整体核验：修复候选已复审通过但尚无新交付/新联验，主单必须继续保持开启。
  const mgrExec = { agent: { id: MANAGER_SESSION, session: { id: MANAGER_SESSION, header: { cwd: scene.repos.service.checkout }, readEvents: async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '请核验当前整体交付。' }] } }] } }, signal: new AbortController().signal }
  const blockedSettle = await scene.tool('hive_settle_main_issue').execute({ main: scene.mainRef }, mgrExec)
  assert.equal(blockedSettle.settled, false)
  assert.ok(blockedSettle.pendingRepairs?.some(item => item.repairId === repairId && item.status === 'review-passed'), '主管核验前必须报告待修复：' + JSON.stringify(blockedSettle.pendingRepairs))
  assert.equal(scene.mainIssueState(), 'open')
  // 原交付回执与另一仓交付仍原样可查，未被回滚或重做。
  const afterMain = scene.readMainStore()
  assert.deepEqual(afterMain.getById(alphaOld.id).receipts, alphaOld.receipts)
  assert.deepEqual(afterMain.getById(betaOld.id), betaOld)
  assert.equal(scene.mergeCallsFor('beta').length, 1)
  // 用已注册工具完成新执行 PR、新集成合入、子单结算、新最终候选与新交付。
  const alphaRepo = scene.repos.alpha
  const iteration = host.iterationStore.list().find(item => item.repoKey === scene.alphaKey)
  const remoteTip = (await alphaRepo.exec('git', ['--git-dir', alphaRepo.remote, 'rev-parse', 'refs/heads/' + iteration.branch], {})).stdout.trim()
  await alphaRepo.exec('git', ['-C', alphaRepo.checkout, 'update-ref', 'refs/heads/' + iteration.branch, remoteTip], {})
  const alphaRef = 'acme-org/alpha#71'
  const execPr = await scene.tool('hive_create_execution_pr').execute({ main: alphaRef }, scene.execAs(MANAGER_SESSION))
  assert.equal(execPr.record.status, 'created', '新执行 PR：' + JSON.stringify(execPr.record.lastError ?? execPr.record.status))
  const execMerge = await scene.tool('hive_merge_execution_pr').execute({ main: alphaRef }, scene.execAs(MANAGER_SESSION))
  assert.equal(execMerge.record.status, 'merged', '新集成合入：' + JSON.stringify(execMerge.record.lastError ?? execMerge.record.status))
  const issueDocPath = path.join(scene.temp, 'issues.json')
  const issueDoc = JSON.parse(fs.readFileSync(issueDocPath, 'utf8'))
  const childIssue = issueDoc.issues.find(item => item.repo === 'alpha' && item.number === 71)
  childIssue.state = 'open'; childIssue.closedAt = null
  fs.writeFileSync(issueDocPath, JSON.stringify(issueDoc, null, 2))
  const childSettled = await scene.tool('hive_settle_integration_merge').execute({ main: alphaRef, mergeId: execMerge.record.id }, scene.execAs(MANAGER_SESSION))
  assert.equal(childSettled.record.status, 'closed', '子单结算：' + JSON.stringify(childSettled.record.lastError ?? childSettled.record.status))
  const assembled = await scene.tool('hive_assemble_final_candidate').execute({ main: scene.mainRef, repo: scene.alphaKey }, scene.execAs(MANAGER_SESSION))
  assert.equal(assembled.record.status, 'prepared', '新最终交付候选：' + JSON.stringify(assembled.record.gaps ?? assembled.record.lastError ?? assembled.record.status))
  assert.equal(assembled.repairRedelivery, true, '必须走活跃修复的新最终 PR 路径：' + JSON.stringify({ created: assembled.created, repairRedelivery: assembled.repairRedelivery, pr: assembled.record.pr }))
  assert.notEqual(assembled.record.pr.number, alphaOld.pr.number, '旧已合并 PR 必须留存，修复创建新最终 PR')
  const oldPrAfterAssemble = await scene.tool('hive_assemble_final_candidate').execute({ main: scene.mainRef, repo: scene.alphaKey }, scene.execAs(MANAGER_SESSION))
  assert.equal(oldPrAfterAssemble.created, false, '重复候选核对不得再次创建 PR')
  assert.equal(oldPrAfterAssemble.record.pr.number, assembled.record.pr.number)
  assert.equal(oldPrAfterAssemble.repairRedelivery ?? false, false)
  // 新最终 PR 只对 alpha 重新取得策略授权并交付；beta 不重做。
  const newDeliveryReport = await scene.callOrganize({ main: scene.mainRef, repo: scene.alphaKey }, MANAGER_SESSION)
  const newAlphaOutcome = newDeliveryReport.perRepo.find(item => item.repoKey === scene.alphaKey)
  assert.equal(newAlphaOutcome.status, 'delivered', '新候选必须重新交付：' + JSON.stringify(newAlphaOutcome))
  assert.equal(newAlphaOutcome.code, 'DELIVERED')
  assert.equal(newAlphaOutcome.reused, false)
  assert.notEqual(newAlphaOutcome.candidateCommit, alphaOld.approval.candidateCommit)
  assert.equal(newAlphaOutcome.prNumber, assembled.record.pr.number)
  assert.notEqual(newAlphaOutcome.deliveryId, alphaOld.id)
  assert.equal(newDeliveryReport.perRepo.some(item => item.repoKey === scene.betaKey), false, '定向新交付不得触碰 beta')
  const betaAfter = scene.readMainStore().getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.betaKey })
  assert.deepEqual(betaAfter, betaOld, 'beta 交付与回执必须原样保留')
  assert.equal(scene.mergeCallsFor('beta').length, 1, 'beta 不得重新合并')
  assert.equal(scene.mergeCallsFor('alpha').length, 2, 'alpha 仅旧交付 + 一次修复重交付：' + JSON.stringify(scene.ghLog().filter(e => e.api === 'merge')))
  const oldAlphaAfter = scene.readMainStore().getById(alphaOld.id)
  assert.deepEqual(oldAlphaAfter.receipts, alphaOld.receipts, '旧交付回执仍可查')
  assert.equal(oldAlphaAfter.pr.number, alphaOld.pr.number)
  assert.ok(assembled.record.previousFinalPrs?.some(item => item.pr.number === alphaOld.pr.number), '旧最终 PR 记录留存')
  // 新联验必须绑定新交付的固定候选提交。
  const alphaEvidence = await scene.tool('hive_record_joint_evidence').execute({ main: scene.mainRef, jointId: 'J-POST', repo: scene.alphaKey, command: 'npm run joint:post-delivery', exitCode: 0, commit: assembled.record.headCommit, summary: 'alpha 修复后契约联验通过' }, mgrExec)
  assert.equal(alphaEvidence.evidence.exitCode, 0)
  const betaEvidence = await scene.tool('hive_record_joint_evidence').execute({ main: scene.mainRef, jointId: 'J-POST', repo: scene.betaKey, command: 'npm run joint:post-delivery', exitCode: 0, commit: betaOld.approval.candidateCommit, summary: 'beta 后置联验通过（未重做）' }, mgrExec)
  assert.equal(betaEvidence.evidence.exitCode, 0)
  const verifiedSettle = await scene.tool('hive_settle_main_issue').execute({ main: scene.mainRef }, mgrExec)
  assert.equal(verifiedSettle.settled, true, '主管核对新证据后应完成结算：' + JSON.stringify(verifiedSettle))
  assert.equal(scene.mainIssueState(), 'closed')
  const doneRepair = repairs(scene).find(item => item.id === repairId)
  assert.equal(doneRepair.status, 'verified')
  assert.equal(doneRepair.verification.candidateCommit, fix.head)
  assert.equal(doneRepair.verification.deliveryCandidateCommit, assembled.record.headCommit)
  assert.equal(doneRepair.verification.evidence.commit, assembled.record.headCommit)
  assert.equal(doneRepair.verification.review.reviewId, review.id)
  assert.equal(doneRepair.verification.delivery.id, newAlphaOutcome.deliveryId)
  assert.equal(doneRepair.verification.delivery.previousDeliveryId, alphaOld.id)
  assert.equal(scene.mergeCallsFor('beta').length, 1)
  // 重复调用幂等：不重复交付、不重复合入、不产生新回执。
  const repeatDelivery = await scene.callOrganize({ main: scene.mainRef, repo: scene.alphaKey }, MANAGER_SESSION)
  const repeatAlpha = repeatDelivery.perRepo.find(item => item.repoKey === scene.alphaKey)
  assert.equal(repeatAlpha.status, 'delivered')
  assert.equal(repeatAlpha.reused, true, '重复交付核对不得重放：' + JSON.stringify(repeatAlpha))
  assert.equal(repeatAlpha.deliveryId, newAlphaOutcome.deliveryId)
  assert.equal(scene.mergeCallsFor('alpha').length, 2)
  const repeatSettle = await scene.tool('hive_settle_main_issue').execute({ main: scene.mainRef }, mgrExec)
  assert.equal(repeatSettle.settled, true)
  const repeatAssemble = await scene.tool('hive_assemble_final_candidate').execute({ main: scene.mainRef, repo: scene.alphaKey }, scene.execAs(MANAGER_SESSION))
  assert.equal(repeatAssemble.created, false)
  assert.equal(repeatAssemble.record.pr.number, assembled.record.pr.number)
  assert.equal(repairs(scene).length, 1, '修复记录只有一条，不重复创建')
});

test('真实插件入口：原执行者忙时紧急修复排队不发送；原生状态停稳后由下一次失败核对实际接续发送', { timeout: 360000 }, async t => {
  const scene = await deliveredScene(t)
  scene.native.setRunning('session-executor-alpha', true)
  const first = await failAlpha(scene, 1, { repairUrgency: 'urgent' })
  const repairId = first.repair.id
  let repair = repairs(scene).find(item => item.id === repairId)
  assert.equal(repair.status, 'queued-continuation')
  assert.equal(repair.continuity.mode, 'queued-original')
  assert.equal(repair.continuity.urgency, 'urgent')
  assert.equal(repair.queue.position, 1)
  assert.equal(scene.native.prompts.length, 0, '原执行者忙时不得抢发 native prompt')
  scene.native.setRunning('session-executor-alpha', false)
  const resumed = await failAlpha(scene, 1, { repairUrgency: 'urgent' })
  assert.equal(resumed.repair.dispatched, true, JSON.stringify(resumed.repair))
  repair = repairs(scene).find(item => item.id === repairId)
  assert.equal(repair.status, 'repair-sent')
  assert.equal(scene.native.prompts.filter(item => item.sessionId === 'session-executor-alpha').length, 1, '真实接续只发送一次')
  assert.equal(scene.native.prompts.some(item => item.sessionId === 'session-executor-beta'), false)
})

test('真实插件入口：执行授权被停止门闩撤回时拒绝派发修复；解除后重新核对才发送', { timeout: 360000 }, async t => {
  const scene = await deliveredScene(t)
  const host = getHostEntry('dsh-ghost-hive')
  const execution = host.executionStore.getByIssue(scene.alphaKey, 71)
  host.executionStore.update(execution.id, next => { next.manualGate = { active: true, code: 'MANUAL_STOP', reason: '合成撤权', at: '2026-12-26T04:00:00.000Z' } })
  const blocked = await failAlpha(scene)
  const repairId = blocked.repair.id
  let repair = repairs(scene).find(item => item.id === repairId)
  assert.equal(repair.status, 'dispatch-blocked')
  assert.equal(repair.dispatch.reason, 'manual-gate')
  assert.equal(scene.native.prompts.length, 0, '撤权后不得发送')
  host.executionStore.update(execution.id, next => { next.manualGate = null })
  const resumed = await failAlpha(scene)
  assert.equal(resumed.repair.dispatched, true, JSON.stringify(resumed.repair))
  repair = repairs(scene).find(item => item.id === repairId)
  assert.equal(repair.status, 'repair-sent')
  assert.equal(scene.native.prompts.filter(item => item.sessionId === 'session-executor-alpha').length, 1)
})

test('同账号再次人工关闭子单，原集成回执不能授权后置返修或转交', { timeout: 240000 }, async t => {
  const scene = await deliveredScene(t)
  const file = path.join(scene.temp, 'issues.json')
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  const alpha = doc.issues.find(item => item.repo === 'alpha' && item.number === 71)
  assert.equal(alpha.state, 'closed')
  alpha.events.push({ ...alpha.events.at(-1), id: doc.nextEventId++ })
  fs.writeFileSync(file, JSON.stringify(doc))
  const result = await failAlpha(scene)
  assert.equal(result.repair.dispatched, false)
  assert.equal(result.repair.reason, 'repair-close-unverified')
  scene.native.ensureSession('session-executor-new', scene.repos.alpha.worktreePath, { origin: 'hive-executor' })
  await assert.rejects(scene.tool('hive_handover_issue').execute({ reference: 'acme-org/alpha#71', toSessionId: 'session-executor-new', kind: 'user-designated' }, scene.execAs(MANAGER_SESSION)), { code: 'ISSUE_CLOSED_ON_GITHUB' })
  assert.equal(scene.native.prompts.some(p => p.text.includes('HIVE-POST-DELIVERY-REPAIR')), false)
  assert.equal(scene.mainIssueState(), 'open')
})

test('真实插件入口：原执行者忙时经 hive_handover_issue 正式转交，新执行者实际收到修复并沿用原现场，旧回执不变', { timeout: 360000 }, async t => {
  const scene = await deliveredScene(t)
  scene.native.setRunning('session-executor-alpha', true)
  const first = await failAlpha(scene, 1, { repairUrgency: 'urgent' })
  const repairId = first.repair.id
  assert.equal(repairs(scene).find(item => item.id === repairId).status, 'queued-continuation')
  scene.native.ensureSession('session-executor-new', scene.repos.alpha.worktreePath, { origin: 'hive-executor' })
  const moved = await scene.tool('hive_handover_issue').execute({ reference: 'acme-org/alpha#71', toSessionId: 'session-executor-new', kind: 'user-designated', reason: '原执行者忙，正式转交急修' }, scene.execAs(MANAGER_SESSION))
  assert.equal(moved.handover.toSessionId, 'session-executor-new')
  assert.equal(moved.handover.delivery.outcome, 'accepted')
  assert.equal(moved.execution.sessionId, 'session-executor-new')
  assert.ok(moved.postDeliveryRepair?.some(item => item.repairId === repairId && item.dispatched === true && item.status === 'repair-sent'), JSON.stringify(moved.postDeliveryRepair))
  const repair = repairs(scene).find(item => item.id === repairId)
  assert.equal(repair.continuity.mode, 'transferred')
  assert.equal(repair.continuity.assigneeSessionId, 'session-executor-new')
  assert.equal(repair.continuity.originalExecutorSessionId, 'session-executor-alpha')
  assert.equal(repair.continuity.transfers[0].handoverId, moved.handover.id)
  assert.ok(scene.native.prompts.some(item => item.sessionId === 'session-executor-new' && item.text.includes('HIVE-POST-DELIVERY-REPAIR') && item.text.includes(repairId)))
  assert.equal(scene.native.prompts.some(item => item.sessionId === 'session-executor-alpha' && item.text.includes('HIVE-POST-DELIVERY-REPAIR')), false, '旧执行者不得收到修复指令')
  assert.equal(scene.native.prompts.some(item => item.sessionId === 'session-executor-beta'), false)
})


async function advanceAlphaRepairIntegrated(scene) {
  const oldMain = scene.readMainStore()
  const alphaOld = oldMain.getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.alphaKey })
  const betaOld = oldMain.getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.betaKey })
  const first = await failAlpha(scene)
  assert.equal(first.repair?.dispatched, true, '原执行者应立即收到首轮修复：' + JSON.stringify(first.repair))
  const repairId = first.repair.id
  const fix = await commitNewAlpha(scene)
  const run = scene.native.recordTestRun({ repoName: 'alpha', command: 'node --version', exitCode: 0, head: fix.head })
  const host = getHostEntry('dsh-ghost-hive')
  const liveExec = host.executionStore.getByIssue(scene.alphaKey, scene.repos.alpha.childNumber)
  if (liveExec.seats.at(-1)?.status === 'held') host.executionStore.releaseSeat(liveExec.id, { reason: 'fixture: native repair turn settled', evidence: { deliveryId: liveExec.seats.at(-1).deliveryId } })
  const started = await scene.tool('hive_start_issue_review').execute({ reference: 'acme-org/alpha#71', reviewer: 'session-reviewer-alpha' }, scene.execAs(MANAGER_SESSION))
  const review = started.record ?? scene.reviewStore.getById(scene.reviewStore.getLatestByIssue(scene.alphaKey, 71)?.id)
  assert.equal(review.currentCandidate.commit, fix.head)
  const axes = Object.fromEntries(['requirements','scope','acceptance-evidence','standards','duplicate-implementation','regression'].map(key => [key, { checked: true, evidence: 'e2e ' + key }]))
  const submitted = await scene.tool('hive_submit_review_round').execute({ reviewId: review.id, axes, findings: [], tests: [{ command: 'node --version', nativeSeq: run.seq, summary: '新候选契约测试通过' }], skills: [] }, scene.execAs('session-reviewer-alpha'))
  assert.equal(submitted.verdict, 'pass')
  assert.equal(repairs(scene).find(item => item.id === repairId).status, 'review-passed')
  const alphaRepo = scene.repos.alpha
  const iteration = host.iterationStore.list().find(item => item.repoKey === scene.alphaKey)
  const remoteTip = (await alphaRepo.exec('git', ['--git-dir', alphaRepo.remote, 'rev-parse', 'refs/heads/' + iteration.branch], {})).stdout.trim()
  await alphaRepo.exec('git', ['-C', alphaRepo.checkout, 'update-ref', 'refs/heads/' + iteration.branch, remoteTip], {})
  const alphaRef = 'acme-org/alpha#71'
  const execPr = await scene.tool('hive_create_execution_pr').execute({ main: alphaRef }, scene.execAs(MANAGER_SESSION))
  assert.equal(execPr.record.status, 'created', JSON.stringify(execPr.record.lastError ?? execPr.record.status))
  const execMerge = await scene.tool('hive_merge_execution_pr').execute({ main: alphaRef }, scene.execAs(MANAGER_SESSION))
  assert.equal(execMerge.record.status, 'merged', JSON.stringify(execMerge.record.lastError ?? execMerge.record.status))
  const issueDocPath = path.join(scene.temp, 'issues.json')
  const issueDoc = JSON.parse(fs.readFileSync(issueDocPath, 'utf8'))
  const childIssue = issueDoc.issues.find(item => item.repo === 'alpha' && item.number === 71)
  childIssue.state = 'open'; childIssue.closedAt = null
  fs.writeFileSync(issueDocPath, JSON.stringify(issueDoc, null, 2))
  const childSettled = await scene.tool('hive_settle_integration_merge').execute({ main: alphaRef, mergeId: execMerge.record.id }, scene.execAs(MANAGER_SESSION))
  assert.equal(childSettled.record.status, 'closed', JSON.stringify(childSettled.record.lastError ?? childSettled.record.status))
  return { repairId, review, fix, alphaOld, betaOld }
}

test('复审阻断②：修复新最终 PR 回执丢失且列表暂空时不重发不写台账，查回同候选后接续交付联验与核对', { timeout: 360000 }, async t => {
  const scene = await deliveredScene(t)
  const { alphaOld, betaOld } = await advanceAlphaRepairIntegrated(scene)
  scene.setPrFault({ dropRepairCreateReply: true })
  await assert.rejects(
    () => scene.tool('hive_assemble_final_candidate').execute({ main: scene.mainRef, repo: scene.alphaKey }, scene.execAs(MANAGER_SESSION)),
    /FINAL_PR_UNVERIFIED_PENDING/,
  )
  assert.equal(scene.prFaultDropCount(), 1, '首次创建应在远端落地一次后丢回执')
  const fakeStore = JSON.parse(fs.readFileSync(path.join(scene.temp, 'fake-gh-store.json'), 'utf8'))
  const landed = fakeStore.prs.filter(pr => pr.headRef.includes('-repair-') && pr.base === 'dev')
  assert.equal(landed.length, 1, '修复新最终 PR 已真实存在于远端假 GH 存储')
  const landedNumber = landed[0].number
  const candFile = path.join(scene.stateDir, 'final-candidates.json')
  scene.setPrFault({ hideRepairPrList: true })
  const candBefore = fs.readFileSync(candFile, 'utf8')
  for (let i = 0; i < 3; i++) {
    await assert.rejects(
      () => scene.tool('hive_assemble_final_candidate').execute({ main: scene.mainRef, repo: scene.alphaKey }, scene.execAs(MANAGER_SESSION)),
      /FINAL_PR_UNVERIFIED_PENDING/,
    )
  }
  assert.equal(scene.ghLog().filter(item => item.api === 'create' && String(item.head).includes('-repair-')).length, 1, '列表暂空重试零额外 PR 创建')
  assert.equal(fs.readFileSync(candFile, 'utf8'), candBefore, '列表暂空重试零候选台账写入')
  scene.setPrFault({})
  const assembled = await scene.tool('hive_assemble_final_candidate').execute({ main: scene.mainRef, repo: scene.alphaKey }, scene.execAs(MANAGER_SESSION))
  assert.equal(assembled.repairRedelivery, true, JSON.stringify({ created: assembled.created, pr: assembled.record.pr }))
  assert.equal(assembled.record.pr.number, landedNumber, '必须查回原已落地的修复 PR')
  assert.notEqual(assembled.record.pr.number, alphaOld.pr.number)
  assert.equal(scene.ghLog().filter(item => item.api === 'create' && String(item.head).includes('-repair-')).length, 1, '恢复后也不新增 PR')
  const repeatAssemble = await scene.tool('hive_assemble_final_candidate').execute({ main: scene.mainRef, repo: scene.alphaKey }, scene.execAs(MANAGER_SESSION))
  assert.equal(repeatAssemble.created, false)
  assert.equal(repeatAssemble.record.pr.number, landedNumber)
  const newDeliveryReport = await scene.callOrganize({ main: scene.mainRef, repo: scene.alphaKey }, MANAGER_SESSION)
  const newAlphaOutcome = newDeliveryReport.perRepo.find(item => item.repoKey === scene.alphaKey)
  assert.equal(newAlphaOutcome.status, 'delivered', JSON.stringify(newAlphaOutcome))
  assert.equal(newAlphaOutcome.prNumber, landedNumber)
  assert.deepEqual(scene.readMainStore().getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.betaKey }), betaOld)
  const mgrExec = { agent: { id: MANAGER_SESSION, session: { id: MANAGER_SESSION, header: { cwd: scene.repos.service.checkout }, readEvents: async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '核验修复后的整体交付' }] } }] } }, signal: new AbortController().signal }
  const alphaEv = await scene.tool('hive_record_joint_evidence').execute({ main: scene.mainRef, jointId: 'J-POST', repo: scene.alphaKey, command: 'npm run joint:post-delivery', exitCode: 0, commit: assembled.record.headCommit, summary: '修复后联验通过' }, mgrExec)
  assert.equal(alphaEv.evidence.exitCode, 0)
  await scene.tool('hive_record_joint_evidence').execute({ main: scene.mainRef, jointId: 'J-POST', repo: scene.betaKey, command: 'npm run joint:post-delivery', exitCode: 0, commit: betaOld.approval.candidateCommit, summary: 'beta 原版本联验' }, mgrExec)
  const successor = 'session-manager-successor'
  const host = getHostEntry('dsh-ghost-hive')
  host.store.replaceManagerSession({ spaceId: scene.spaceId, sessionId: successor, expectedSessionId: MANAGER_SESSION })
  host.intakeStore.reassignMainSession({ spaceId: scene.spaceId, fromSessionId: MANAGER_SESSION, toSessionId: successor })
  scene.sceneState.managerId = successor
  scene.native.ensureSession(successor, scene.repos.service.checkout, { origin: 'manager' })
  const settle = scene.tool('hive_settle_main_issue')
  await assert.rejects(settle.execute({ main: scene.mainRef }, mgrExec), /主会话|主管|权限|授权/)
  assert.equal(scene.mainIssueState(), 'open')
  const replacement = scene.execAs(successor)
  replacement.agent.session.readEvents = mgrExec.agent.session.readEvents
  const verifiedSettle = await settle.execute({ main: scene.mainRef }, replacement)
  assert.equal(verifiedSettle.settled, true, JSON.stringify(verifiedSettle.remainingReasons))
  const completed = repairs(scene).find(item => item.repoKey === scene.alphaKey)
  assert.equal(completed.openedBySessionId, MANAGER_SESSION)
  assert.equal(completed.verification.verifiedBy, successor)
  assert.equal(scene.mainIssueState(), 'closed')
})

test('复审阻断①A：名额被另一单占满时不登记假席位不发送，释放后由真实 capacity tick 自动补位一次', { timeout: 240000 }, async t => {
  const scene = await deliveredScene(t, { capacity: 1 })
  const host = getHostEntry('dsh-ghost-hive')
  assert.ok(host.capacityService && host.capacityBackfill, '真实容量服务与 backfill 必须存在')
  assert.equal(host.capacityBackfill.snapshot().capacity, 1, '测试名额上限应为 1')
  const betaExec = host.executionStore.getByIssue(scene.betaKey, scene.repos.beta.childNumber)
  if (betaExec.seats.at(-1)?.status === 'held') host.executionStore.releaseSeat(betaExec.id, { reason: 'fixture: pre-test release', evidence: {} })
  const betaIntake = scene.intakeStore.getTakeover({ repoKey: scene.betaKey, number: scene.repos.beta.childNumber })
  const occupied = host.executionStore.acquireSeat({ space: { id: scene.spaceId }, intake: betaIntake, slot: { slotId: 'other-ticket-occupies-capacity', status: 'granted', spaceId: scene.spaceId, issueKey: betaIntake.repoKey + '#' + betaIntake.number, resources: ['worktree:' + scene.repos.beta.worktreePath] } })
  assert.equal(occupied.seat.status, 'held')
  assert.equal(host.capacityBackfill.snapshot().free, 0, '另一单必须真实占满名额')
  const alphaBefore = host.executionStore.getByIssue(scene.alphaKey, scene.repos.alpha.childNumber)
  const seatsBefore = alphaBefore.seats.length
  const first = await failAlpha(scene, 1, { repairUrgency: 'urgent' })
  const repairId = first.repair.id
  assert.equal(first.repair.dispatched, false, JSON.stringify(first.repair))
  assert.equal(first.repair.status, 'queued-continuation', JSON.stringify(repairs(scene).at(-1).dispatch))
  const repairPrompts = () => scene.native.prompts.filter(p => p.text.includes('HIVE-POST-DELIVERY-REPAIR'))
  assert.equal(repairPrompts().length, 0, '名额占满时不得发送修复 prompt')
  assert.equal(host.executionStore.getByIssue(scene.alphaKey, scene.repos.alpha.childNumber).seats.length, seatsBefore, '名额占满时不得新增伪造席位')
  await host.capacityService.tick()
  assert.equal(repairPrompts().length, 0, '容量仍满时真实 tick 也不投')
  host.executionStore.releaseSeat(occupied.record.id, { reason: 'other-ticket-released-seat', evidence: { slotId: occupied.seat.slotId } })
  assert.equal(host.capacityBackfill.snapshot().free, 1)
  await host.capacityService.tick()
  const after = repairs(scene).find(r => r.id === repairId)
  assert.equal(after.status, 'repair-sent', '释放后真实 tick 必须自动补位投递：' + JSON.stringify(after.dispatch))
  assert.equal(repairPrompts().length, 1)
  const seatAfter = host.executionStore.getByIssue(scene.alphaKey, scene.repos.alpha.childNumber).seats.at(-1)
  assert.ok(seatAfter.resources.some(r => r.includes(scene.repos.alpha.worktreePath)), '修复席位资源必须包含真实工作树资源而非空数组：' + JSON.stringify(seatAfter))
  await host.capacityService.tick()
  assert.equal(repairPrompts().length, 1, '后续 tick 不得重复发送')
})

test('复审阻断①B：最新 start 授权被 forbid 时不投，unforbid 后由真实 capacity tick 自动接续一次', { timeout: 240000 }, async t => {
  const scene = await deliveredScene(t)
  const host = getHostEntry('dsh-ghost-hive')
  await scene.policy('forbid repo:' + scene.alphaKey + ' start')
  const first = await failAlpha(scene)
  const repairId = first.repair.id
  assert.equal(first.repair.dispatched, false, JSON.stringify(first.repair))
  assert.equal(first.repair.status, 'dispatch-blocked')
  const repairPrompts = () => scene.native.prompts.filter(p => p.text.includes('HIVE-POST-DELIVERY-REPAIR'))
  assert.equal(repairPrompts().length, 0)
  await host.capacityService.tick()
  assert.equal(repairPrompts().length, 0, 'forbid 未解除时自动 tick 仍不得投递')
  await scene.policy('unforbid repo:' + scene.alphaKey + ' start')
  await host.capacityService.tick()
  assert.equal(repairs(scene).find(r => r.id === repairId).status, 'repair-sent', JSON.stringify(repairs(scene).at(-1).dispatch))
  assert.equal(repairPrompts().length, 1, 'unforbid 后 tick 自动接续且只发一次')
  await host.capacityService.tick()
  assert.equal(repairPrompts().length, 1)
})

test('复审阻断①C：原执行会话空闲但 cwd 已切到其他工单路径时不投，路径恢复后 tick 自动接续一次', { timeout: 240000 }, async t => {
  const scene = await deliveredScene(t)
  const host = getHostEntry('dsh-ghost-hive')
  scene.native.sessions.get('session-executor-alpha').cwd = scene.repos.beta.worktreePath
  const first = await failAlpha(scene)
  const repairId = first.repair.id
  assert.equal(first.repair.dispatched, false, JSON.stringify(first.repair))
  const repairPrompts = () => scene.native.prompts.filter(p => p.text.includes('HIVE-POST-DELIVERY-REPAIR'))
  assert.equal(repairPrompts().length, 0, '会话 cwd 与登记工作树不符时即使空闲也不得发送')
  await host.capacityService.tick()
  assert.equal(repairPrompts().length, 0)
  scene.native.sessions.get('session-executor-alpha').cwd = scene.repos.alpha.worktreePath
  await host.capacityService.tick()
  assert.equal(repairs(scene).find(r => r.id === repairId).status, 'repair-sent', 'cwd 恢复匹配后真实 tick 自动接续')
  assert.equal(repairPrompts().length, 1)
  await host.capacityService.tick()
  assert.equal(repairPrompts().length, 1)
})
