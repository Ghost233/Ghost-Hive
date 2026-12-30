import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openWorkRecordStore } from '../../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { createAutoReviewCoordinator } from '../../plugin/dsh-ghost-hive/lib/review/auto-review.js'
import { createReviewAutoRereview } from '../../plugin/dsh-ghost-hive/lib/review/auto-rereview.js'
import { openFinalMergeStore } from '../../plugin/dsh-ghost-hive/lib/final-merge-store.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { resumeManagement } from '../../tests/resume-management.mjs'
import {
  prepareIssuePlan,
  parseIssuePlan,
  computeParentStatus,
  mergeIssuePlans,
} from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'
import {
  evaluateStageReadiness,
  evaluatePreMergeReadiness,
  evaluateReceiptReadiness,
  buildDeliveryReadiness,
  renderDeliveryReadiness,
} from '../../plugin/dsh-ghost-hive/lib/work-record/delivery-readiness.js'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})

const { apply } = await import('../../plugin/dsh-ghost-hive/index.js')

const REF1 = { host: 'github.com', owner: 'acme', repo: 'example', number: 1, repoKey: 'github.com/acme/example', key: 'github.com/acme/example#1', url: 'https://github.com/acme/example/issues/1' }
const REF2 = { host: 'github.com', owner: 'acme', repo: 'example', number: 2, repoKey: 'github.com/acme/example', key: 'github.com/acme/example#2', url: 'https://github.com/acme/example/issues/2' }
const REF3 = { host: 'github.com', owner: 'acme', repo: 'example', number: 3, repoKey: 'github.com/acme/example', key: 'github.com/acme/example#3', url: 'https://github.com/acme/example/issues/3' }

function makePlanRecord(ref, planInput, { spaceId = 'space-1', status = 'verified', workKey = null } = {}) {
  const prepared = prepareIssuePlan(ref, planInput)
  return {
    workKey: workKey ?? ('wr-' + ref.number.toString(16).padStart(16, '0')),
    issueKey: ref.key,
    ref,
    spaceId,
    role: 'execution',
    kind: 'plan',
    node: 'plan',
    status,
    markdown: prepared.markdown,
    digest: prepared.digest,
    baseline: {
      comment: { rawId: 100 + ref.number, url: ref.url + '#issuecomment-' + (100 + ref.number), author: 'alice', digest: prepared.digest },
      plan: prepared,
      updatedAt: '2026-12-29T00:00:00Z',
    },
    gap: status === 'verified' ? null : { code: 'unavailable', message: '计划待同步' },
  }
}

function makeWorkNode(ref, node, status = 'verified', { spaceId = 'space-1', workKey } = {}) {
  return {
    workKey: workKey ?? ('wr-' + node.slice(0, 2) + ref.number.toString(16).padStart(14, '0')),
    issueKey: ref.key,
    ref,
    spaceId,
    role: node === 'review' ? 'reviewer' : 'execution',
    kind: node,
    node,
    status,
    gap: null,
  }
}

function memStore(records = []) {
  return {
    list: filter => records.filter(item => !filter?.issueKey || item.issueKey === filter.issueKey),
  }
}

test('计划步骤支持必要/补充、阶段、阻塞类型与责任分层往返解析，并拒绝自相矛盾状态', () => {
  const prepared = prepareIssuePlan(REF1, {
    goal: '按阶段交付并保留真机缺口',
    steps: [
      {
        id: 'dev',
        title: '核心实现与单测',
        status: 'completed',
        requirement: 'required',
        stage: 'commit',
        responsibility: 'self',
      },
      {
        id: 'device',
        title: '真机端到端验收',
        status: 'blocked',
        requirement: 'required',
        stage: 'acceptance',
        blockerKind: 'objective',
        blocker: '真机暂不可用',
        responsibility: 'self',
      },
      {
        id: 'explore',
        title: '补充性能探索',
        status: 'blocked',
        requirement: 'supplementary',
        blocker: '非必要补充',
      },
    ],
  })
  assert.match(prepared.markdown, /要求：必要/)
  assert.match(prepared.markdown, /要求：补充/)
  assert.match(prepared.markdown, /阻塞类型：客观/)
  assert.match(prepared.markdown, /阶段：验收/)
  assert.match(prepared.markdown, /责任：自有/)

  const parsed = parseIssuePlan(prepared.markdown, REF1.key)
  assert.equal(parsed.valid, true)
  assert.equal(parsed.steps[0].requirement, 'required')
  assert.equal(parsed.steps[0].stage, 'commit')
  assert.equal(parsed.steps[0].responsibility, 'self')
  assert.equal(parsed.steps[1].blockerKind, 'objective')
  assert.equal(parsed.steps[2].requirement, 'supplementary')

  // 客观阻塞/未测步骤禁止标为完成，也不得标为产品失败
  assert.throws(
    () => prepareIssuePlan(REF1, { steps: [{ id: 'bad1', title: '未测', status: 'completed', requirement: 'required', blockerKind: 'objective' }] }),
    err => err.code === 'PLAN_UNTESTED_NOT_COMPLETED',
  )
  assert.throws(
    () => prepareIssuePlan(REF1, { steps: [{ id: 'bad2', title: '客观阻塞', status: 'failed', requirement: 'required', blockerKind: 'objective' }] }),
    err => err.code === 'PLAN_OBJECTIVE_NOT_PRODUCT_FAILURE',
  )
  // 禁止自拆绕过
  assert.throws(
    () => prepareIssuePlan(REF1, { steps: [{ id: 'bad3', title: '自拆', status: 'split', requirement: 'required', link: 'acme/example#1' }] }),
    err => err.code === 'PLAN_SPLIT_SELF_FORBIDDEN',
  )

  // 补充检查默认不阻塞父步骤汇总
  assert.equal(computeParentStatus([
    { id: 'c1', status: 'completed', requirement: 'required' },
    { id: 'c2', status: 'blocked', requirement: 'supplementary' },
    { id: 'c3', status: 'failed', requirement: 'supplementary' },
  ]), 'completed')
  // 自有必要验收阻塞时，父步骤不得汇总为完成
  assert.equal(computeParentStatus([
    { id: 'c1', status: 'completed', requirement: 'required' },
    { id: 'c2', status: 'blocked', requirement: 'required', blockerKind: 'objective' },
  ]), 'blocked')

  // 三方合并保留并检测新字段冲突
  const base = parseIssuePlan(prepared.markdown, REF1.key)
  const local = prepareIssuePlan(REF1, {
    goal: '按阶段交付并保留真机缺口',
    steps: [
      { id: 'dev', title: '核心实现与单测', status: 'completed', requirement: 'required', stage: 'commit', responsibility: 'self' },
      { id: 'device', title: '真机端到端验收', status: 'blocked', requirement: 'required', stage: 'merge', blockerKind: 'objective', blocker: '真机暂不可用', responsibility: 'self' },
      { id: 'explore', title: '补充性能探索', status: 'blocked', requirement: 'supplementary', blocker: '非必要补充' },
    ],
  })
  const remote = prepareIssuePlan(REF1, {
    goal: '按阶段交付并保留真机缺口',
    steps: [
      { id: 'dev', title: '核心实现与单测', status: 'completed', requirement: 'required', stage: 'commit', responsibility: 'self' },
      { id: 'device', title: '真机端到端验收', status: 'blocked', requirement: 'required', stage: 'pr', blockerKind: 'objective', blocker: '真机暂不可用', responsibility: 'self' },
      { id: 'explore', title: '补充性能探索', status: 'blocked', requirement: 'supplementary', blocker: '非必要补充' },
    ],
  })
  const merged = mergeIssuePlans(base, local, remote)
  assert.equal(merged.status, 'conflict')
  assert.equal(merged.conflicts.some(c => c.stepId === 'device' && c.field === 'stage'), true)
})

test('客观阻塞只影响相关阶段；未测不算通过或产品失败、不计返工；补充检查默认不阻塞', () => {
  const planRec = makePlanRecord(REF1, {
    steps: [
      { id: 'impl', title: '代码与单测', status: 'completed', requirement: 'required', stage: 'commit' },
      { id: 'review', title: '独立审查准备', status: 'completed', requirement: 'required', stage: 'review' },
      { id: 'device', title: '真机验证', status: 'blocked', requirement: 'required', stage: 'acceptance', blockerKind: 'objective', blocker: '设备离线' },
      { id: 'explore', title: '额外探索', status: 'failed', requirement: 'supplementary', blocker: '非必要探索失败' },
    ],
  })
  const ws = memStore([makeWorkNode(REF1, 'execution'), makeWorkNode(REF1, 'review'), planRec])

  for (const stage of ['commit', 'review', 'pr', 'merge']) {
    const res = evaluateStageReadiness({ workStore: ws, references: [REF1.key], spaceId: 'space-1', stage })
    assert.equal(res.ready, true, stage + ' 不应被关单阶段客观阻塞阻止')
    assert.equal(res.reworkCount, 0)
    assert.equal(res.productFailures.length, 0)
    assert.equal(res.untested.length, 1)
    assert.equal(res.untested[0].isPass, false)
    assert.equal(res.untested[0].isProductFailure, false)
    assert.equal(res.untested[0].countsAsRework, false)
    assert.equal(res.supplementary.length, 1)
  }

  // 合入前检查保持 ready（允许集成先行），同时保留 stageReadiness 缺口
  const preMerge = evaluatePreMergeReadiness({ workStore: ws, references: [{ reference: REF1.key }], spaceId: 'space-1' })
  assert.equal(preMerge.ready, true)
  assert.equal(preMerge.stageReadiness.untested.length, 1)

  // 关单阶段必须保持开放
  const closeRes = evaluateStageReadiness({ workStore: ws, references: [REF1.key], spaceId: 'space-1', stage: 'close' })
  assert.equal(closeRes.ready, false)
  assert.equal(closeRes.pending.length, 1)
  assert.equal(closeRes.pending[0].stepId, 'device')
  assert.equal(closeRes.reworkCount, 0)

  // 渲染结果明确区分真实交付已核实与必要验收未测（不算通过或产品失败、不计返工）
  const sha = 'a'.repeat(40)
  const receiptId = 'fm-1:' + sha
  const receiptRec = {
    workKey: 'wr-rcpt111111111111', issueKey: REF1.key, ref: REF1, spaceId: 'space-1',
    node: 'delivery', status: 'verified', action: 'merge', receiptId,
    source: { hostAction: { success: true, action: 'merge', receiptId } },
  }
  const report = buildDeliveryReadiness({
    scope: 'single',
    reference: REF1.key,
    preMerge,
    receipts: evaluateReceiptReadiness({ workStore: memStore([receiptRec]), receipts: [{ reference: REF1.key, action: 'merge', receiptId }], spaceId: 'space-1' }),
    deliveries: [{ reference: REF1.key, repoKey: REF1.repoKey, action: 'merge', status: 'merged', recordId: 'fm-1', commit: sha }],
    stageReadiness: closeRes,
    closed: false,
  })
  assert.equal(report.ready, false)
  assert.equal(report.reason, 'REQUIRED_ACCEPTANCE_PENDING')
  assert.equal(report.archive.ready, true)
  const rendered = renderDeliveryReadiness(report)
  assert.match(rendered, /必要验收/)
  assert.match(rendered, /未测/)
  assert.match(rendered, /补充检查/)

  // 明确作用域在 merge 的客观阻塞会阻止 merge 与 close，但仍不算产品失败或返工
  const mergeBlockedRec = makePlanRecord(REF2, {
    steps: [
      { id: 'ci', title: '受保护检查环境', status: 'blocked', requirement: 'required', stage: 'merge', blockerKind: 'objective', blocker: '环境维护' },
    ],
  })
  const ws2 = memStore([mergeBlockedRec])
  assert.equal(evaluateStageReadiness({ workStore: ws2, references: [REF2.key], spaceId: 'space-1', stage: 'pr' }).ready, true)
  const m2 = evaluateStageReadiness({ workStore: ws2, references: [REF2.key], spaceId: 'space-1', stage: 'merge' })
  assert.equal(m2.ready, false)
  assert.equal(m2.reworkCount, 0)
  assert.equal(m2.productFailures.length, 0)

  // 产品失败阻塞 merge 与 close 并计入返工
  const prodFailRec = makePlanRecord(REF3, {
    steps: [
      { id: 'bug', title: '登录流程', status: 'failed', requirement: 'required', blockerKind: 'product', blocker: '点击崩溃' },
    ],
  })
  const ws3 = memStore([prodFailRec])
  const m3 = evaluateStageReadiness({ workStore: ws3, references: [REF3.key], spaceId: 'space-1', stage: 'merge' })
  assert.equal(m3.ready, false)
  assert.equal(m3.productFailures.length, 1)
  assert.equal(m3.reworkCount, 1)
})

test('禁止通过拆单或取消绕过必要验收；分层交付按明确责任分别核实', () => {
  // 1) 取消必要验收不能放行
  const cancelledRec = makePlanRecord(REF1, {
    steps: [{ id: 'acc', title: '真机验收', status: 'cancelled', requirement: 'required', reason: '想跳过' }],
  })
  const cancelRes = evaluateStageReadiness({ workStore: memStore([cancelledRec]), references: [REF1.key], spaceId: 'space-1', stage: 'close' })
  assert.equal(cancelRes.ready, false)
  assert.equal(cancelRes.pending[0].code, 'REQUIRED_ACCEPTANCE_CANCELLED')

  // 2) 拆给未完成或缺失的子单不能绕过原单关单
  const splitParentUnverified = makePlanRecord(REF1, {
    steps: [{ id: 'acc', title: '真机验收', status: 'split', requirement: 'required', responsibility: 'delegated', link: 'acme/example#2' }],
  })
  const missingTarget = evaluateStageReadiness({ workStore: memStore([splitParentUnverified]), references: [REF1.key], spaceId: 'space-1', stage: 'close' })
  assert.equal(missingTarget.ready, false)
  assert.equal(missingTarget.pending[0].code, 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED')

  const splitIntakeMap = new Map([
    [REF1.key, { spaceId: 'space-1', repoKey: REF1.repoKey, number: 1, plan: { items: [{ key: REF2.key, role: 'child', included: true }] } }],
    [REF2.key, { spaceId: 'space-1', repoKey: REF2.repoKey, number: 2, parentKey: REF1.key }],
  ])
  const pendingChild = makePlanRecord(REF2, {
    steps: [{ id: 'acc', title: '真机验收', status: 'blocked', requirement: 'required', blockerKind: 'objective', blocker: '真机未到位' }],
  })
  const pendingSplit = evaluateStageReadiness({
    workStore: memStore([splitParentUnverified, pendingChild]),
    references: [REF1.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: key => splitIntakeMap.get(key) ?? null,
  })
  assert.equal(pendingSplit.ready, false)
  assert.equal(pendingSplit.pending[0].code, 'REQUIRED_ACCEPTANCE_SPLIT_PENDING')

  // 3) 循环拆单被阻断
  const cycleChild = makePlanRecord(REF2, {
    steps: [{ id: 'acc', title: '真机验收', status: 'split', requirement: 'required', responsibility: 'delegated', link: 'acme/example#1' }],
  })
  const cycleRes = evaluateStageReadiness({
    workStore: memStore([splitParentUnverified, cycleChild]),
    references: [REF1.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: key => splitIntakeMap.get(key) ?? null,
  })
  assert.equal(cycleRes.ready, false)
  assert.equal(cycleRes.pending[0].code, 'REQUIRED_ACCEPTANCE_SPLIT_CYCLE')

  // 4) 伪造上级责任分层（无真实父子关系或上级未承接必要验收）不能绕过
  const fakeChild = makePlanRecord(REF2, {
    steps: [{ id: 'acc', title: '真机验收', status: 'split', requirement: 'required', responsibility: 'parent', link: 'acme/example#1' }],
  })
  const unrelatedParent = makePlanRecord(REF1, {
    steps: [{ id: 'other', title: '无关项', status: 'completed', requirement: 'required' }],
  })
  const fakeLayered = evaluateStageReadiness({
    workStore: memStore([fakeChild, unrelatedParent]),
    references: [REF2.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: key => (key === REF1.key ? { repoKey: REF1.repoKey, number: 1, plan: { items: [] } } : { repoKey: REF2.repoKey, number: 2 }),
  })
  assert.equal(fakeLayered.ready, false)
  assert.equal(fakeLayered.pending[0].code, 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED')

  // 5) 真实分层交付：上级跟踪子单并明确以必要验收持有整体责任 -> 子单自身边界可关，上级保持开放
  const realParent = makePlanRecord(REF1, {
    steps: [
      { id: 'acc', title: '真机验收', status: 'blocked', requirement: 'required', blockerKind: 'objective', blocker: '真机暂缓' },
    ],
  })
  const realChild = makePlanRecord(REF2, {
    steps: [
      { id: 'unit', title: '模块单测', status: 'completed', requirement: 'required', responsibility: 'self' },
      { id: 'acc', title: '真机验收', status: 'split', requirement: 'required', responsibility: 'parent', link: 'acme/example#1' },
    ],
  })
  const intakeMap = new Map([
    [REF1.key, { repoKey: REF1.repoKey, number: 1, plan: { items: [{ key: REF2.key, role: 'child', included: true }] } }],
    [REF2.key, { repoKey: REF2.repoKey, number: 2, parentKey: REF1.key }],
  ])
  const childClose = evaluateStageReadiness({
    workStore: memStore([realParent, realChild]),
    references: [REF2.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: key => intakeMap.get(key) ?? null,
  })
  assert.equal(childClose.ready, true)
  assert.equal(childClose.layered.length, 1)
  assert.equal(childClose.layered[0].ownerRef, REF1.key)

  const parentClose = evaluateStageReadiness({
    workStore: memStore([realParent, realChild]),
    references: [REF1.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: key => intakeMap.get(key) ?? null,
  })
  assert.equal(parentClose.ready, false)
  assert.equal(parentClose.pending[0].stepId, 'acc')
  assert.equal(parentClose.reworkCount, 0)

  // 6) 承接子单具备真实父子登记且对应必要验收完成后，委托拆分放行
  const delegatedIntakeMap = new Map([
    [REF1.key, { spaceId: 'space-1', repoKey: REF1.repoKey, number: 1, plan: { items: [{ key: REF2.key, role: 'child', included: true }] } }],
    [REF2.key, { spaceId: 'space-1', repoKey: REF2.repoKey, number: 2, parentKey: REF1.key }],
  ])
  const doneChild = makePlanRecord(REF2, {
    steps: [{ id: 'acc', title: '真机验收', status: 'completed', requirement: 'required' }],
  })
  const doneSplit = evaluateStageReadiness({
    workStore: memStore([splitParentUnverified, doneChild]),
    references: [REF1.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: key => delegatedIntakeMap.get(key) ?? null,
  })
  assert.equal(doneSplit.ready, true)
})

test('委托拆分与分层交付必须核实真实父子登记及具体对应必要验收，且不以无关阶段缺口误拦', () => {
  const splitParent = makePlanRecord(REF1, {
    steps: [{ id: 'device', title: '真机验收', status: 'split', requirement: 'required', stage: 'close', responsibility: 'delegated', link: 'acme/example#2' }],
  })
  const linkedMap = new Map([
    [REF1.key, { spaceId: 'space-1', repoKey: REF1.repoKey, number: 1, plan: { items: [{ key: REF2.key, role: 'child', included: true }] } }],
    [REF2.key, { spaceId: 'space-1', repoKey: REF2.repoKey, number: 2, parentKey: REF1.key }],
  ])
  const linkedLookup = key => linkedMap.get(key) ?? null

  // 1) 返修复现反例：intakeLookup 为空且 #2 仅有 supplementary docs 拼写检查 completed -> 必须阻止关单
  const suppOnlyChild = makePlanRecord(REF2, {
    steps: [{ id: 'docs', title: '文档拼写检查', status: 'completed', requirement: 'supplementary' }],
  })
  const suppNoIntake = evaluateStageReadiness({
    workStore: memStore([splitParent, suppOnlyChild]),
    references: [REF1.key],
    spaceId: 'space-1',
    stage: 'close',
  })
  assert.equal(suppNoIntake.ready, false, '无父子登记且仅补充项已完成不得放行关单')
  assert.equal(suppNoIntake.stages.close.ready, false)
  assert.equal(suppNoIntake.stages.merge.ready, true, 'close 阶段缺口不得误拦 merge 阶段')
  assert.equal(suppNoIntake.pending[0].code, 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED')

  // 2) 即使具备父子登记，#2 仅补充项完成或仅有无关已完成必要项 -> 仍阻止关单
  const suppWithLink = evaluateStageReadiness({
    workStore: memStore([splitParent, suppOnlyChild]),
    references: [REF1.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: linkedLookup,
  })
  assert.equal(suppWithLink.ready, false, '仅补充项 completed 不得抵扣必要验收')
  assert.equal(suppWithLink.pending[0].code, 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED')

  const unrelatedRequiredChild = makePlanRecord(REF2, {
    steps: [{ id: 'lint', title: '静态检查', status: 'completed', requirement: 'required' }],
  })
  const unrelatedRes = evaluateStageReadiness({
    workStore: memStore([splitParent, unrelatedRequiredChild]),
    references: [REF1.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: linkedLookup,
  })
  assert.equal(unrelatedRes.ready, false, '无关已完成必要项不得抵扣目标必要验收')
  assert.equal(unrelatedRes.pending[0].code, 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED')

  // 3) 未关联同名同编号项（intakeLookup 为空、单向链接或跨空间）-> 阻止关单
  const sameNameChild = makePlanRecord(REF2, {
    steps: [{ id: 'device', title: '真机验收', status: 'completed', requirement: 'required' }],
  })
  const unlinkedSameName = evaluateStageReadiness({
    workStore: memStore([splitParent, sameNameChild]),
    references: [REF1.key],
    spaceId: 'space-1',
    stage: 'close',
  })
  assert.equal(unlinkedSameName.ready, false, '未关联同名同编号项不得放行关单')
  assert.equal(unlinkedSameName.pending[0].code, 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED')

  const crossSpaceMap = new Map([
    [REF1.key, { spaceId: 'space-1', repoKey: REF1.repoKey, number: 1, plan: { items: [{ key: REF2.key, role: 'child', included: true }] } }],
    [REF2.key, { spaceId: 'space-2', repoKey: REF2.repoKey, number: 2, parentKey: REF1.key }],
  ])
  const crossSpaceRes = evaluateStageReadiness({
    workStore: memStore([splitParent, sameNameChild]),
    references: [REF1.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: key => crossSpaceMap.get(key) ?? null,
  })
  assert.equal(crossSpaceRes.ready, false, '跨空间父子记录不得放行关单')

  // 同编号但不同标题也不得抵扣
  const sameIdDiffTitle = makePlanRecord(REF2, {
    steps: [{ id: 'device', title: '文档拼写', status: 'completed', requirement: 'required' }],
  })
  const idMismatch = evaluateStageReadiness({
    workStore: memStore([splitParent, sameIdDiffTitle]),
    references: [REF1.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: linkedLookup,
  })
  assert.equal(idMismatch.ready, false, '同编号不同标题不得抵扣目标必要验收')

  // 4) parent 分层复核：仅计划单向链接、伪造单边 parentKey、或同编号不同标题均阻止关单
  const childLayered = makePlanRecord(REF2, {
    steps: [
      { id: 'unit', title: '单测', status: 'completed', requirement: 'required', responsibility: 'self' },
      { id: 'device', title: '真机验收', status: 'split', requirement: 'required', stage: 'close', responsibility: 'parent', link: 'acme/example#1' },
    ],
  })
  const parentOneWayLink = makePlanRecord(REF1, {
    steps: [
      { id: 'device', title: '真机验收', status: 'blocked', requirement: 'required', blockerKind: 'objective', blocker: '等待真机' },
      { id: 'track', title: '跟踪子单', status: 'split', requirement: 'required', link: 'acme/example#2' },
    ],
  })
  const oneWayLayered = evaluateStageReadiness({
    workStore: memStore([childLayered, parentOneWayLink]),
    references: [REF2.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: null,
  })
  assert.equal(oneWayLayered.ready, false, 'parent 分层不得仅凭计划单向链接认定父子归属')
  assert.equal(oneWayLayered.pending[0].code, 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED')

  const oneSidedChildMap = new Map([
    [REF1.key, { spaceId: 'space-1', repoKey: REF1.repoKey, number: 1, plan: { items: [] } }],
    [REF2.key, { spaceId: 'space-1', repoKey: REF2.repoKey, number: 2, parentKey: REF1.key }],
  ])
  const oneSidedLayered = evaluateStageReadiness({
    workStore: memStore([childLayered, parentOneWayLink]),
    references: [REF2.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: key => oneSidedChildMap.get(key) ?? null,
  })
  assert.equal(oneSidedLayered.ready, false, 'parent 未登记子单时单边 child.parentKey 不得放行分层')

  const parentDiffTitle = makePlanRecord(REF1, {
    steps: [{ id: 'device', title: '其他任务', status: 'blocked', requirement: 'required', blockerKind: 'objective', blocker: '无关' }],
  })
  const titleMismatchLayered = evaluateStageReadiness({
    workStore: memStore([childLayered, parentDiffTitle]),
    references: [REF2.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: linkedLookup,
  })
  assert.equal(titleMismatchLayered.ready, false, 'parent 分层同编号不同标题不得视为已承接')

  // 5) 委托回指 parent 形成循环（#1 -> #2 -> #1）必须阻断，不能被 parent 分层吞掉
  const bounceChild = makePlanRecord(REF2, {
    steps: [{ id: 'device', title: '真机验收', status: 'split', requirement: 'required', responsibility: 'parent', link: 'acme/example#1' }],
  })
  const bounceCycle = evaluateStageReadiness({
    workStore: memStore([splitParent, bounceChild]),
    references: [REF1.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: linkedLookup,
  })
  assert.equal(bounceCycle.ready, false)
  assert.equal(bounceCycle.pending[0].code, 'REQUIRED_ACCEPTANCE_SPLIT_CYCLE')

  // 6) 正例与阶段隔离：#2 完成对应项但自身另有 close 阶段未测项 -> #1 对应阶段放行，#2 自身仍阻断关单
  const parentReviewSplit = makePlanRecord(REF1, {
    steps: [{ id: 'rev-chk', title: '审查核对', status: 'split', requirement: 'required', stage: 'review', responsibility: 'delegated', link: 'acme/example#2' }],
  })
  const childMatchPlusLateGap = makePlanRecord(REF2, {
    steps: [
      { id: 'rev-chk', title: '审查核对', status: 'completed', requirement: 'required', stage: 'review' },
      { id: 'late-close', title: '后续真机压测', status: 'blocked', requirement: 'required', stage: 'close', blockerKind: 'objective', blocker: '设备离线' },
    ],
  })
  const parentReviewOk = evaluateStageReadiness({
    workStore: memStore([parentReviewSplit, childMatchPlusLateGap]),
    references: [REF1.key],
    spaceId: 'space-1',
    stage: 'review',
    intakeLookup: linkedLookup,
  })
  assert.equal(parentReviewOk.ready, true, '承接工单无关 close 阶段缺口不得阻断 #1 的 review 阶段')
  const childCloseBlocked = evaluateStageReadiness({
    workStore: memStore([parentReviewSplit, childMatchPlusLateGap]),
    references: [REF2.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: linkedLookup,
  })
  assert.equal(childCloseBlocked.ready, false, '#2 自身未完成项仍阻止 #2 关单')

  // 7) 多层 owner-split 中间父级（#1 root 持有 ownerSplits，#3 directParentKey=#2, parentKey=#1）
  const midMap = new Map([
    [REF1.key, { spaceId: 'space-1', repoKey: REF1.repoKey, number: 1, plan: { items: [{ key: REF2.key, role: 'summary', included: true }, { key: REF3.key, parentKey: REF2.key, role: 'child', included: true }], ownerSplits: [{ key: REF3.key, parentKey: REF2.key }] } }],
    [REF2.key, { spaceId: 'space-1', repoKey: REF2.repoKey, number: 2, parentKey: REF1.key, directParentKey: REF1.key }],
    [REF3.key, { spaceId: 'space-1', repoKey: REF3.repoKey, number: 3, parentKey: REF1.key, directParentKey: REF2.key }],
  ])
  const midParentPlan = makePlanRecord(REF2, {
    steps: [{ id: 'device', title: '真机验收', status: 'split', requirement: 'required', stage: 'close', responsibility: 'delegated', link: 'acme/example#3' }],
  })
  const grandChildDone = makePlanRecord(REF3, {
    steps: [{ id: 'device', title: '真机验收', status: 'completed', requirement: 'required', stage: 'close' }],
  })
  const midOk = evaluateStageReadiness({
    workStore: memStore([midParentPlan, grandChildDone]),
    references: [REF2.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: key => midMap.get(key) ?? null,
  })
  assert.equal(midOk.ready, true, '中间父级通过 root.plan.ownerSplits 可核实并放行已完成承接')

  const grandChildIntake = midMap.get(REF3.key)
  midMap.set(REF3.key, { ...grandChildIntake, directParentKey: REF1.key })
  const wrongParent = evaluateStageReadiness({
    workStore: memStore([midParentPlan, grandChildDone]),
    references: [REF2.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: key => midMap.get(key) ?? null,
  })
  assert.equal(wrongParent.ready, false, '根单台账不能覆盖冲突的直接父级')

  midMap.set(REF3.key, grandChildIntake)
  const rootIntake = midMap.get(REF1.key)
  midMap.set(REF1.key, {
    ...rootIntake,
    plan: {
      ...rootIntake.plan,
      ownerSplits: [{ key: REF3.key, parentKey: REF2.key, splitMeta: { originPlanStepId: 'different-device' } }],
    },
  })
  const wrongOrigin = evaluateStageReadiness({
    workStore: memStore([midParentPlan, grandChildDone]),
    references: [REF2.key],
    spaceId: 'space-1',
    stage: 'close',
    intakeLookup: key => midMap.get(key) ?? null,
  })
  assert.equal(wrongOrigin.ready, false, '同名已完成验收不能覆盖冲突的已登记来源步骤')
})

const FAKE_GH = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs')",
  'const stateFile = process.env.HIVE_FAKE_GH_STATE',
  "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
  'const args = process.argv.slice(2)',
  "const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))",
  "if (state.offline) { process.stderr.write('Could not resolve host: api.github.com\\n'); process.exit(1) }",
  "if (args[0] === 'api' && args.includes('user')) { process.stdout.write(state.viewer + '\\n'); process.exit(0) }",
  "if (args[0] === 'api' && args.includes('PATCH')) {",
  "  const endpoint = String(args.find(v => v.startsWith('repos/')) ?? '')",
  "  const m = /^repos\\/([^/]+\\/[^/]+)\\/issues\\/comments\\/(\\d+)$/.exec(endpoint)",
  "  if (!m) process.exit(9)",
  "  const commentId = Number(m[2])",
  "  const payload = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8'))",
  "  let found = null",
  "  for (const issue of Object.values(state.issues)) { const hit = issue.comments.find(c => Number(c.id) === commentId); if (hit) { found = hit; break } }",
  "  if (!found) process.exit(4)",
  "  found.body = payload.body; save()",
  "  process.stdout.write(JSON.stringify({ id: commentId, html_url: found.url, user: { login: found.author }, body: found.body }))",
  "  process.exit(0)",
  "}",
  "if (args[0] === 'api') {",
  "  const endpoint = String(args.find(v => v.startsWith('repos/')) ?? '')",
  "  const parts = endpoint.slice(6).split('/')",
  "  const slug = parts.slice(0, 2).join('/')",
  "  const tail = parts.slice(2).join('/')",
  '  const repo = state.repos[slug]',
  '  if (!repo) process.exit(4)',
  "  if (tail === '') { process.stdout.write(JSON.stringify(repo)); process.exit(0) }",
  "  const m = /^issues\\/(\\d+)(\\/comments)?(?:\\?.*)?$/.exec(tail)",
  '  if (!m) process.exit(2)',
  "  const key = 'github.com/' + slug + '#' + Number(m[1])",
  '  const issue = state.issues[key]',
  '  if (!issue) process.exit(4)',
  '  if (m[2]) {',
  "    process.stdout.write(JSON.stringify([issue.comments.map(c => ({ id: c.id, url: 'https://api.github.com/repos/' + slug + '/issues/comments/' + c.id, html_url: c.url, user: { login: c.author }, body: c.body, created_at: c.createdAt, updated_at: c.createdAt }))]))",
  '    process.exit(0)',
  '  }',
  "  process.stdout.write(JSON.stringify({ number: Number(m[1]), url: 'https://api.github.com/repos/' + slug + '/issues/' + m[1], html_url: issue.url, state: 'open', title: issue.title, locked: false, body: issue.body, comments: issue.comments.length }))",
  '  process.exit(0)',
  '}',
  "if (args[0] === 'issue' && args[1] === 'comment') {",
  '  const number = Number(args[2])',
  "  const slug = args[args.indexOf('--repo') + 1].replace(/^github\\.com\\//, '')",
  "  const key = 'github.com/' + slug + '#' + number",
  '  const issue = state.issues[key]',
  "  const body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8')",
  '  const id = state.nextId++',
  "  const url = issue.url + '#issuecomment-' + id",
  "  issue.comments.push({ id, author: state.viewer, body, url, createdAt: '2026-12-29T00:00:00Z' })",
  '  state.posts += 1; save()',
  "  process.stdout.write(url + '\\n'); process.exit(0)",
  '}',
  'process.exit(2)',
].join('\n')

function bootPlugin({ beforeApply = null, linkChild = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-staged-delivery-'))
  const stateDir = path.join(root, 'state')
  const wsDir = path.join(root, 'repo')
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(wsDir, { recursive: true })
  fs.mkdirSync(binDir, { recursive: true })
  fs.mkdirSync(path.join(root, 'wt-1'), { recursive: true })
  fs.writeFileSync(path.join(binDir, 'gh'), FAKE_GH, { mode: 0o755 })
  const ghStatePath = path.join(root, 'gh-state.json')
  fs.writeFileSync(ghStatePath, JSON.stringify({
    viewer: 'alice', nextId: 1000, posts: 0,
    repos: { 'acme/example': { full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } } },
    issues: {
      [REF1.key]: {
        number: 1, url: REF1.url, title: '阶段交付工单',
        body: '## 交付方式\n正式合入到 dev\n\n## 验收标准\n- 编译与单测通过\n- 真机验证通过',
        comments: [],
      },
      [REF2.key]: {
        number: 2, url: REF2.url, title: '承接真机验收子单',
        body: '## 交付方式\n正式合入到 dev\n\n## 验收标准\n- 真机验证通过',
        comments: [],
      },
    },
  }, null, 2))
  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = hive.createSpace({ name: '阶段交付测试空间' })
  hive.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-1', title: 'example', path: wsDir },
    repoFacts: { gitRoot: wsDir, repoName: 'example', remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' }, devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' }, account: { status: 'verified', login: 'alice', host: 'github.com' } },
  })
  hive.setManagerSession({ spaceId: space.id, sessionId: 'main-1' })
  hive.setOwnerSession({ spaceId: space.id, sessionId: 'owner-1', workspaceId: 'ws-1' })
  const freshSpace = hive.getSpace(space.id)
  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const ref1 = parseIssueReference('acme/example#1')
  const ref2 = parseIssueReference('acme/example#2')
  const issue1 = { url: ref1.url, title: '阶段交付工单', state: 'OPEN', labels: [], bodyExcerpt: '正式合入到 dev', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' }
  const issue2 = { url: ref2.url, title: '承接真机验收子单', state: 'OPEN', labels: [], bodyExcerpt: '正式合入到 dev', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' }
  if (linkChild) {
    const planItems = [
      { key: ref1.key, repoKey: ref1.repoKey, owner: ref1.owner, repo: ref1.repo, number: 1, title: issue1.title, role: 'root', included: true, cancelled: false },
      { key: ref2.key, repoKey: ref2.repoKey, owner: ref2.owner, repo: ref2.repo, number: 2, title: issue2.title, role: 'child', parentKey: ref1.key, iterationKey: ref1.key, included: true, cancelled: false },
    ]
    intakes.takeOverPlan({
      space: freshSpace,
      rootRef: ref1,
      rootIssue: issue1,
      plan: { version: 1, generatedAt: '2026-12-29T00:00:00Z', items: planItems, truncated: false, ignored: [] },
      included: [{ ref: ref2, issue: issue2, item: planItems[1] }],
      sessionId: 'main-1',
      startRequested: true,
    })
  } else {
    for (const [ref, issue] of [[ref1, issue1], [ref2, issue2]]) {
      intakes.takeOver({
        space: freshSpace,
        ref,
        issue,
        sessionId: 'main-1',
        startRequested: true,
        originalIssue: { body: '## 交付方式\n正式合入到 dev\n\n## 验收标准\n- 编译与单测通过\n- 真机验证通过', updatedAt: '2026-12-29T00:00:00Z' },
      })
    }
  }
  const sha = 'b'.repeat(40)
  const fmStore = openFinalMergeStore(path.join(stateDir, 'final-merges.json'))
  const fmApproved = fmStore.approve({
    spaceId: space.id,
    intake: { repoKey: REF1.repoKey, number: 1 },
    releaseId: 'rel-1',
    candidate: { commit: sha },
    target: { branch: 'dev', head: 'a'.repeat(40), verifiedAt: '2026-12-29T00:00:00Z' },
    approvedBy: 'alice',
    instruction: '批准合入 dev',
    source: { kind: 'native-user-turn', sessionId: 'main-1', seq: 1, at: '2026-12-29T00:00:00Z' },
  })
  fmStore.recordReceipt(fmApproved.id, { state: 'confirmed', phase: 'merge', prNumber: 12, prUrl: 'https://github.com/acme/example/pull/12', head: sha, base: 'a'.repeat(40), eventId: 'merge-ev-1', detail: '已合入' })
  const mergeReceiptId = fmApproved.id + ':' + sha
  const workStore = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
  workStore.save({
    workKey: 'wr-1000000000000001', issueKey: REF1.key, ref: REF1, spaceId: space.id,
    role: 'execution', kind: 'execution', node: 'execution', status: 'verified',
    source: { repoKey: REF1.repoKey }, action: null, receiptId: null,
    title: '执行', summary: '已实现', tradeoffs: [], version: sha, verification: [], evidence: [], nextSteps: [], blockers: [],
    markdown: 'exec\n<!-- ghost-hive-work-record v1 issue=' + REF1.key + ' key=wr-1000000000000001 -->\n', digest: '1'.repeat(64), contentDigest: '2'.repeat(64), redacted: false,
    origin: { spaceId: space.id, repoKey: REF1.repoKey, issueKey: REF1.key, sessionId: 'exec-1' },
    gap: null, receipt: { url: REF1.url + '#issuecomment-1', author: 'alice', digest: '1'.repeat(64) }, candidate: null, absenceChecks: 0, baselineCommentIds: [], pendingWrite: false,
    attempts: [], createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z', createdBy: 'exec-1', verifiedAt: '2026-12-29T00:00:00Z', verifiedBySession: 'exec-1',
  })
  workStore.save({
    workKey: 'wr-1000000000000002', issueKey: REF1.key, ref: REF1, spaceId: space.id,
    role: 'reviewer', kind: 'review', node: 'review', status: 'verified',
    source: { repoKey: REF1.repoKey }, action: null, receiptId: null,
    title: '审查', summary: '已通过', tradeoffs: [], version: sha, verification: [], evidence: [], nextSteps: [], blockers: [],
    markdown: 'rev\n<!-- ghost-hive-work-record v1 issue=' + REF1.key + ' key=wr-1000000000000002 -->\n', digest: '3'.repeat(64), contentDigest: '4'.repeat(64), redacted: false,
    origin: { spaceId: space.id, repoKey: REF1.repoKey, issueKey: REF1.key, sessionId: 'reviewer-1' },
    gap: null, receipt: { url: REF1.url + '#issuecomment-2', author: 'alice', digest: '3'.repeat(64) }, candidate: null, absenceChecks: 0, baselineCommentIds: [], pendingWrite: false,
    attempts: [], createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z', createdBy: 'reviewer-1', verifiedAt: '2026-12-29T00:00:00Z', verifiedBySession: 'reviewer-1',
  })
  workStore.save({
    workKey: 'wr-1000000000000003', issueKey: REF1.key, ref: REF1, spaceId: space.id,
    role: 'manager', kind: 'delivery', node: 'delivery', status: 'verified',
    source: { repoKey: REF1.repoKey, hostAction: { success: true, action: 'merge', receiptId: mergeReceiptId } },
    action: 'merge', receiptId: mergeReceiptId,
    title: '合入回执', summary: '已合入', tradeoffs: [], version: sha, verification: [], evidence: [], nextSteps: [], blockers: [],
    markdown: 'merge\n<!-- ghost-hive-work-record v1 issue=' + REF1.key + ' key=wr-1000000000000003 -->\n', digest: '5'.repeat(64), contentDigest: '6'.repeat(64), redacted: false,
    origin: { spaceId: space.id, repoKey: REF1.repoKey, issueKey: REF1.key, sessionId: 'main-1' },
    gap: null, receipt: { url: REF1.url + '#issuecomment-3', author: 'alice', digest: '5'.repeat(64) }, candidate: null, absenceChecks: 0, baselineCommentIds: [], pendingWrite: false,
    attempts: [], createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z', createdBy: 'main-1', verifiedAt: '2026-12-29T00:00:00Z', verifiedBySession: 'main-1',
  })

  const captured = []
  const disposers = []
  const noop = () => {}
  const wsRecord = { id: 'ws-1', title: 'example', path: wsDir, sessionIds: ['main-1', 'owner-1'] }
  const workspaceRegistry = { get: id => (id === 'ws-1' ? wsRecord : undefined), list: () => [wsRecord] }
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workingDirectory: { get: () => wsDir },
    workspaceRegistry,
    sessionController: {}, sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {},
    subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect: install => { const dispose = install(); if (typeof dispose === 'function') disposers.push(dispose) },
    workspaceRegistry, reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const seed = beforeApply ? beforeApply({ root, stateDir, wsDir, space: freshSpace, sha }) : null
  apply(ctx, { stateDir, pollEnabled: false })
  return {
    root, stateDir, wsDir, ghStatePath, space: freshSpace, sha, seed,
    tool: name => captured.find(item => item.name === name),
    dispose: () => { while (disposers.length) { try { disposers.pop()() } catch {} } },
  }
}

test('真实 apply 公开工具端到端：sync_issue_plan 写入带客观阻塞的必要验收 -> read_delivery_readiness 区分已合入与关单缺口', async () => {
  const fx = bootPlugin()
  const saved = { PATH: process.env.PATH, HIVE_FAKE_GH_STATE: process.env.HIVE_FAKE_GH_STATE, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM }
  process.env.PATH = path.dirname(fx.ghStatePath) + path.sep + 'bin' + path.delimiter + saved.PATH
  process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  try {
    await resumeManagement(fx.tool('hive_lifecycle'), 'main-1', fx.wsDir)
    const managerExec = { agent: { session: { id: 'main-1', header: { cwd: fx.wsDir } } } }
    const syncRes = await fx.tool('hive_sync_issue_plan').execute({
      reference: 'acme/example#1',
      action: 'create',
      plan: {
        goal: '验证阶段交付',
        steps: [
          { id: 'impl', title: '代码实现', status: 'completed', requirement: 'required', stage: 'commit' },
          { id: 'device', title: '真机验证', status: 'blocked', requirement: 'required', stage: 'acceptance', blockerKind: 'objective', blocker: '真机离线' },
          { id: 'explore', title: '补充探索', status: 'blocked', requirement: 'supplementary', blocker: '补充检查不阻塞' },
        ],
      },
    }, managerExec)
    assert.equal(syncRes.verified, true, JSON.stringify(syncRes))
    assert.equal(syncRes.stageReadiness.stages.merge.ready, true)
    assert.equal(syncRes.stageReadiness.stages.close.ready, false)
    assert.equal(syncRes.stageReadiness.reworkCount, 0)

    const readiness = await fx.tool('hive_read_delivery_readiness').execute({
      main: 'acme/example#1',
      scope: 'single',
    }, managerExec)
    assert.equal(readiness.delivery.status, 'delivered')
    assert.equal(readiness.archive.ready, true)
    assert.equal(readiness.stageReadiness.ready, false)
    assert.equal(readiness.ready, false)
    assert.equal(readiness.reason, 'REQUIRED_ACCEPTANCE_PENDING')
    assert.equal(readiness.untested.length, 1)
    assert.equal(readiness.supplementary.length, 1)
    assert.equal(readiness.reworkCount, 0)

    // 通过公开工具验证拆单不能绕过必要验收，直到承接工单完成并核实才放行
    await assert.rejects(
      () => fx.tool('hive_sync_issue_plan').execute({
        reference: 'acme/example#1',
        action: 'update',
        expectedCommentDigest: syncRes.comment.digest,
        plan: {
          steps: [{ id: 'acc', title: '自拆绕过', status: 'split', requirement: 'required', link: 'acme/example#1' }],
        },
      }, managerExec),
      err => err.code === 'PLAN_SPLIT_SELF_FORBIDDEN',
    )

    // 拆给 #2 但 #2 尚无计划 -> #1 仍未就绪
    await fx.tool('hive_sync_issue_plan').execute({
      reference: 'acme/example#1',
      action: 'update',
      expectedCommentDigest: syncRes.comment.digest,
      plan: {
        steps: [
          { id: 'impl', title: '代码实现', status: 'completed', requirement: 'required', stage: 'commit' },
          { id: 'device', title: '真机验证', status: 'split', requirement: 'required', responsibility: 'delegated', link: 'acme/example#2' },
        ],
      },
    }, managerExec)
    const splitBlocked = await fx.tool('hive_read_delivery_readiness').execute({ main: 'acme/example#1', scope: 'single' }, managerExec)
    assert.equal(splitBlocked.ready, false)
    assert.equal(splitBlocked.reason, 'REQUIRED_ACCEPTANCE_PENDING')
    assert.equal(splitBlocked.pending.some(p => p.code === 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED'), true)

    // 无父子登记时，即使 #2 同名同编号完成，#1 仍必须阻断
    await fx.tool('hive_sync_issue_plan').execute({
      reference: 'acme/example#2',
      action: 'create',
      plan: {
        steps: [{ id: 'device', title: '真机验证', status: 'completed', requirement: 'required' }],
      },
    }, managerExec)
    const unlinkedDone = await fx.tool('hive_read_delivery_readiness').execute({ main: 'acme/example#1', scope: 'single' }, managerExec)
    assert.equal(unlinkedDone.ready, false)
    assert.equal(unlinkedDone.reason, 'REQUIRED_ACCEPTANCE_PENDING')
    assert.equal(unlinkedDone.pending.some(p => p.code === 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED'), true)

    // 真实父子登记（takeOverPlan）：#2 仅补充项完成仍阻断，完成对应必要验收后 #1 就绪
    const fxLinked = bootPlugin({ linkChild: true })
    try {
      process.env.PATH = path.dirname(fxLinked.ghStatePath) + path.sep + 'bin' + path.delimiter + saved.PATH
      process.env.HIVE_FAKE_GH_STATE = fxLinked.ghStatePath
      await resumeManagement(fxLinked.tool('hive_lifecycle'), 'main-1', fxLinked.wsDir)
      const lm = { agent: { session: { id: 'main-1', header: { cwd: fxLinked.wsDir } } } }
      await fxLinked.tool('hive_sync_issue_plan').execute({
        reference: 'acme/example#1',
        action: 'create',
        plan: {
          steps: [
            { id: 'impl', title: '代码实现', status: 'completed', requirement: 'required', stage: 'commit' },
            { id: 'device', title: '真机验证', status: 'split', requirement: 'required', responsibility: 'delegated', link: 'acme/example#2' },
          ],
        },
      }, lm)
      const childSupp = await fxLinked.tool('hive_sync_issue_plan').execute({
        reference: 'acme/example#2',
        action: 'create',
        plan: {
          steps: [{ id: 'docs', title: '文档拼写检查', status: 'completed', requirement: 'supplementary' }],
        },
      }, lm)
      const suppBlocked = await fxLinked.tool('hive_read_delivery_readiness').execute({ main: 'acme/example#1', scope: 'auto' }, lm)
      assert.equal(suppBlocked.scope, 'iteration')
      assert.equal(suppBlocked.ready, false)
      assert.equal(suppBlocked.stageReadiness.stages.close.ready, false)
      assert.equal(suppBlocked.pending.some(p => p.code === 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED'), true)

      await fxLinked.tool('hive_sync_issue_plan').execute({
        reference: 'acme/example#2',
        action: 'update',
        expectedCommentDigest: childSupp.comment.digest,
        plan: {
          steps: [{ id: 'device', title: '真机验证', status: 'completed', requirement: 'required' }],
        },
      }, lm)
      const splitDone = await fxLinked.tool('hive_read_delivery_readiness').execute({ main: 'acme/example#1', scope: 'auto' }, lm)
      assert.equal(splitDone.scope, 'iteration')
      assert.equal(splitDone.stageReadiness.ready, true)
      assert.equal(splitDone.stageReadiness.stages.close.ready, true)
      assert.equal(splitDone.pending.some(p => p.kind === 'required-acceptance'), false)
    } finally {
      fxLinked.dispose()
      fs.rmSync(fxLinked.root, { recursive: true, force: true })
      process.env.PATH = path.dirname(fx.ghStatePath) + path.sep + 'bin' + path.delimiter + saved.PATH
      process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
    }

    // 公开 PR 入口（hive_request_direct_final_pr）受 pr 阶段必要检查/产品失败阻塞，不进入创建 PR 流程
    const splitDonePlan = await fx.tool('hive_read_issue_plan').execute({ reference: 'acme/example#1' }, managerExec)
    const prBlockedSync = await fx.tool('hive_sync_issue_plan').execute({
      reference: 'acme/example#1',
      action: 'update',
      expectedCommentDigest: splitDonePlan.comment.digest,
      plan: {
        steps: [
          { id: 'impl', title: '代码实现', status: 'completed', requirement: 'required', stage: 'commit' },
          { id: 'lint', title: 'PR 前置检查', status: 'blocked', requirement: 'required', stage: 'pr', blockerKind: 'objective', blocker: '环境维护' },
        ],
      },
    }, managerExec)
    assert.equal(prBlockedSync.verified, true)
    assert.equal(prBlockedSync.stageReadiness.stages.commit.ready, true)
    assert.equal(prBlockedSync.stageReadiness.stages.pr.ready, false)
    assert.equal(prBlockedSync.stageReadiness.reworkCount, 0)
    await assert.rejects(
      () => fx.tool('hive_request_direct_final_pr').execute({ main: 'acme/example#1' }, managerExec),
      err => err.code === 'REQUIRED_ACCEPTANCE_PENDING' && err.stageReadiness?.reworkCount === 0,
    )

    // 公开执行 PR / 合入入口受 pr / merge 阶段阻塞，且提交阶段仍就绪、返工计数按客观/产品区分
    const mergeFailSync = await fx.tool('hive_sync_issue_plan').execute({
      reference: 'acme/example#1',
      action: 'update',
      expectedCommentDigest: prBlockedSync.comment.digest,
      plan: {
        steps: [
          { id: 'impl', title: '代码实现', status: 'completed', requirement: 'required', stage: 'commit' },
          { id: 'bug', title: '回归缺陷', status: 'failed', requirement: 'required', stage: 'merge', blockerKind: 'product', blocker: '关键断言失败' },
        ],
      },
    }, managerExec)
    assert.equal(mergeFailSync.verified, true)
    assert.equal(mergeFailSync.stageReadiness.stages.pr.ready, true)
    assert.equal(mergeFailSync.stageReadiness.stages.merge.ready, false)
    assert.equal(mergeFailSync.stageReadiness.reworkCount, 1)
    await assert.rejects(
      () => fx.tool('hive_merge_execution_pr').execute({ main: 'acme/example#1' }, managerExec),
      err => err.code === 'REQUIRED_ACCEPTANCE_PENDING' && err.stageReadiness?.reworkCount === 1,
    )
  } finally {
    fx.dispose()
    Object.entries(saved).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v })
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})

test('未核实 pendingPlan 同 ID 篡改不得掩盖已核实基线的 required 与阶段，补充检查不阻塞审查', () => {
  const mkPlan = (workKey, status, steps, extra = {}) => {
    const rendered = prepareIssuePlan(REF1, { steps })
    return {
      workKey, issueKey: REF1.key, ref: REF1, spaceId: 'sp-1', role: 'manager', kind: 'plan', node: 'plan',
      source: { repoKey: REF1.repoKey }, status, markdown: rendered.markdown, digest: rendered.digest,
      createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z',
      ...extra,
    }
  }
  const basePlan = prepareIssuePlan(REF1, {
    steps: [
      { id: 'rev-gate', title: '审查前自检', status: 'blocked', requirement: 'required', stage: 'review', blockerKind: 'objective', blocker: '环境缺失' },
      { id: 'opt-note', title: '补充巡检', status: 'failed', requirement: 'supplementary', stage: 'review', blockerKind: 'product', blocker: '非阻塞提示' },
    ],
  })
  // 1) 原地变更（与 executeSyncIssuePlan 离线 deferred 一致）：同条记录 status='deferred'，baseline.plan 保留基线，pendingPlan 临时降级同 ID
  const weakPlan = prepareIssuePlan(REF1, {
    steps: [
      { id: 'rev-gate', title: '审查前自检', status: 'completed', requirement: 'supplementary', stage: 'close' },
      { id: 'opt-note', title: '补充巡检', status: 'failed', requirement: 'supplementary', stage: 'review', blockerKind: 'product', blocker: '非阻塞提示' },
    ],
  })
  const inPlaceStore = memStore([
    mkPlan('plan:sp-1:' + REF1.key, 'deferred', weakPlan.steps, {
      baseline: { comment: { rawId: 'c1', url: REF1.url + '#issuecomment-1', author: 'alice', digest: 'a'.repeat(64) }, plan: basePlan, updatedAt: '2026-12-29T00:00:00Z' },
      pendingPlan: { action: 'update', plan: weakPlan, baseDigest: 'a'.repeat(64), basePlan },
    }),
  ])
  const inPlaceGate = evaluateStageReadiness({ workStore: inPlaceStore, references: [REF1.key], spaceId: 'sp-1', stage: 'review' })
  assert.equal(inPlaceGate.ready, false, '原地 deferred 的 pendingPlan 同 ID 降级为 supplementary/close/completed 不得放行 review')
  assert.equal(inPlaceGate.stages.review.ready, false)
  assert.equal(inPlaceGate.reworkCount, 0, '基线客观阻塞仍不计返工')
  assert.equal(inPlaceGate.supplementary.some(s => s.stepId === 'rev-gate'), false, 'rev-gate 不得被未核实改动降为 supplementary')
  assert.equal(inPlaceGate.supplementary.some(s => s.stepId === 'opt-note'), true)

  // 2) 多条记录：已核实基线在前，未核实记录同 ID 改为 supplementary 并推迟阶段、或挂子项掩盖叶子项
  const twoRecStore = memStore([
    mkPlan('plan:v1', 'verified', [
      { id: 'leaf-rev', title: '审查关键验证', status: 'pending', requirement: 'required', stage: 'review' },
    ]),
    mkPlan('plan:v2', 'unverified', [
      { id: 'leaf-rev', title: '审查关键验证', status: 'pending', requirement: 'supplementary', stage: 'close', children: [
        { id: 'child-late', title: '延期子项', status: 'pending', requirement: 'required', stage: 'close' },
      ] },
    ]),
  ])
  const twoRecGate = evaluateStageReadiness({ workStore: twoRecStore, references: [REF1.key], spaceId: 'sp-1', stage: 'review' })
  assert.equal(twoRecGate.ready, false, '未核实记录同 ID 改为 supplementary 或挂延迟子项不得掩盖基线 review 必要检查')
  assert.equal(twoRecGate.stages.review.ready, false)

  // 3) 未核实记录若把阶段收紧或上报产品失败，应保留更严格结论
  const tightenStore = memStore([
    mkPlan('plan:v1', 'verified', [
      { id: 'late-req', title: '核心检查', status: 'pending', requirement: 'required', stage: 'close' },
    ]),
    mkPlan('plan:v2', 'deferred', [
      { id: 'late-req', title: '核心检查', status: 'failed', requirement: 'required', stage: 'review', blockerKind: 'product', blocker: '新发现回归' },
    ]),
  ])
  const tightenGate = evaluateStageReadiness({ workStore: tightenStore, references: [REF1.key], spaceId: 'sp-1', stage: 'review' })
  assert.equal(tightenGate.ready, false)
  assert.equal(tightenGate.reworkCount, 1)

  // 4) 仅补充检查在 review 阶段失败/阻塞时，不阻塞 review 阶段
  const suppOnlyStore = memStore([
    mkPlan('plan:s1', 'verified', [
      { id: 'core-rev', title: '审查自检', status: 'completed', requirement: 'required', stage: 'review' },
      { id: 'opt-rev', title: '补充检查', status: 'failed', requirement: 'supplementary', stage: 'review', blockerKind: 'product', blocker: '补充检查失败' },
      { id: 'close-later', title: '关单真机验证', status: 'blocked', requirement: 'required', stage: 'close', blockerKind: 'objective', blocker: '真机离线' },
    ]),
  ])
  const suppGate = evaluateStageReadiness({ workStore: suppOnlyStore, references: [REF1.key], spaceId: 'sp-1', stage: 'review' })
  assert.equal(suppGate.ready, true, '补充检查与后续阶段客观阻塞均不阻塞 review')
  assert.equal(suppGate.stages.review.ready, true)
  assert.equal(suppGate.stages.close.ready, false)
})

function seedExecutionAndReview(fx, { status = 'fix-requested' } = {}) {
  const execStore = openExecutionStore(path.join(fx.stateDir, 'executions.json'))
  const at = '2026-12-29T00:00:00Z'
  const execution = {
    id: 'exec-1', spaceId: fx.space.id, repoKey: REF1.repoKey, number: 1, issueKey: REF1.key,
    dispatchId: 'disp-1', status: 'settled',
    originalSessionId: 'dev-1', sessionId: 'dev-1',
    worktreePath: path.join(fx.root, 'wt-1'), branch: 'issue/1', baseCommit: 'a'.repeat(40),
    sessions: [{ sessionId: 'dev-1', joinedAt: at, replaces: null, reason: 'initial' }],
    seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'released', sessionId: 'dev-1', acquiredAt: at, releasedAt: at, releaseReason: 'settled:completed', releaseCount: 1, deliveryId: 'del-1' }],
    deliveries: [{ id: 'del-1', sessionId: 'dev-1', status: 'observed', endKind: 'completed', at }],
    handovers: [], compaction: { count: 0 },
  }
  fs.writeFileSync(path.join(fx.stateDir, 'executions.json'), JSON.stringify({ version: 1, executions: [execution] }, null, 2))
  let review = null
  if (status) {
    const revStore = openReviewStore(path.join(fx.stateDir, 'reviews.json'))
    const created = revStore.start({
      space: fx.space,
      intake: { repoKey: REF1.repoKey, number: 1, spaceId: fx.space.id },
      executionId: execution.id,
      executorSessionId: 'dev-1',
      worktreePath: execution.worktreePath,
      branch: execution.branch,
      baseCommit: execution.baseCommit,
      requirements: { source: REF1.url, title: '阶段交付工单', body: '验收标准' },
      reviewer: { sessionId: 'rev-1', workspacePath: fx.wsDir },
      candidateCommit: fx.sha,
    })
    review = created
    if (status === 'fix-requested') {
      revStore.recordBriefing(review.id, { commit: fx.sha, round: 1, deliveryId: 'hive-review-' + review.id + '-1-' + fx.sha, sessionId: 'rev-1', outcome: 'accepted' })
      const axes = Object.fromEntries(['requirements', 'scope', 'acceptance-evidence', 'standards', 'duplicate-implementation', 'regression'].map(k => [k, { checked: true, evidence: 'checked' }]))
      revStore.submitRound(review.id, {
        reviewerSessionId: 'rev-1',
        axes,
        findings: [{ id: 'f1', category: 'requirement-omission', summary: '需要修复', evidence: '复现缺口', location: null }],
        tests: [{ command: 'node --test', exitCode: 1, summary: 'fail', native: { sessionId: 'dev-1', seq: 1, head: fx.sha, cwd: execution.worktreePath } }],
      })
      revStore.recordFixAttempt(review.id, { deliveryId: 'fix-1', sessionId: 'dev-1', outcome: 'accepted' })
      review = revStore.getById(review.id)
    }
  }
  return { execution, review, execStore }
}

test('公开审查入口与自动路径：review 阶段门禁拒绝未满足/pendingPlan 弱化，补充检查不阻塞', async () => {
  const fx = bootPlugin({ beforeApply: ctx => seedExecutionAndReview(ctx, { status: null }) })
  const saved = { PATH: process.env.PATH, HIVE_FAKE_GH_STATE: process.env.HIVE_FAKE_GH_STATE, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM }
  process.env.PATH = path.dirname(fx.ghStatePath) + path.sep + 'bin' + path.delimiter + saved.PATH
  process.env.HIVE_FAKE_GH_STATE = fx.ghStatePath
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  try {
    await resumeManagement(fx.tool('hive_lifecycle'), 'main-1', fx.wsDir)
    const managerExec = { agent: { id: 'main-1', session: { id: 'main-1', header: { cwd: fx.wsDir } } }, signal: new AbortController().signal }

    // 1) hive_start_issue_review 在 review 阶段必要验收客观阻塞时被拒绝
    const blockedSync = await fx.tool('hive_sync_issue_plan').execute({
      reference: 'acme/example#1',
      action: 'create',
      plan: {
        steps: [
          { id: 'rev-req', title: '审查前自检', status: 'blocked', requirement: 'required', stage: 'review', blockerKind: 'objective', blocker: '测试替身未就绪' },
        ],
      },
    }, managerExec)
    assert.equal(blockedSync.verified, true)

    await assert.rejects(
      () => fx.tool('hive_start_issue_review').execute({ reference: 'acme/example#1', reviewer: 'rev-1' }, managerExec),
      err => err.code === 'REQUIRED_ACCEPTANCE_PENDING' && err.stageReadiness?.stages?.review?.ready === false && err.stageReadiness?.reworkCount === 0,
    )

    // 2) 通过真实公开 hive_sync_issue_plan 离线产生 deferred pendingPlan，试图把同一 ID 降级为 supplementary/close/completed，hive_start_issue_review 仍必须拒绝
    const ghState = JSON.parse(fs.readFileSync(fx.ghStatePath, 'utf8'))
    ghState.offline = true
    fs.writeFileSync(fx.ghStatePath, JSON.stringify(ghState, null, 2))
    const deferredWeak = await fx.tool('hive_sync_issue_plan').execute({
      reference: 'acme/example#1',
      action: 'update',
      expectedCommentDigest: blockedSync.comment.digest,
      plan: {
        steps: [{ id: 'rev-req', title: '审查前自检', status: 'completed', requirement: 'supplementary', stage: 'close' }],
      },
    }, managerExec)
    assert.equal(deferredWeak.status, 'deferred')
    ghState.offline = false
    fs.writeFileSync(fx.ghStatePath, JSON.stringify(ghState, null, 2))

    await assert.rejects(
      () => fx.tool('hive_start_issue_review').execute({ reference: 'acme/example#1', reviewer: 'rev-1' }, managerExec),
      err => err.code === 'REQUIRED_ACCEPTANCE_PENDING' && err.stageReadiness?.stages?.review?.ready === false,
    )

    // 恢复已核实基线：review 阶段仅剩补充检查失败 -> 不阻塞公开审查入口（越过 REQUIRED_ACCEPTANCE_PENDING）
    const suppSync = await fx.tool('hive_sync_issue_plan').execute({
      reference: 'acme/example#1',
      action: 'update',
      expectedCommentDigest: blockedSync.comment.digest,
      plan: {
        steps: [
          { id: 'rev-req', title: '审查前自检', status: 'completed', requirement: 'required', stage: 'review' },
          { id: 'rev-opt', title: '补充静态检查', status: 'failed', requirement: 'supplementary', stage: 'review', blockerKind: 'product', blocker: '仅提示' },
          { id: 'close-obj', title: '真机验收', status: 'blocked', requirement: 'required', stage: 'close', blockerKind: 'objective', blocker: '真机离线' },
        ],
      },
    }, managerExec)
    assert.equal(suppSync.verified, true)
    assert.equal(suppSync.stageReadiness.stages.review.ready, true)
    await assert.rejects(
      () => fx.tool('hive_start_issue_review').execute({ reference: 'acme/example#1', reviewer: 'rev-1' }, managerExec),
      err => err.code !== 'REQUIRED_ACCEPTANCE_PENDING',
    )

    // 3) hive_resubmit_review 在 review 阶段产品失败时被拒绝，且保留 reworkCount=1
    const fx2 = bootPlugin({ beforeApply: ctx => seedExecutionAndReview(ctx, { status: 'fix-requested' }) })
    try {
      await resumeManagement(fx2.tool('hive_lifecycle'), 'main-1', fx2.wsDir)
      const { review } = fx2.seed
      const m2 = { agent: { id: 'main-1', session: { id: 'main-1', header: { cwd: fx2.wsDir } } }, signal: new AbortController().signal }
      const d2 = { agent: { id: 'dev-1', session: { id: 'dev-1', header: { cwd: path.join(fx2.root, 'wt-1') } } }, signal: new AbortController().signal }
      process.env.HIVE_FAKE_GH_STATE = fx2.ghStatePath
      const syncFail = await fx2.tool('hive_sync_issue_plan').execute({
        reference: 'acme/example#1',
        action: 'create',
        plan: {
          steps: [
            { id: 'rev-fail', title: '复审前回归', status: 'failed', requirement: 'required', stage: 'review', blockerKind: 'product', blocker: '断言未过' },
          ],
        },
      }, m2)
      assert.equal(syncFail.verified, true)
      await assert.rejects(
        () => fx2.tool('hive_resubmit_review').execute({ reviewId: review.id }, d2),
        err => err.code === 'REQUIRED_ACCEPTANCE_PENDING' && err.stageReadiness?.reworkCount === 1,
      )

      // 仅补充检查失败时，hive_resubmit_review 越过阶段门禁（不在 REQUIRED_ACCEPTANCE_PENDING 阻断）
      await fx2.tool('hive_sync_issue_plan').execute({
        reference: 'acme/example#1',
        action: 'update',
        expectedCommentDigest: syncFail.comment.digest,
        plan: {
          steps: [
            { id: 'rev-fail', title: '复审前回归', status: 'completed', requirement: 'required', stage: 'review' },
            { id: 'rev-supp', title: '补充检查', status: 'failed', requirement: 'supplementary', stage: 'review', blockerKind: 'product', blocker: '不阻塞' },
          ],
        },
      }, m2)
      await assert.rejects(
        () => fx2.tool('hive_resubmit_review').execute({ reviewId: review.id }, d2),
        err => err.code !== 'REQUIRED_ACCEPTANCE_PENDING',
      )
    } finally {
      fx2.dispose()
      fs.rmSync(fx2.root, { recursive: true, force: true })
    }

    // 4) 自动审查协调器与自动复审：遇到 review 阶段阻塞均延期，不创建会话/不推进轮次
    let createdReviewer = 0
    const fakeStore = { getSpace: () => fx.space, listSpaces: () => [fx.space] }
    const fakeIntakes = { getTakeover: () => ({ repoKey: REF1.repoKey, number: 1, spaceId: fx.space.id, startIntent: { requested: true } }), listTakeovers: () => [] }
    const fakeExecRecord = { id: 'exec-a', spaceId: fx.space.id, repoKey: REF1.repoKey, number: 1, issueKey: REF1.key, status: 'settled', sessionId: 'dev-1', originalSessionId: 'dev-1', worktreePath: path.join(fx.root, 'wt-1'), branch: 'issue/1', baseCommit: 'a'.repeat(40), sessions: [{ sessionId: 'dev-1' }], seats: [{ id: 's1', status: 'released', releaseReason: 'settled:completed', deliveryId: 'd1' }], deliveries: [{ id: 'd1', sessionId: 'dev-1', endKind: 'completed' }] }
    const fakeExecStore = { getById: () => fakeExecRecord, list: () => [fakeExecRecord] }
    const fakeRevStore = { getByExecution: () => undefined, getById: () => ({ id: 'rev-a', spaceId: fx.space.id, repoKey: REF1.repoKey, number: 1, issueKey: REF1.key, executionId: 'exec-a', status: 'fix-requested', reviewer: { sessionId: 'rev-1' }, currentCandidate: { round: 1, commit: fx.sha }, rounds: [{ round: 1, verdict: 'fail', candidateCommit: fx.sha, fixRequest: { deliveryId: 'fix-1' } }] }), list: () => [] }
    const blockedStageCheck = () => ({ ready: false, status: 'pending', stage: 'review', pending: [{ kind: 'required-acceptance', stepId: 'rev-req', gap: '阻塞' }] })
    const autoCoord = createAutoReviewCoordinator({
      store: fakeStore, intakeStore: fakeIntakes, executionStore: fakeExecStore, reviewStore: fakeRevStore,
      reviewPool: { submit: async () => { throw new Error('should not submit') }, snapshot: () => ({ entries: [] }) },
      sessionController: { list: async () => ({ items: [] }), create: async () => { createdReviewer += 1; return { sessionId: 'new-rev' } } },
      liveSessions: { get: () => null }, workspaceRegistry: { list: () => [] }, setPermission: async () => {},
      checkStageReady: blockedStageCheck,
    })
    const autoStart = await autoCoord.startEntry({ workKey: 'review:' + REF1.key, executionId: 'exec-a', spaceId: fx.space.id, auto: true })
    assert.equal(autoStart.accepted, false)
    assert.equal(autoStart.deferred, true)
    assert.equal(autoStart.reasonCode, 'REQUIRED_ACCEPTANCE_PENDING')
    assert.equal(createdReviewer, 0)

    const autoRereview = createReviewAutoRereview({
      reviewStore: fakeRevStore, executionStore: fakeExecStore, intakeStore: fakeIntakes,
      checkStageReady: blockedStageCheck,
    })
    const rrRes = await autoRereview.attempt('rev-a')
    assert.equal(rrRes.outcome, 'deferred')
    assert.equal(rrRes.reason, 'REQUIRED_ACCEPTANCE_PENDING')
  } finally {
    fx.dispose()
    Object.entries(saved).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v })
    fs.rmSync(fx.root, { recursive: true, force: true })
  }
})
