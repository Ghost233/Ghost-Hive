import { resumeManagement } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { openWorkRecordStore } from '../../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { buildOwnerDeliveryScene, MANAGER_SESSION, OWNER_ALPHA, OWNER_BETA, OWNER_GAMMA } from '../fixtures/owner-delivery-scene.mjs'
import { openMainSettleStore, MainSettleStoreError } from '../../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { authorizeRepoDeliveryByPreset, deliverApprovedRepo, settleMainIssue } from '../../plugin/dsh-ghost-hive/lib/main-settle.js'
import { organizeRepoFormalDelivery } from '../../plugin/dsh-ghost-hive/lib/integration/owner-delivery.js'
import { createGhIntegrationMergeAdapter } from '../../plugin/dsh-ghost-hive/lib/integration-merge-adapter.js'
import { createGhIntegrationSettleAdapter } from '../../plugin/dsh-ghost-hive/lib/integration-settle-adapter.js'
import { openStartAuthorizationStore } from '../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'

let seq = 0
const SHA_ZERO = '0'.repeat(40)
const SHA_B = 'b'.repeat(40)

async function makeScene(t, options = {}) {
  const temp = '/tmp/ghost-hive-h124-' + process.pid + '-' + (++seq)
  const envSnapshot = { ...process.env }
  let scene
  try {
    scene = await buildOwnerDeliveryScene({ temp, ...options })
  } catch (error) {
    for (const k of Object.keys(process.env)) if (!(k in envSnapshot)) delete process.env[k]
    Object.assign(process.env, envSnapshot)
    fs.rmSync(temp, { recursive: true, force: true })
    throw error
  }
  t.after(async () => { await scene.cleanup() })
  await resumeManagement(scene.tool('hive_lifecycle'), MANAGER_SESSION, scene.repos.service.checkout)
  return scene
}

async function allowRepo(scene, name) {
  const repoKey = scene.repos[name].repoKey
  await scene.policy('set repo:' + repoKey + ' merge allowlist')
  await scene.policy('allow repo:' + repoKey + ' merge ' + repoKey + '@dev')
  return repoKey
}

function rowOf(report, repoKey) {
  const found = report.perRepo.find(item => item.repoKey === repoKey)
  assert.ok(found, 'expected perRepo row for ' + repoKey + ' in ' + JSON.stringify(report.perRepo))
  return found
}

async function expectCode(fn, code) {
  let caught = null
  try { await fn() } catch (error) { caught = error }
  assert.ok(caught, 'expected rejection with code ' + code + ' (resolved without error)')
  assert.equal(caught.code, code, 'expected code ' + code + ', got ' + caught.code + ': ' + caught.message)
  return caught
}

async function devTip(scene, name) {
  return (await scene.git(scene.repos[name].remote, ['rev-parse', 'refs/heads/dev'], scene.env)).trim()
}

async function registerJoint(scene, args) {
  return scene.tool('hive_register_joint').execute(args, scene.execAs(MANAGER_SESSION))
}

async function recordJoint(scene, args, sessionId = MANAGER_SESSION) {
  return scene.tool('hive_record_joint_evidence').execute(args, scene.execAs(sessionId))
}

// ---------- Store-level strict source validation ----------

test('main-settle-store: preset-policy 严格校验来源、拒绝伪造用户回合字段并要求证据与候选/目标一致', () => {
  const file = '/tmp/h124-store-unit-' + process.pid + '-' + Date.now() + '.json'
  try {
    const store = openMainSettleStore(file)
    const base = {
      spaceId: 'space-1', mainKey: 'github.com/acme-org/service', mainNumber: 60, repoKey: 'github.com/acme-org/alpha',
      candidateId: 'cand-1', pr: { number: 1001, url: 'https://github.com/acme-org/alpha/pull/1001' },
      approval: {
        candidateCommit: 'a'.repeat(40), targetBranch: 'dev', approvedBy: 'alice', approvedAt: new Date().toISOString(),
        instruction: 'preset',
        source: {
          kind: 'preset-policy', policyRevision: 2, mode: 'allowlist', reason: 'allowlist hit', evaluatedAt: new Date().toISOString(),
          evidence: { reviewId: 'r1', reviewRound: 1, prNumber: 1001, candidateCommit: 'a'.repeat(40), targetBranch: 'dev', releaseId: 'cand-1' },
        },
      },
      target: { branch: 'dev', head: 'c'.repeat(40), verifiedAt: new Date().toISOString() },
    }
    const ok = store.approve(base)
    assert.equal(ok.approval.source.kind, 'preset-policy')
    assert.equal(ok.approval.source.sessionId, undefined)
    assert.equal(openMainSettleStore(file).getActiveByRepo({ spaceId: 'space-1', mainKey: base.mainKey, mainNumber: 60, repoKey: base.repoKey }).id, ok.id)
    assert.throws(() => store.approve({ ...base, supersedes: ok.id, approval: { ...base.approval, source: { ...base.approval.source, sessionId: MANAGER_SESSION, seq: 1, at: new Date().toISOString() } } }), MainSettleStoreError)
    assert.throws(() => store.approve({ ...base, supersedes: ok.id, approval: { ...base.approval, source: { ...base.approval.source, evidence: { ...base.approval.source.evidence, candidateCommit: 'd'.repeat(40) } } } }), MainSettleStoreError)
    assert.throws(() => store.approve({ ...base, supersedes: ok.id, approval: { ...base.approval, source: { ...base.approval.source, evidence: { ...base.approval.source.evidence, targetBranch: 'main' } } } }), MainSettleStoreError)
    assert.throws(() => store.approve({ ...base, supersedes: ok.id, approval: { ...base.approval, source: { kind: 'synthetic' } } }), MainSettleStoreError)
  } finally { fs.rmSync(file, { force: true }) }
})

// ---------- #124 E2E through real apply + defineTool ----------

test('验收1+3+5: 不同授权档位下可独立交付仓先行，负责人本仓先行后主管无需重复发起，已成功不重放且关单仅一次', { timeout: 240000 }, async t => {
  const scene = await makeScene(t, { businessNames: ['alpha', 'beta', 'gamma'] })
  await scene.policy('set global merge manual')
  await scene.policy('set repo:' + scene.alphaKey + ' merge model')
  scene.sceneState.modelDecision = { [scene.alphaKey]: 'allow' }

  const r1 = await scene.callOrganize({ main: scene.mainRef }, OWNER_ALPHA)
  assert.equal(r1.kind, 'repo-owner')
  assert.equal(r1.perRepo.length, 1, '负责人只编排本仓')
  const a1 = rowOf(r1, scene.alphaKey)
  assert.equal(a1.status, 'delivered', JSON.stringify(a1))
  assert.equal(a1.delivered, true)
  assert.equal(a1.reused, false)
  assert.ok(a1.deliveryId && a1.mergeCommit && a1.prNumber === scene.repos.alpha.candidate.pr.number)
  assert.equal(r1.closed, false)
  assert.equal(r1.managerAcceptanceReady, false)
  assert.equal(r1.overallStatus, 'partial')
  assert.equal(scene.mainIssueState(), 'open')
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
  assert.equal(scene.mergeCallsFor('beta').length, 0)
  assert.equal(await devTip(scene, 'alpha'), a1.mergeCommit)
  const alphaRecord = scene.readMainStore().getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.alphaKey })
  assert.equal(alphaRecord.approval.source.kind, 'preset-policy')
  assert.equal(alphaRecord.approval.source.mode, 'model')
  assert.equal(alphaRecord.approval.source.evidence.candidateCommit, scene.repos.alpha.candidate.headCommit)

  await expectCode(() => scene.callOrganize({ main: scene.mainRef, repo: 'acme-org/beta' }, OWNER_ALPHA), 'OWNER_REPO_MISMATCH')
  assert.equal(scene.mergeCallsFor('beta').length, 0)

  const rBetaWait = await scene.callOrganize({ main: scene.mainRef }, OWNER_BETA)
  assert.equal(rowOf(rBetaWait, scene.betaKey).status, 'waiting')
  assert.equal(rowOf(rBetaWait, scene.betaKey).code, 'MERGE_POLICY_CONFIRM_REQUIRED')
  assert.equal(scene.mergeCallsFor('beta').length, 0)

  await allowRepo(scene, 'beta')
  const rBetaOk = await scene.callOrganize({ main: scene.mainRef }, OWNER_BETA)
  assert.equal(rowOf(rBetaOk, scene.betaKey).status, 'delivered', JSON.stringify(rBetaOk.perRepo))
  assert.equal(scene.mergeCallsFor('beta').length, 1)
  assert.equal(rBetaOk.closed, false, 'gamma 尚未交付，主单不关')
  assert.equal(rBetaOk.managerAcceptanceReady, false)

  const rMgrPartial = await scene.callOrganize({ main: scene.mainRef }, MANAGER_SESSION)
  assert.equal(rMgrPartial.kind, 'manager')
  assert.equal(rowOf(rMgrPartial, scene.alphaKey).status, 'delivered')
  assert.equal(rowOf(rMgrPartial, scene.alphaKey).reused, true)
  assert.equal(rowOf(rMgrPartial, scene.betaKey).reused, true)
  assert.equal(rowOf(rMgrPartial, scene.repos.gamma.repoKey).status, 'waiting')
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
  assert.equal(scene.mergeCallsFor('beta').length, 1)
  assert.equal(scene.mainIssueState(), 'open')

  await allowRepo(scene, 'gamma')
  const rMgrAll = await scene.callOrganize({ main: scene.mainRef }, MANAGER_SESSION)
  assert.equal(rowOf(rMgrAll, scene.repos.gamma.repoKey).status, 'delivered')
  assert.equal(rowOf(rMgrAll, scene.alphaKey).reused, true)
  assert.equal(rMgrAll.closed, true)
  assert.equal(rMgrAll.managerAcceptanceReady, true)
  assert.equal(rMgrAll.overallStatus, 'manager-acceptance')
  assert.equal(scene.mainIssueState(), 'closed')
  assert.equal(scene.closeMainCalls().length, 1)
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
  assert.equal(scene.mergeCallsFor('beta').length, 1)
  assert.equal(scene.mergeCallsFor('gamma').length, 1)

  const rRepeat = await scene.callOrganize({ main: scene.mainRef }, MANAGER_SESSION)
  assert.equal(rRepeat.closed, true)
  assert.equal(scene.closeMainCalls().length, 1)
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
  assert.equal(scene.mergeCallsFor('beta').length, 1)
  assert.equal(scene.mergeCallsFor('gamma').length, 1)
  assert.equal(await scene.assertCheckoutReadOnly(), true)
  assert.deepEqual(scene.networkRefusals(), [])
})

test('验收1: 同步要求与存在不兼容时对应仓等待、兼容仓先行；旧候选 pin 与 forbid 拒绝', { timeout: 240000 }, async t => {
  const scene = await makeScene(t)
  await scene.policy('set global merge manual')
  await allowRepo(scene, 'alpha')
  await allowRepo(scene, 'beta')

  // 参数 syncSatisfied:true 不能自证同步已满足：调用方只能追加更严格同步要求，无可核实落盘证据时本仓等待。
  const r1 = await scene.callOrganize({ main: scene.mainRef, syncRequired: true, syncSatisfied: true }, MANAGER_SESSION)
  assert.equal(rowOf(r1, scene.alphaKey).status, 'waiting')
  assert.equal(rowOf(r1, scene.alphaKey).code, 'SYNC_REQUIRED_PENDING')
  assert.equal(rowOf(r1, scene.betaKey).status, 'waiting')
  assert.equal(rowOf(r1, scene.betaKey).code, 'SYNC_REQUIRED_PENDING')
  assert.equal(scene.mergeCallsFor('alpha').length, 0)
  assert.equal(scene.mergeCallsFor('beta').length, 0)

  // 不同授权/条件：alpha 无同步要求先行交付，beta 声明不兼容等待。
  const r2 = await scene.callOrganize({ main: scene.mainRef, incompatibilities: [scene.betaKey] }, MANAGER_SESSION)
  assert.equal(rowOf(r2, scene.alphaKey).status, 'delivered', JSON.stringify(r2.perRepo))
  assert.equal(rowOf(r2, scene.betaKey).status, 'waiting')
  assert.equal(rowOf(r2, scene.betaKey).code, 'INCOMPATIBLE_PENDING')
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
  assert.equal(scene.mergeCallsFor('beta').length, 0)

  const rPin = await scene.callOrganize({ main: scene.mainRef, candidate: SHA_ZERO }, MANAGER_SESSION)
  assert.equal(rowOf(rPin, scene.betaKey).status, 'rejected')
  assert.equal(rowOf(rPin, scene.betaKey).code, 'CANDIDATE_MOVED_SINCE_APPROVAL')
  assert.equal(scene.mergeCallsFor('beta').length, 0)
  assert.equal(scene.readMainStore().getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.betaKey }), undefined)

  await scene.policy('forbid repo:' + scene.betaKey + ' merge')
  const rForbid = await scene.callOrganize({ main: scene.mainRef, repo: 'acme-org/beta' }, MANAGER_SESSION)
  assert.equal(rowOf(rForbid, scene.betaKey).status, 'held')
  assert.equal(rowOf(rForbid, scene.betaKey).code, 'MERGE_FORBIDDEN_BY_POLICY')
  assert.equal(scene.mergeCallsFor('beta').length, 0)
})

test('验收1写前TOCTOU: preset 批准后候选变动或政策改为禁止，合入写封条前复核拒绝（零封条零远端 merge）', { timeout: 240000 }, async t => {
  const scene = await makeScene(t)
  const repoKey = scene.alphaKey
  const localPolicy = openStartAuthorizationStore({ filePath: scene.temp + '/toctou-policy.json' })
  localPolicy.setMode({ scope: 'global', id: null }, 'allowlist', { action: 'merge' })
  localPolicy.addAllow({ scope: 'global', id: null }, repoKey + '@dev', { action: 'merge' })
  const mergeAdapter = createGhIntegrationMergeAdapter({ exec: scene.execFileAsync, env: scene.env })
  const issueAdapter = createGhIntegrationSettleAdapter({ exec: scene.execFileAsync, env: scene.env })
  const approved = await authorizeRepoDeliveryByPreset({
    space: scene.space, intake: scene.mainIntake, intakeStore: scene.intakeStore, repoKey,
    candidateStore: scene.candidateStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore,
    mergeAdapter, authorizationStore: localPolicy, jointSource: null, exec: scene.execFileAsync,
  })
  assert.equal(approved.record.status, 'approved')

  localPolicy.setForbidden({ scope: 'global', id: null }, true, { action: 'merge' })
  await expectCode(() => deliverApprovedRepo({
    space: scene.space, intake: scene.mainIntake, intakeStore: scene.intakeStore, repoKey,
    candidateStore: scene.candidateStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore,
    mergeAdapter, issueAdapter, exec: scene.execFileAsync, jointSource: null, authorizationStore: localPolicy,
  }), 'MERGE_FORBIDDEN_BY_POLICY')
  assert.equal(scene.mergeCallsFor('alpha').length, 0)
  assert.equal(scene.readMainStore().getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey }).pendingWrite, null)

  localPolicy.setForbidden({ scope: 'global', id: null }, false, { action: 'merge' })
  localPolicy.setMode({ scope: 'global', id: null }, 'manual', { action: 'merge' })
  await expectCode(() => deliverApprovedRepo({
    space: scene.space, intake: scene.mainIntake, intakeStore: scene.intakeStore, repoKey,
    candidateStore: scene.candidateStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore,
    mergeAdapter, issueAdapter, exec: scene.execFileAsync, jointSource: null, authorizationStore: localPolicy,
  }), 'MERGE_POLICY_CONFIRM_REQUIRED')
  assert.equal(scene.readMainStore().getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey }).pendingWrite, null)

  scene.candidateStore.update(scene.repos.alpha.candidate.id, next => { next.headCommit = SHA_B })
  await expectCode(() => deliverApprovedRepo({
    space: scene.space, intake: scene.mainIntake, intakeStore: scene.intakeStore, repoKey,
    candidateStore: scene.candidateStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore,
    mergeAdapter, issueAdapter, exec: scene.execFileAsync, jointSource: null, authorizationStore: localPolicy,
  }), 'CANDIDATE_MOVED_SINCE_APPROVAL')
  assert.equal(scene.mergeCallsFor('alpha').length, 0)
  assert.equal(await scene.assertCheckoutReadOnly(), true)
})

test('验收1+3: model 档逐仓判定——model deny 本仓拒绝、model allow 另一仓独立交付；全局 forbid 优先于 allowlist', { timeout: 240000 }, async t => {
  const scene = await makeScene(t)
  await scene.policy('set global merge manual')
  await scene.policy('set repo:' + scene.alphaKey + ' merge model')
  await scene.policy('set repo:' + scene.betaKey + ' merge model')
  scene.sceneState.modelDecision = { [scene.alphaKey]: 'allow', [scene.betaKey]: 'deny' }

  const rMgr = await scene.callOrganize({ main: scene.mainRef, candidatePins: [scene.alphaKey + '=' + scene.repos.alpha.candidate.headCommit] }, MANAGER_SESSION)
  assert.equal(rowOf(rMgr, scene.alphaKey).status, 'delivered', JSON.stringify(rMgr.perRepo))
  assert.equal(rowOf(rMgr, scene.betaKey).delivered, false)
  assert.ok(['held', 'waiting'].includes(rowOf(rMgr, scene.betaKey).status))
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
  assert.equal(scene.mergeCallsFor('beta').length, 0)

  await allowRepo(scene, 'alpha')
  await scene.policy('forbid global merge')
  const rGlobalForbid = await scene.callOrganize({ main: scene.mainRef, repo: 'acme-org/alpha' }, MANAGER_SESSION)
  assert.equal(rowOf(rGlobalForbid, scene.alphaKey).delivered, true, 'alpha 已成功交付只读复用，不受新策略影响')
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
  assert.equal(scene.mergeCallsFor('beta').length, 0)
})

test('验收1+3写前复核补充: 批准后由 preset 变为 forbid 时，organize 在写封条前拒绝且已成功仓不重放', { timeout: 240000 }, async t => {
  const scene = await makeScene(t, { businessNames: ['alpha'] })
  await scene.policy('set global merge manual')
  await allowRepo(scene, 'alpha')
  // alpha 已有 native-user-turn 以外的 preset 批准：先用 preset 批准 alpha 再 revoke 策略后调用 organize
  const localPolicy = openStartAuthorizationStore({ filePath: scene.temp + '/toctou-policy2.json' })
  localPolicy.setMode({ scope: 'global', id: null }, 'allowlist', { action: 'merge' })
  localPolicy.addAllow({ scope: 'global', id: null }, scene.alphaKey + '@dev', { action: 'merge' })
  await authorizeRepoDeliveryByPreset({
    space: scene.space, intake: scene.mainIntake, intakeStore: scene.intakeStore, repoKey: scene.alphaKey,
    candidateStore: scene.candidateStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore,
    mergeAdapter: createGhIntegrationMergeAdapter({ exec: scene.execFileAsync, env: scene.env }),
    authorizationStore: localPolicy, jointSource: null, exec: scene.execFileAsync,
  })
  await scene.policy('forbid repo:' + scene.alphaKey + ' merge')
  // organize 每次重新走 preset 评估并拒绝；零 merge
  const r = await scene.callOrganize({ main: scene.mainRef, repo: 'acme-org/alpha' }, MANAGER_SESSION)
  assert.equal(r.closed, false)
  assert.equal(rowOf(r, scene.alphaKey).delivered, false)
  assert.equal(rowOf(r, scene.alphaKey).status, 'held')
  assert.equal(scene.mergeCallsFor('alpha').length, 0)
})

test('验收2+3: 已有原生用户回合批准被复用，部分交付不关主单、不重放已成功仓，补齐后进入主管验收', { timeout: 240000 }, async t => {
  const scene = await makeScene(t, {
    beforeApply: ({ space, candidateStore, mainSettleStore }) => {
      const betaCandidate = candidateStore.list().find(item => item.repoKey === 'github.com/acme-org/beta')
      if (!betaCandidate) throw new Error('beta candidate missing in fixture')
      mainSettleStore.approve({
        spaceId: space.id, mainKey: betaCandidate.mainKey, mainNumber: 60, repoKey: betaCandidate.repoKey,
        candidateId: betaCandidate.id, pr: { number: betaCandidate.pr.number, url: betaCandidate.pr.url },
        approval: {
          candidateCommit: betaCandidate.headCommit, targetBranch: 'dev', approvedBy: 'alice', approvedAt: new Date().toISOString(),
          instruction: '批准交付 main=acme-org/service#60 repo=' + betaCandidate.repoKey + ' candidate=' + betaCandidate.headCommit,
          source: { kind: 'native-user-turn', sessionId: MANAGER_SESSION, seq: 77, at: new Date().toISOString() },
        },
        target: { branch: 'dev', head: betaCandidate.targetTip, verifiedAt: new Date().toISOString() },
      })
    },
  })
  await scene.policy('set global merge manual')
  await allowRepo(scene, 'alpha')
  const r1 = await scene.callOrganize({ main: scene.mainRef }, OWNER_ALPHA)
  assert.equal(rowOf(r1, scene.alphaKey).status, 'delivered')
  assert.equal(scene.mergeCallsFor('beta').length, 0)
  assert.equal(r1.closed, false)
  assert.equal(scene.mainIssueState(), 'open')

  const r2 = await scene.callOrganize({ main: scene.mainRef }, MANAGER_SESSION)
  assert.equal(rowOf(r2, scene.betaKey).status, 'delivered', JSON.stringify(r2.perRepo))
  assert.equal(rowOf(r2, scene.alphaKey).reused, true)
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
  assert.equal(scene.mergeCallsFor('beta').length, 1)
  assert.equal(r2.closed, true)
  assert.equal(r2.managerAcceptanceReady, true)
  assert.equal(scene.mainIssueState(), 'closed')
})

test('验收4: 前置联验证据不足或绑定旧版本时本仓等待，适用性未知先核实；owner 回交联验证据走生产工具', { timeout: 240000 }, async t => {
  const scene = await makeScene(t)
  await scene.policy('set global merge manual')
  await allowRepo(scene, 'alpha')
  await scene.policy('set repo:' + scene.betaKey + ' merge manual')
  const main = scene.mainRef

  await registerJoint(scene, { main, jointId: 'J-PRE', summary: '合入前跨仓联验', repos: [scene.alphaKey, scene.betaKey], phase: 'pre-merge' })
  await registerJoint(scene, { main, jointId: 'J-UNK', summary: '适用性未知联验', repos: [scene.alphaKey], phase: 'unknown' })

  const rUnknown = await scene.callOrganize({ main }, OWNER_ALPHA)
  assert.equal(rowOf(rUnknown, scene.alphaKey).status, 'waiting')
  assert.equal(rowOf(rUnknown, scene.alphaKey).code, 'JOINT_APPLICABILITY_UNKNOWN')
  assert.equal(scene.mergeCallsFor('alpha').length, 0)

  // 适用性核实为 post-delivery 后不再阻塞前置；J-PRE 仍证据不足
  await registerJoint(scene, { main, jointId: 'J-UNK', summary: '核实为后置联验', repos: [scene.alphaKey], phase: 'post-delivery' })
  const rPreWait = await scene.callOrganize({ main }, OWNER_ALPHA)
  assert.equal(rowOf(rPreWait, scene.alphaKey).status, 'waiting')
  assert.equal(rowOf(rPreWait, scene.alphaKey).code, 'JOINT_EVIDENCE_REQUIRED')
  assert.equal(scene.mergeCallsFor('alpha').length, 0)

  // owner-alpha 通过生产回交工具提交本仓当前候选证据（主管仍空闲）
  await recordJoint(scene, { main, jointId: 'J-PRE', repo: scene.alphaKey, command: 'npm run test:joint', exitCode: 0, commit: scene.repos.alpha.candidate.headCommit, summary: 'alpha pass' }, OWNER_ALPHA)
  const rOnlyAlpha = await scene.callOrganize({ main }, OWNER_ALPHA)
  assert.equal(rowOf(rOnlyAlpha, scene.alphaKey).status, 'waiting', '前置联验对方仓证据仍缺失时本仓等待')
  assert.equal(rowOf(rOnlyAlpha, scene.alphaKey).code, 'JOINT_EVIDENCE_REQUIRED')

  // beta 旧版本 SHA 证据不算当前候选
  await recordJoint(scene, { main, jointId: 'J-PRE', repo: scene.betaKey, command: 'npm run test:joint', exitCode: 0, commit: SHA_ZERO, summary: 'stale beta evidence' })
  const rStaleBeta = await scene.callOrganize({ main }, OWNER_ALPHA)
  assert.equal(rowOf(rStaleBeta, scene.alphaKey).status, 'waiting')
  assert.equal(scene.mergeCallsFor('alpha').length, 0)

  // beta 当前候选证据补齐：前置联验通过；alpha 交付而 beta 因 manual 仍等待，主单保持开放
  await recordJoint(scene, { main, jointId: 'J-PRE', repo: scene.betaKey, command: 'npm run test:joint', exitCode: 0, commit: scene.repos.beta.candidate.headCommit, summary: 'beta current pass' })
  const rAlphaOk = await scene.callOrganize({ main }, OWNER_ALPHA)
  assert.equal(rowOf(rAlphaOk, scene.alphaKey).status, 'delivered', JSON.stringify(rAlphaOk.perRepo))
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
  assert.equal(scene.mergeCallsFor('beta').length, 0)
  assert.equal(rAlphaOk.closed, false)
  assert.equal(scene.mainIssueState(), 'open')
})

test('验收4: 后置联验未完成时各仓先交付但整体保持待验状态，补齐后置证据后才关主单进入主管验收', { timeout: 240000 }, async t => {
  const scene = await makeScene(t)
  const main = scene.mainRef
  await registerJoint(scene, { main, jointId: 'J-POST', summary: '交付后跨仓联验', repos: [scene.alphaKey, scene.betaKey], phase: 'post-delivery' })
  await allowRepo(scene, 'alpha')
  await allowRepo(scene, 'beta')

  const r1 = await scene.callOrganize({ main }, MANAGER_SESSION)
  assert.equal(rowOf(r1, scene.alphaKey).status, 'delivered', JSON.stringify(r1.perRepo))
  assert.equal(rowOf(r1, scene.betaKey).status, 'delivered')
  assert.equal(r1.closed, false)
  assert.equal(r1.closed, false)
  assert.equal(r1.managerAcceptanceReady, false)
  assert.equal(r1.postDeliveryPending, true, JSON.stringify(r1.remainingReasons))
  assert.equal(r1.overallStatus, 'pending-joint')
  assert.equal(r1.summary.status, 'partial')
  assert.equal(scene.mainIssueState(), 'open')
  assert.equal(scene.closeMainCalls().length, 0)

  // 负责人即使在整体范围已交付时也不能代主管关主单：后置联验未完成仅保留待验状态。
  const ownerPending = await scene.callOrganize({ main }, OWNER_ALPHA)
  assert.equal(ownerPending.closed, false)
  assert.equal(ownerPending.managerAcceptanceReady, false)
  assert.equal(ownerPending.awaitingManagerAcceptance, false)
  assert.equal(ownerPending.postDeliveryPending, true)
  assert.equal(ownerPending.overallStatus, 'pending-joint')
  assert.equal(scene.closeMainCalls().length, 0)

  // 旧提交绑定的后置证据不满足门禁
  await recordJoint(scene, { main, jointId: 'J-POST', repo: scene.alphaKey, command: 'e2e', exitCode: 0, commit: SHA_ZERO })
  await recordJoint(scene, { main, jointId: 'J-POST', repo: scene.betaKey, command: 'e2e', exitCode: 0, commit: scene.repos.beta.candidate.headCommit })
  const r2 = await scene.callOrganize({ main }, MANAGER_SESSION)
  assert.equal(r2.postDeliveryPending, true)
  assert.equal(r2.closed, false)
  assert.equal(scene.mainIssueState(), 'open')

  // alpha 当前候选后置证据补齐：整体满足后进入主管验收，已成功三仓零重放
  await recordJoint(scene, { main, jointId: 'J-POST', repo: scene.alphaKey, command: 'e2e', exitCode: 0, commit: scene.repos.alpha.candidate.headCommit })
  // 整体满足后负责人只能只读交接待主管验收：主单保持开放、零关单调用、不宣称 manager-acceptance。
  const ownerHandoff = await scene.callOrganize({ main }, OWNER_ALPHA)
  assert.equal(ownerHandoff.closed, false)
  assert.equal(ownerHandoff.managerAcceptanceReady, false)
  assert.equal(ownerHandoff.awaitingManagerAcceptance, true)
  assert.equal(ownerHandoff.overallStatus, 'awaiting-manager-acceptance')
  assert.equal(ownerHandoff.postDeliveryPending, false)
  assert.deepEqual(ownerHandoff.handoff, { to: 'manager', awaitingManagerAcceptance: true, mainClosed: false })
  assert.equal(scene.closeMainCalls().length, 0)
  assert.equal(scene.mainIssueState(), 'open')
  const r3 = await scene.callOrganize({ main }, MANAGER_SESSION)
  assert.equal(r3.postDeliveryPending, false)
  assert.equal(r3.managerAcceptanceReady, true)
  assert.equal(r3.overallStatus, 'manager-acceptance')
  assert.equal(r3.closed, true)
  assert.equal(scene.mainIssueState(), 'closed')
  assert.equal(scene.closeMainCalls().length, 1)
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
  assert.equal(scene.mergeCallsFor('beta').length, 1)
})

test('主管在批准后恢复运行时保留候选，空闲后重新核权且只合入一次', { timeout: 240000 }, async t => {
  const scene = await makeScene(t)
  await scene.policy('set global merge manual')
  await allowRepo(scene, 'alpha')
  const args = { main: scene.mainRef, repo: scene.alphaKey, candidate: scene.repos.alpha.candidate.headCommit }
  const active = () => scene.readMainStore().getActiveByRepo({
    spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.alphaKey,
  })
  const before = await devTip(scene, 'alpha')
  let resumed = true
  Object.defineProperty(scene.sceneState, 'managerState', { get: () => ({ running: resumed && active()?.status === 'approved' }) })
  const refused = await expectCode(() => scene.callOrganize(args, OWNER_ALPHA), 'MANAGER_NOT_IDLE')
  assert.equal(active().status, 'approved')
  assert.equal(active().pendingWrite, null)
  assert.equal(active().approval.candidateCommit, args.candidate)
  assert.equal(scene.mergeCallsFor('alpha').length, 0)
  assert.equal(await devTip(scene, 'alpha'), before)
  assert.match(refused.message, /批准.*未发起合入/)
  assert.ok(refused.message.includes(args.candidate))
  resumed = false
  const result = await scene.callOrganize(args, OWNER_ALPHA)
  assert.equal(rowOf(result, scene.alphaKey).status, 'delivered')
  assert.equal((await scene.callOrganize(args, OWNER_ALPHA)).perRepo[0].reused, true)
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
  assert.equal(scene.mergeCallsFor('beta').length, 0)
  assert.equal(scene.mainIssueState(), 'open')
  assert.equal(await scene.assertCheckoutReadOnly(), true)
})

test('验收5: 主管不发言/非空闲时约束——主管忙或待输入拒绝负责人，subagent/非现任会话/跨仓/旧候选均拒绝，主检出只读', { timeout: 240000 }, async t => {
  const scene = await makeScene(t)
  await scene.policy('set global merge manual')
  await allowRepo(scene, 'alpha')
  const main = scene.mainRef

  scene.sceneState.managerState = { running: true }
  await expectCode(() => scene.callOrganize({ main }, OWNER_ALPHA), 'MANAGER_NOT_IDLE')
  scene.sceneState.managerState = { running: false, pendingInput: [{ requestId: 'p1' }] }
  await expectCode(() => scene.callOrganize({ main }, OWNER_ALPHA), 'MANAGER_NOT_IDLE')
  scene.sceneState.managerState = { running: false, queue: [{ requestId: 'q1' }] }
  await expectCode(() => scene.callOrganize({ main }, OWNER_ALPHA), 'MANAGER_NOT_IDLE')
  const notice = { id: 'joint-ready', placement: 'context', content: [{ type: 'text', text: '[HIVE-KEY-REPORT]' }] }
  scene.sceneState.managerState = { running: false, queue: [notice, { placement: 'steering' }] }
  await expectCode(() => scene.callOrganize({ main }, OWNER_ALPHA), 'MANAGER_NOT_IDLE')
  scene.sceneState.managerState = { running: false, queue: [notice], pendingInput: [] }

  await expectCode(() => scene.tool('hive_organize_repo_delivery').execute({ main }, { agent: { id: OWNER_ALPHA, session: { header: { origin: 'subagent' } } }, signal: new AbortController().signal }), 'MAIN_SESSION_REQUIRED')
  await expectCode(() => scene.callOrganize({ main }, 'session-not-current-owner'), 'CALLER_NOT_AUTHORIZED')
  await expectCode(() => scene.callOrganize({ main, repo: 'acme-org/beta' }, OWNER_ALPHA), 'OWNER_REPO_MISMATCH')

  const rOld = await scene.callOrganize({ main, candidate: SHA_ZERO }, OWNER_ALPHA)
  assert.equal(rowOf(rOld, scene.alphaKey).status, 'rejected')
  assert.equal(rowOf(rOld, scene.alphaKey).code, 'CANDIDATE_MOVED_SINCE_APPROVAL')
  assert.equal(scene.mergeCallsFor('alpha').length, 0)
  assert.equal(scene.readMainStore().getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.alphaKey }), undefined)

  const ok = await scene.callOrganize({ main }, OWNER_ALPHA)
  assert.equal(rowOf(ok, scene.alphaKey).status, 'delivered')
  assert.equal(ok.closed, false)
  assert.equal(await scene.assertCheckoutReadOnly(), true, '所有绑定工作区 checkout 保持只读')
  assert.deepEqual(scene.networkRefusals(), [], '零非本地 git 网络请求')
})
test('验收2+5: 负责人交付全部范围后不代主管关主单，仅只读交接 awaiting-manager-acceptance；主管核实关单后才 manager-acceptance', { timeout: 240000 }, async t => {
  const scene = await makeScene(t, { businessNames: ['alpha'] })
  await scene.policy('set global merge manual')
  await allowRepo(scene, 'alpha')
  const owner = await scene.callOrganize({ main: scene.mainRef }, OWNER_ALPHA)
  assert.equal(rowOf(owner, scene.alphaKey).status, 'delivered')
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
  assert.equal(owner.closed, false, '负责人不能代主管关主单')
  assert.equal(owner.settled, false)
  assert.equal(owner.managerAcceptanceReady, false)
  assert.equal(owner.awaitingManagerAcceptance, true)
  assert.equal(owner.overallStatus, 'awaiting-manager-acceptance')
  assert.deepEqual(owner.handoff, { to: 'manager', awaitingManagerAcceptance: true, mainClosed: false })
  assert.equal(owner.remaining.length, 0)
  assert.equal(owner.summary.status, 'partial')
  assert.equal(scene.mainIssueState(), 'open')
  assert.equal(scene.closeMainCalls().length, 0)

  const manager = await scene.callOrganize({ main: scene.mainRef }, MANAGER_SESSION)
  assert.equal(manager.kind, 'manager')
  assert.equal(rowOf(manager, scene.alphaKey).reused, true)
  assert.equal(manager.closed, true)
  assert.equal(manager.settled, true)
  assert.equal(manager.managerAcceptanceReady, true)
  assert.equal(manager.awaitingManagerAcceptance, false)
  assert.equal(manager.overallStatus, 'manager-acceptance')
  assert.equal(manager.handoff, null)
  assert.equal(scene.mainIssueState(), 'closed')
  assert.equal(scene.closeMainCalls().length, 1)
  assert.equal(scene.mergeCallsFor('alpha').length, 1)

  // 主管验收后负责人再次调用只读查看，不新增关单或合入。
  const after = await scene.callOrganize({ main: scene.mainRef }, OWNER_ALPHA)
  assert.equal(after.closed, true)
  assert.equal(after.managerAcceptanceReady, false)
  assert.equal(after.overallStatus, 'manager-acceptance')
  assert.equal(scene.closeMainCalls().length, 1)
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
})

test('验收1: 同步满足只能来自落盘证据——同步对象已交付回执、可信计划持久标记；参数 syncSatisfied:true 不能自证', { timeout: 240000 }, async t => {
  const scene = await makeScene(t, {
    businessNames: ['alpha', 'beta'],
    beforeApply: ({ refreshPlan, repos }) => refreshPlan(plan => {
      const item = plan.items.find(entry => entry.number === 81)
      item.syncRequired = true
      item.syncWith = [repos.alpha.repoKey]
    }),
  })
  await scene.policy('set global merge manual')
  await allowRepo(scene, 'alpha')
  await allowRepo(scene, 'beta')
  const before = await scene.callOrganize({ main: scene.mainRef, syncSatisfied: true }, OWNER_BETA)
  assert.equal(rowOf(before, scene.betaKey).status, 'waiting')
  assert.equal(rowOf(before, scene.betaKey).code, 'SYNC_REQUIRED_PENDING')
  assert.equal(scene.mergeCallsFor('beta').length, 0)
  assert.equal(scene.readMainStore().getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.betaKey }), undefined)

  const alpha = await scene.callOrganize({ main: scene.mainRef }, OWNER_ALPHA)
  assert.equal(rowOf(alpha, scene.alphaKey).status, 'delivered')
  assert.equal(scene.mergeCallsFor('alpha').length, 1)

  // 同步对象 alpha 的交付回执已落盘并绑定当前候选：beta 满足，不依赖参数自证。
  const after = await scene.callOrganize({ main: scene.mainRef }, OWNER_BETA)
  const betaRow = rowOf(after, scene.betaKey)
  assert.equal(betaRow.status, 'delivered', JSON.stringify(betaRow))
  assert.equal(scene.mergeCallsFor('beta').length, 1)
  assert.ok(Array.isArray(betaRow.syncEvidence) && betaRow.syncEvidence.some(entry => entry.startsWith('partner-delivered:' + scene.alphaKey + '@')), JSON.stringify(betaRow.syncEvidence))

  // 可信计划中持久标记的 syncSatisfied 也属于落盘证据（不是本次调用参数）。
  const scene2 = await makeScene(t, {
    businessNames: ['alpha', 'beta'],
    beforeApply: ({ refreshPlan }) => refreshPlan(plan => {
      const item = plan.items.find(entry => entry.number === 81)
      item.syncRequired = true
      item.syncSatisfied = true
    }),
  })
  await scene2.policy('set global merge manual')
  await allowRepo(scene2, 'beta')
  const betaOk = await scene2.callOrganize({ main: scene2.mainRef }, OWNER_BETA)
  const row = rowOf(betaOk, scene2.betaKey)
  assert.equal(row.status, 'delivered', JSON.stringify(row))
  assert.ok(Array.isArray(row.syncEvidence) && row.syncEvidence.includes('trusted-plan:syncSatisfied'), JSON.stringify(row.syncEvidence))
  assert.equal(scene2.mergeCallsFor('beta').length, 1)
})

test('验收1: 同仓全部可信计划项都检查——第二项不兼容/同步要求同样使本仓等待且不阻塞兼容仓', { timeout: 240000 }, async t => {
  const extraItem = (repos, name, number, fields) => ({
    key: repos[name].repoKey + '#' + number, repoKey: repos[name].repoKey, owner: 'acme-org', repo: name, number,
    relation: 'child', title: name + ' 第二项 ' + number, state: 'OPEN', url: 'https://github.com/acme-org/' + name + '/issues/' + number,
    ownerIdentity: null, role: 'child', included: true, readiness: null, missing: [], reason: null,
    dependencies: [], dependenciesMissing: [], executableScope: null, ...fields,
  })
  const scene = await makeScene(t, {
    businessNames: ['alpha', 'beta', 'gamma'],
    beforeApply: ({ refreshPlan, repos }) => refreshPlan(plan => {
      plan.items.push(extraItem(repos, 'beta', 82, { incompatible: true, incompatibleReason: 'beta 第二项接口不兼容' }))
      plan.items.push(extraItem(repos, 'gamma', 92, { syncRequired: true }))
    }),
  })
  await scene.policy('set global merge manual')
  await allowRepo(scene, 'alpha')
  await allowRepo(scene, 'beta')
  await allowRepo(scene, 'gamma')

  const beta = await scene.callOrganize({ main: scene.mainRef }, OWNER_BETA)
  assert.equal(rowOf(beta, scene.betaKey).status, 'waiting')
  assert.equal(rowOf(beta, scene.betaKey).code, 'INCOMPATIBLE_PENDING', JSON.stringify(rowOf(beta, scene.betaKey)))
  assert.equal(scene.mergeCallsFor('beta').length, 0)

  const gamma = await scene.callOrganize({ main: scene.mainRef }, OWNER_GAMMA)
  assert.equal(rowOf(gamma, scene.repos.gamma.repoKey).status, 'waiting')
  assert.equal(rowOf(gamma, scene.repos.gamma.repoKey).code, 'SYNC_REQUIRED_PENDING', JSON.stringify(rowOf(gamma, scene.repos.gamma.repoKey)))
  assert.equal(scene.mergeCallsFor('gamma').length, 0)

  const alpha = await scene.callOrganize({ main: scene.mainRef }, OWNER_ALPHA)
  assert.equal(rowOf(alpha, scene.alphaKey).status, 'delivered')
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
})

test('验收1+5写前复核: 异步核实期间旧负责人失效、策略收紧、空间暂停均在写前拒绝且零批准零封条零合入', { timeout: 240000 }, async t => {
  const scene = await makeScene(t, { businessNames: ['alpha'] })
  await scene.policy('set global merge manual')
  await scene.policy('set repo:' + scene.alphaKey + ' merge model')
  scene.sceneState.modelDecision = { [scene.alphaKey]: 'allow' }
  const alphaRecord = () => scene.readMainStore().getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.alphaKey })

  // (a) 旧负责人：模型异步判定期间原负责人被移出绑定工作区 -> 写批准前复核拒绝，零批准零合入。
  let revokedOnce = false
  scene.sceneState.beforeModelReply = async () => {
    if (revokedOnce) return
    revokedOnce = true
    scene.revokeSession(OWNER_ALPHA)
  }
  await expectCode(() => scene.callOrganize({ main: scene.mainRef }, OWNER_ALPHA), 'OWNER_WORKSPACE_MISMATCH')
  assert.equal(revokedOnce, true)
  assert.equal(scene.mergeCallsFor('alpha').length, 0)
  assert.equal(alphaRecord(), undefined)
  scene.restoreSession(OWNER_ALPHA)

  // (b) 策略收紧：模型判定期间策略改为禁止 -> 写前同步复核拒绝（held），零批准零合入。
  let tightenedOnce = false
  scene.sceneState.beforeModelReply = async () => {
    if (tightenedOnce) return
    tightenedOnce = true
    await scene.policy('forbid repo:' + scene.alphaKey + ' merge')
  }
  const tightened = await scene.callOrganize({ main: scene.mainRef }, OWNER_ALPHA)
  assert.equal(tightenedOnce, true)
  assert.equal(rowOf(tightened, scene.alphaKey).status, 'held')
  assert.equal(rowOf(tightened, scene.alphaKey).code, 'MERGE_FORBIDDEN_BY_POLICY')
  assert.equal(scene.mergeCallsFor('alpha').length, 0)
  assert.equal(alphaRecord(), undefined)
  await scene.policy('unforbid repo:' + scene.alphaKey + ' merge')

  // (c) 空间停用：模型判定期间暂停空间 -> 写前生命周期复核拒绝 SPACE_NOT_ACTIVE，零批准零合入。
  let pausedOnce = false
  scene.sceneState.beforeModelReply = async () => {
    if (pausedOnce) return
    pausedOnce = true
    await scene.pauseSpace('mid-async pause')
  }
  await expectCode(() => scene.callOrganize({ main: scene.mainRef }, OWNER_ALPHA), 'SPACE_NOT_ACTIVE')
  assert.equal(pausedOnce, true)
  assert.equal(scene.mergeCallsFor('alpha').length, 0)
  assert.equal(alphaRecord(), undefined)
  await scene.resumeSpace()
  scene.sceneState.beforeModelReply = null

  // 恢复后正常交付：证明此前三次均为零写入拒绝。
  const ok = await scene.callOrganize({ main: scene.mainRef }, OWNER_ALPHA)
  assert.equal(rowOf(ok, scene.alphaKey).status, 'delivered', JSON.stringify(ok.perRepo))
  assert.equal(ok.overallStatus, 'awaiting-manager-acceptance')
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
  assert.equal(alphaRecord().approval.source.kind, 'preset-policy')
})

test('验收2+5写前复核: reloadSpace 旧负责人替换、deliverApprovedRepo 写封条前权限/策略复核、settleMainIssue 关单写前复核均拒绝且零封条零合入零关单', { timeout: 240000 }, async t => {
  const scene = await makeScene(t, { businessNames: ['alpha'] })
  const mergeAdapter = createGhIntegrationMergeAdapter({ exec: scene.execFileAsync, env: scene.env })
  const issueAdapter = createGhIntegrationSettleAdapter({ exec: scene.execFileAsync, env: scene.env })

  // (1) 直接编排：初始 space 快照显示 alpha 负责人为 OWNER_ALPHA，写前 reloadSpace 发现负责人已替换 -> 拒绝。
  const localPolicy = openStartAuthorizationStore({ filePath: scene.temp + '/guard-policy.json' })
  localPolicy.setMode({ scope: 'global', id: null }, 'allowlist', { action: 'merge' })
  localPolicy.addAllow({ scope: 'global', id: null }, scene.alphaKey + '@dev', { action: 'merge' })
  const freshMain = scene.readMainStore()
  const replacedSpace = () => ({
    ...scene.space,
    businessRepos: scene.space.businessRepos.map(binding => binding.workspaceId === scene.repos.alpha.workspaceId
      ? { ...binding, owner: { ...binding.owner, sessionId: 'owner-alpha-replaced' } }
      : binding),
  })
  const replaced = await expectCode(() => organizeRepoFormalDelivery({
    space: scene.space, intake: scene.mainIntake, intakeStore: scene.intakeStore, candidateStore: scene.candidateStore,
    reviewStore: scene.reviewStore, mainSettleStore: freshMain, mergeAdapter, issueAdapter, exec: scene.execFileAsync,
    agent: scene.execAs(OWNER_ALPHA).agent, workspaceRegistry: scene.workspaceRegistry, sessionController: scene.sessionController,
    authorizationStore: localPolicy, jointSource: scene.jointSource, reloadSpace: replacedSpace,
  }), 'CALLER_NOT_AUTHORIZED')
  assert.equal(replaced.code, 'CALLER_NOT_AUTHORIZED')
  assert.equal(freshMain.getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.alphaKey }), undefined)
  assert.equal(scene.mergeCallsFor('alpha').length, 0)

  // (2) deliverApprovedRepo：批准已存在，但写封条前 assertPreWrite 发现授权失效 -> 零封条零合入。
  const approved = await authorizeRepoDeliveryByPreset({
    space: scene.space, intake: scene.mainIntake, intakeStore: scene.intakeStore, repoKey: scene.alphaKey,
    candidateStore: scene.candidateStore, reviewStore: scene.reviewStore, mainSettleStore: freshMain,
    mergeAdapter, authorizationStore: localPolicy, jointSource: scene.jointSource, exec: scene.execFileAsync,
  })
  assert.equal(approved.record.status, 'approved')
  await expectCode(() => deliverApprovedRepo({
    space: scene.space, intake: scene.mainIntake, intakeStore: scene.intakeStore, repoKey: scene.alphaKey,
    candidateStore: scene.candidateStore, reviewStore: scene.reviewStore, mainSettleStore: freshMain,
    mergeAdapter, issueAdapter, exec: scene.execFileAsync, jointSource: scene.jointSource, authorizationStore: localPolicy,
    assertPreWrite: async () => { throw Object.assign(new Error('write-time authority revoked'), { code: 'CALLER_NOT_AUTHORIZED' }) },
  }), 'CALLER_NOT_AUTHORIZED')
  let rec = freshMain.getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.alphaKey })
  assert.equal(rec.pendingWrite, null)
  assert.equal(rec.status, 'approved')
  assert.equal(scene.mergeCallsFor('alpha').length, 0)

  // (3) deliverApprovedRepo：批准后模型复评期间策略收紧为禁止 -> 写封条前同步复核拒绝，零封条零合入。
  const modelPolicy = openStartAuthorizationStore({ filePath: scene.temp + '/guard-policy-model.json' })
  modelPolicy.setMode({ scope: 'global', id: null }, 'model', { action: 'merge' })
  const modelMain = openMainSettleStore(scene.temp + '/guard-main-model.json')
  let forbidOnModel = false
  const allowModel = async () => {
    if (forbidOnModel) { forbidOnModel = false; modelPolicy.setForbidden({ scope: 'global', id: null }, true, { action: 'merge' }) }
    return { decision: 'allow', reason: 'test allow', provider: 'test', model: 'test-model' }
  }
  await authorizeRepoDeliveryByPreset({
    space: scene.space, intake: scene.mainIntake, intakeStore: scene.intakeStore, repoKey: scene.alphaKey,
    candidateStore: scene.candidateStore, reviewStore: scene.reviewStore, mainSettleStore: modelMain,
    mergeAdapter, authorizationStore: modelPolicy, authorizeMergeModel: allowModel, jointSource: scene.jointSource, exec: scene.execFileAsync,
  })
  forbidOnModel = true
  await expectCode(() => deliverApprovedRepo({
    space: scene.space, intake: scene.mainIntake, intakeStore: scene.intakeStore, repoKey: scene.alphaKey,
    candidateStore: scene.candidateStore, reviewStore: scene.reviewStore, mainSettleStore: modelMain,
    mergeAdapter, issueAdapter, exec: scene.execFileAsync, jointSource: scene.jointSource,
    authorizationStore: modelPolicy, authorizeMergeModel: allowModel,
  }), 'MERGE_FORBIDDEN_BY_POLICY')
  rec = modelMain.getActiveByRepo({ spaceId: scene.spaceId, mainKey: scene.repos.service.repoKey, mainNumber: 60, repoKey: scene.alphaKey })
  assert.equal(rec.pendingWrite, null)
  assert.equal(scene.mergeCallsFor('alpha').length, 0)
  assert.equal(await scene.assertCheckoutReadOnly(), true)

  // (4) settleMainIssue：全部范围已证明后、关单写封条前 assertPreWrite 拒绝 -> 零关单，主单保持 open。
  await scene.policy('set global merge manual')
  await allowRepo(scene, 'alpha')
  const delivered = await scene.callOrganize({ main: scene.mainRef }, OWNER_ALPHA)
  assert.equal(rowOf(delivered, scene.alphaKey).status, 'delivered', JSON.stringify(delivered.perRepo))
  const settleStore = scene.readMainStore()
  await expectCode(() => settleMainIssue({
    space: scene.space, intake: scene.mainIntake, intakeStore: scene.intakeStore, candidateStore: scene.candidateStore,
    mainSettleStore: settleStore, mergeAdapter, issueAdapter, exec: scene.execFileAsync, jointSource: scene.jointSource,
    assertPreWrite: async () => { throw Object.assign(new Error('paused before close'), { code: 'SPACE_NOT_ACTIVE' }) },
  }), 'SPACE_NOT_ACTIVE')
  assert.equal(scene.closeMainCalls().length, 0)
  assert.equal(scene.mainIssueState(), 'open')
  assert.equal(scene.mergeCallsFor('alpha').length, 1)
})


test('#216 真实注册负责人交付工具：旧已核实记录不掩盖当前必要待补记录，必要记录缺失零合入', { timeout: 240000 }, async t => {
  let childKey, repoKey, spaceId
  const scene = await makeScene(t, {
    businessNames: ['alpha'],
    beforeApply: ({ repos, space }) => {
      spaceId = space.id
      repoKey = repos.alpha.repoKey
      childKey = repoKey + '#' + repos.alpha.childNumber
      const temp = path.dirname(repos.alpha.remote)
      const store = openWorkRecordStore(path.join(temp, 'state', 'work-records.json'))
      const base = { spaceId, issueKey: childKey, ref: { key: childKey, repoKey }, node: 'execution', role: 'executor', kind: 'execution', title: '交付前执行记录', summary: '当前必要记录。', markdown: 'ghost-hive-work-record v1 issue=' + childKey + '\ncurrent record', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
      // Seeded fixture already contains an older verified execution record. A newer necessary pending record must win.
      store.save({ ...base, workKey: 'wr-aaaaaaaaaaaaaaaa', status: 'deferred', gap: { code: 'github-unavailable', message: '当前必要评论尚未写入。' } })
    },
  })
  await allowRepo(scene, 'alpha')
  const blocked = await scene.callOrganize({ main: scene.mainRef }, OWNER_ALPHA)
  const blockedRow = rowOf(blocked, repoKey)
  assert.equal(blockedRow.status, 'held', JSON.stringify(blockedRow))
  assert.equal(blockedRow.code, 'DELIVERY_RECORDS_REQUIRED')
  assert.equal(scene.mergeCallsFor('alpha').length, 0, '必要记录待补时真实合入为零')
  const record = scene.readMainStore().getActiveByRepo({ spaceId, mainKey: 'github.com/acme-org/service', mainNumber: 60, repoKey })
  assert.ok(!record || record.status === 'approved', '不得留下合入写封条或 delivered 假象')
})

test('#216 真实注册负责人交付工具：回执写入失败保留真实合入，恢复后只补回执不重放合入', { timeout: 240000 }, async t => {
  const scene = await makeScene(t, { businessNames: ['alpha'] })
  await allowRepo(scene, 'alpha')
  const repoKey = scene.repos.alpha.repoKey
  const previousMode = process.env.HIVE_FAKE_GH_MODE
  try {
    process.env.HIVE_FAKE_GH_MODE = 'comment-fail'
    const pending = await scene.callOrganize({ main: scene.mainRef }, OWNER_ALPHA)
    const pendingRow = rowOf(pending, repoKey)
    assert.equal(pendingRow.status, 'delivered')
    assert.equal(pendingRow.delivered, true)
    assert.ok(pendingRow.mergeCommit)
    assert.equal(pendingRow.archivePending, true)
    assert.equal(pendingRow.archive.ready, false)
    assert.equal(pending.overallStatus, 'archive-pending')
    assert.equal(pending.closed, false)
    assert.equal(scene.mergeCallsFor('alpha').length, 1)
    const realRecord = scene.readMainStore().getActiveByRepo({ spaceId: scene.spaceId, mainKey: 'github.com/acme-org/service', mainNumber: 60, repoKey })
    assert.equal(realRecord.status, 'delivered')

    process.env.HIVE_FAKE_GH_MODE = 'ok'
    const resumed = await scene.callOrganize({ main: scene.mainRef }, OWNER_ALPHA)
    const resumedRow = rowOf(resumed, repoKey)
    assert.equal(resumedRow.status, 'delivered')
    assert.equal(resumedRow.reused, true)
    assert.equal(resumedRow.archive.ready, true)
    assert.equal(resumedRow.archivePending, false)
    const receipts = openWorkRecordStore(path.join(scene.stateDir, 'work-records.json')).list().filter(row => row.action === 'merge')
    assert.equal(receipts.length, 1)
    assert.equal(receipts[0].role, 'owner')
    assert.equal(receipts[0].createdBy, OWNER_ALPHA)
    assert.equal(receipts[0].source.binding.repoKey, repoKey)
    assert.equal(resumed.overallStatus, 'awaiting-manager-acceptance')
    assert.equal(scene.mergeCallsFor('alpha').length, 1, '补齐回执只读复用真实交付，不重复合入')
  } finally {
    if (previousMode === undefined) delete process.env.HIVE_FAKE_GH_MODE
    else process.env.HIVE_FAKE_GH_MODE = previousMode
  }
})
