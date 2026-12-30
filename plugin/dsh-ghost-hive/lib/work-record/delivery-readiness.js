/**
 * #216 delivery archive readiness. Pure read-only projections over the local
 * work-record ledger. Nothing here writes GitHub, merges, closes, releases or
 * authorizes an action; callers use the result as a gate or a supervisor view.
 */
import { parseWorkReference } from '../github-issue.js'
import { extractAcceptanceChecklist } from '../acceptance-list.js'
import { parseIssuePlan } from './plan.js'

export const REQUIRED_PRE_MERGE_NODES = ['execution', 'review']
const NODE_LABELS = { execution: '执行', review: '审查', delivery: '交付', plan: '计划' }
const ROLE_NODES = { execution: ['execution'], executor: ['execution'], reviewer: ['review'], review: ['review'], manager: [], owner: [], arbiter: [] }
const STATUS_LABELS = { missing: '缺失', deferred: '已暂存待写', unverified: '回执未核实（不重复写入）', writing: '写入中待核实', 'needs-decision': '未写入，需人工处理', prohibited: '明确禁止，未写入' }
const STAGE_ORDER = Object.freeze({ commit: 1, review: 2, pr: 3, merge: 4, close: 5, acceptance: 5 })
const CANCELLED_CLOSE_REASONS = new Set(['NOT_PLANNED', 'DUPLICATE'])
const CANONICAL_STAGES = Object.freeze(['commit', 'review', 'pr', 'merge', 'close'])
const STAGE_LABELS = Object.freeze({ commit: '提交', review: '审查', pr: 'PR', merge: '合入', close: '关单', acceptance: '验收' })

function normalizeRefKey(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try { return parseWorkReference(raw.trim()).key } catch { return null }
}

function flattenSteps(steps, out = []) {
  for (const step of Array.isArray(steps) ? steps : []) {
    if (!step || typeof step !== 'object') continue
    out.push(step)
    if (Array.isArray(step.children) && step.children.length) flattenSteps(step.children, out)
  }
  return out
}

function stepsFromPlanRecord(record, refKey) {
  if (!record) return []
  if (typeof record.markdown === 'string' && record.markdown.trim()) {
    const parsed = parseIssuePlan(record.markdown, refKey)
    if (Array.isArray(parsed?.steps) && parsed.steps.length) return parsed.steps
  }
  return Array.isArray(record.baseline?.plan?.steps) ? record.baseline.plan.steps : []
}

function isProductFailureStep(step) {
  return step?.status === 'failed' || (step?.status === 'blocked' && step?.blockerKind === 'product')
}

function hasRequiredChild(step) {
  return Array.isArray(step?.children) && flattenSteps(step.children).some(c => c.requirement === 'required')
}

function effectiveMinStage(step) {
  const fallback = isProductFailureStep(step) ? 'merge' : 'acceptance'
  const key = step?.stage ?? fallback
  return STAGE_ORDER[key] ?? STAGE_ORDER.acceptance
}

function earlierStage(baseStep, candStep) {
  return effectiveMinStage(candStep) < effectiveMinStage(baseStep) ? candStep.stage : baseStep.stage
}

function baselineStepsOfRecord(record, refKey) {
  if (!record) return []
  if (Array.isArray(record.baseline?.plan?.steps) && record.baseline.plan.steps.length) return record.baseline.plan.steps
  if (record.status === 'verified') return stepsFromPlanRecord(record, refKey)
  if (Array.isArray(record.pendingPlan?.basePlan?.steps) && record.pendingPlan.basePlan.steps.length) return record.pendingPlan.basePlan.steps
  return []
}

function candidateStepsOfRecord(record, refKey) {
  if (!record) return []
  if (Array.isArray(record.pendingPlan?.plan?.steps) && record.pendingPlan.plan.steps.length) return record.pendingPlan.plan.steps
  return stepsFromPlanRecord(record, refKey)
}

function loadPlanStepsForIssue(workStore, reference, spaceId) {
  const refKey = normalizeRefKey(reference) ?? reference
  const planRecords = recordsOf(workStore, refKey, spaceId).filter(r => r?.kind === 'plan' || r?.node === 'plan')
  if (planRecords.length === 0) return { hasPlan: false, refKey, latestVerified: null, steps: [], flat: [] }
  const latestAny = planRecords.at(-1)
  const latestVerified = [...planRecords].reverse().find(r => r?.status === 'verified') ?? null
  const unverified = latestAny.status !== 'verified' || latestAny.pendingWrite === true
    || Boolean(latestAny.pendingPlan?.plan) || (latestAny.pendingParticipantReports?.length ?? 0) > 0
  const candidateSteps = candidateStepsOfRecord(latestAny, refKey)
  const candidateFlat = flattenSteps(candidateSteps)
  if (!unverified) return { hasPlan: true, refKey, latestVerified, steps: candidateSteps, flat: candidateFlat }

  // Unsynced local edits (including in-place deferred/writing/unverified/conflict
  // records with pendingPlan) must not drop, downgrade to supplementary, push to a
  // later stage, suppress via a new child, or clear a verified required baseline step.
  const ownBaseline = baselineStepsOfRecord(latestAny, refKey)
  const baselineSteps = ownBaseline.length ? ownBaseline : baselineStepsOfRecord(latestVerified, refKey)
  if (baselineSteps.length === 0) return { hasPlan: true, refKey, latestVerified, unverified, steps: candidateSteps, flat: candidateFlat }

  const candById = new Map(candidateFlat.map(step => [step.id, step]))
  const baseRequiredIds = new Set()
  const flat = []
  for (const step of flattenSteps(baselineSteps)) {
    if (step.requirement !== 'required') continue
    baseRequiredIds.add(step.id)
    const keepChildren = hasRequiredChild(step) ? step.children : []
    const cand = candById.get(step.id)
    if (!cand || cand.requirement !== 'required') {
      flat.push({ ...step, children: keepChildren })
    } else if (isProductFailureStep(cand) && !isProductFailureStep(step)) {
      flat.push({ ...cand, requirement: 'required', children: keepChildren, stage: earlierStage(step, cand) })
    } else if (step.status === 'completed' && cand.status !== 'completed') {
      flat.push({ ...cand, requirement: 'required', children: keepChildren, stage: earlierStage(step, cand) })
    } else {
      flat.push({ ...step, children: keepChildren, stage: earlierStage(step, cand) })
    }
  }
  for (const cand of candidateFlat) {
    if (!baseRequiredIds.has(cand.id)) flat.push(cand)
  }
  return { hasPlan: true, refKey, latestVerified, unverified, steps: candidateSteps, flat }
}

function minStageForStep(step, defaultStage = 'acceptance') {
  const key = step?.stage ?? defaultStage
  return STAGE_ORDER[key] ?? STAGE_ORDER.acceptance
}

function makeAcceptanceEntry(refKey, step, extra = {}) {
  const stageKey = step.stage ?? (extra.isProductFailure ? 'merge' : 'acceptance')
  return {
    kind: 'required-acceptance',
    reference: refKey,
    stepId: step.id,
    title: step.title,
    status: step.status,
    blockerKind: step.blockerKind ?? null,
    stage: stageKey,
    minStage: STAGE_ORDER[stageKey] ?? STAGE_ORDER.acceptance,
    responsibility: step.responsibility ?? 'self',
    link: step.link ?? null,
    verdict: extra.verdict ?? 'pending',
    isPass: false,
    isProductFailure: extra.isProductFailure === true,
    countsAsRework: extra.countsAsRework === true,
    code: extra.code ?? 'REQUIRED_ACCEPTANCE_PENDING',
    gap: extra.gap ?? ('必要验收「' + step.title + '」尚未完成。'),
  }
}

function normalizeTitle(value) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
}

function isSameStepIdentity(sourceStep, targetStep) {
  return Boolean(
    sourceStep?.id
    && targetStep?.id
    && sourceStep.id === targetStep.id
    && normalizeTitle(sourceStep.title) === normalizeTitle(targetStep.title),
  )
}

function intakeInSpace(intake, spaceId) {
  if (!intake || typeof intake !== 'object') return false
  if (spaceId && intake.spaceId && intake.spaceId !== spaceId) return false
  return true
}

function parentPlanSources(parentRefKey, { spaceId, intakeLookup }) {
  if (typeof intakeLookup !== 'function') return []
  const parent = intakeLookup(parentRefKey)
  if (!intakeInSpace(parent, spaceId)) return []
  const rootKey = normalizeRefKey(parent.parentKey)
  const root = rootKey && rootKey !== parentRefKey ? intakeLookup(rootKey) : null
  return intakeInSpace(root, spaceId ?? parent.spaceId) ? [parent, root] : [parent]
}

function isCancelledCloseReason(reason) {
  return typeof reason === 'string' && CANCELLED_CLOSE_REASONS.has(reason.trim().toUpperCase())
}

function isCancelledPlanItem(item) {
  return Boolean(item && (
    item.cancelled === true
    || item.included === false
    || item.role === 'root'
    || isCancelledCloseReason(item.closeReason)
  ))
}

function isCancelledIntake(intake) {
  return Boolean(intake && (
    intake.cancelled === true
    || intake.scope?.state === 'cancelled'
    || isCancelledCloseReason(intake.scope?.closeReason)
  ))
}

function executorSplitEntries(parentRefKey, context) {
  return parentPlanSources(parentRefKey, context).flatMap(intake =>
    (intake.plan?.ownerSplits ?? []).filter(entry => entry?.splitMeta?.originPlanStepId
      && normalizeRefKey(entry.directParentKey ?? entry.parentKey) === parentRefKey))
}

function pendingSplitReplaceFor(parentRefKey, oldKey, context) {
  const latest = new Map()
  for (const intake of parentPlanSources(parentRefKey, context)) {
    for (const entry of Array.isArray(intake?.activity) ? intake.activity : []) {
      if (entry?.type !== 'split-replace-pending') continue
      const d = entry.detail
      if (!d || normalizeRefKey(d.parentKey) !== parentRefKey || !d.oldKey || !d.stepId || !d.dedupeKey) continue
      if (normalizeRefKey(d.oldKey) !== oldKey) continue
      latest.set(`${d.parentKey}\0${d.oldKey}\0${d.stepId}\0${d.dedupeKey}`, d)
    }
  }
  for (const detail of latest.values()) {
    if (detail.stage !== 'create-not-sent' && detail.stage !== 'completed') return detail
  }
  return null
}

function collectSplitLedgerForChild(parentRefKey, childKey, context) {
  const sources = parentPlanSources(parentRefKey, context)
  const splits = []
  const items = []
  for (const intake of sources) {
    for (const entry of Array.isArray(intake.plan?.ownerSplits) ? intake.plan.ownerSplits : []) {
      if (normalizeRefKey(entry?.key) !== childKey) continue
      if (entry.parentKey && normalizeRefKey(entry.directParentKey ?? entry.parentKey) !== parentRefKey) continue
      splits.push(entry)
    }
    for (const item of Array.isArray(intake.plan?.items) ? intake.plan.items : []) {
      if (normalizeRefKey(item?.key) !== childKey) continue
      items.push(item)
    }
  }
  const intake = typeof context.intakeLookup === 'function' ? context.intakeLookup(childKey) : null
  const inSpaceIntake = intakeInSpace(intake, context.spaceId) ? intake : null
  return { splits, items, intake: inSpaceIntake, rawIntake: intake }
}

function resolveSplitRecipientChain(ownerRefKey, ownerStep, parentRefKey, startKey, sourceStep, context) {
  if (!startKey) {
    return {
      ok: false,
      error: makeAcceptanceEntry(ownerRefKey, ownerStep, {
        code: 'REQUIRED_ACCEPTANCE_SPLIT_INVALID',
        verdict: 'unverified',
        gap: '必要验收「' + sourceStep.title + '」的拆分目标无效。',
      }),
    }
  }
  const makeErr = (code, targetKey, gap) => {
    const entry = makeAcceptanceEntry(ownerRefKey, ownerStep, { code, verdict: 'unverified', gap })
    if (targetKey) entry.link = targetKey
    return { ok: false, error: entry }
  }
  const seen = new Set()
  let current = startKey
  while (current) {
    const pending = pendingSplitReplaceFor(parentRefKey, current, context)
    if (pending) {
      return makeErr(
        'REQUIRED_ACCEPTANCE_SPLIT_PENDING',
        current,
        '必要验收承接子单 ' + current + ' 存在尚未核实结果的替换请求（' + (pending.stage ?? 'unknown') + '），请先对账后再验收；原单保持开放。',
      )
    }
    const ledger = collectSplitLedgerForChild(parentRefKey, current, context)
    const rawTargets = [
      ...ledger.splits.map(s => s?.replacementKey),
      ...ledger.items.map(i => i?.replacementKey),
      ledger.intake?.scope?.replacementKey,
    ].filter(v => v !== undefined && v !== null && String(v).trim() !== '')
    if (rawTargets.length === 0) return { ok: true, targetKey: current }

    const normalizedTargets = new Set()
    for (const raw of rawTargets) {
      const norm = normalizeRefKey(String(raw))
      if (!norm) {
        return makeErr(
          'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
          current,
          '必要验收承接子单 ' + current + ' 的 replacementKey 无效，禁止跳过旧项或按完成计算。',
        )
      }
      normalizedTargets.add(norm)
    }
    if (normalizedTargets.size !== 1) {
      return makeErr(
        'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
        current,
        '必要验收承接子单 ' + current + ' 在台账中的 replacementKey 不一致，禁止跳过旧项。',
      )
    }
    const nextKey = [...normalizedTargets][0]
    if (current === parentRefKey || nextKey === parentRefKey || nextKey === current || seen.has(nextKey) || context.visited?.has(nextKey)) {
      return makeErr(
        'REQUIRED_ACCEPTANCE_SPLIT_CYCLE',
        nextKey,
        '必要验收替换链路存在循环或指向父单自身（' + current + ' -> ' + nextKey + '），禁止绕过。',
      )
    }
    if (ledger.splits.some(s => s?.splitMeta && (
      s.splitMeta.originPlanStepId !== sourceStep.id
      || (s.splitMeta.originTicketKey && normalizeRefKey(s.splitMeta.originTicketKey) !== parentRefKey)
    ))) {
      return makeErr(
        'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
        current,
        '被替换子单 ' + current + ' 的拆单登记与步骤 ' + sourceStep.id + ' 或直接父单 ' + parentRefKey + ' 不一致。',
      )
    }
    const falselyCompleted = ledger.splits.some(s => s?.countedAsCompleted === true || (s?.closeReason && !isCancelledCloseReason(s.closeReason)))
      || ledger.items.some(i => i?.countedAsCompleted === true || (i?.closeReason && !isCancelledCloseReason(i.closeReason)))
      || ledger.intake?.scope?.countedAsCompleted === true
      || Boolean(ledger.intake?.scope?.closeReason && !isCancelledCloseReason(ledger.intake.scope.closeReason))
    const oldMarkedCancelled = ledger.splits.some(s => isCancelledCloseReason(s?.closeReason))
      || ledger.items.some(i => i?.cancelled === true || i?.included === false || isCancelledCloseReason(i?.closeReason))
      || isCancelledIntake(ledger.intake)
    const oldStillActive = ledger.items.some(i => i?.included === true && i?.cancelled !== true)
      || ledger.intake?.scope?.state === 'active'
    if (falselyCompleted || !oldMarkedCancelled || oldStillActive) {
      return makeErr(
        'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
        current,
        '被替换子单 ' + current + ' 缺少有效取消证据（NOT_PLANNED / DUPLICATE / cancelled:true / included:false / scope.state:cancelled）或仍处于活跃/计完成状态，仅 countedAsCompleted:false 不得视作已取消，禁止绕过。',
      )
    }
    if (ledger.intake && normalizeRefKey(ledger.intake.directParentKey ?? ledger.intake.parentKey) !== parentRefKey) {
      return makeErr(
        'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
        current,
        '被替换子单 ' + current + ' 的直接父单与 ' + parentRefKey + ' 不一致。',
      )
    }

    const nextLedger = collectSplitLedgerForChild(parentRefKey, nextKey, context)
    if (!nextLedger.intake) {
      return makeErr(
        'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
        nextKey,
        '替换链目标子单 ' + nextKey + '（替代 ' + current + '）缺失或不在当前空间，禁止跳过旧项。',
      )
    }
    if (normalizeRefKey(nextLedger.intake.directParentKey ?? nextLedger.intake.parentKey) !== parentRefKey) {
      return makeErr(
        'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
        nextKey,
        '替换链目标子单 ' + nextKey + ' 的直接父单与 ' + parentRefKey + ' 不一致。',
      )
    }
    const backLinks = [
      ...nextLedger.splits.map(s => s?.replacesKey ?? s?.splitMeta?.replacesKey),
      ...nextLedger.items.map(i => i?.replacesKey),
    ].filter(v => v !== undefined && v !== null && String(v).trim() !== '')
    const normalizedBackLinks = new Set(backLinks.map(v => normalizeRefKey(String(v))).filter(Boolean))
    if (backLinks.length === 0 || !normalizedBackLinks.has(current) || normalizedBackLinks.size > 1) {
      return makeErr(
        'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
        nextKey,
        '替换链目标子单 ' + nextKey + ' 缺少与 ' + current + ' 一致的 replacesKey 核实记录，禁止跳过旧项。',
      )
    }
    if (nextLedger.splits.some(s => s?.splitMeta && (
      s.splitMeta.originPlanStepId !== sourceStep.id
      || (s.splitMeta.originTicketKey && normalizeRefKey(s.splitMeta.originTicketKey) !== parentRefKey)
    ))) {
      return makeErr(
        'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
        nextKey,
        '替换链目标子单 ' + nextKey + ' 的拆单来源与步骤 ' + sourceStep.id + ' 或直接父单 ' + parentRefKey + ' 不一致。',
      )
    }
    seen.add(current)
    current = nextKey
  }
  return { ok: true, targetKey: current }
}

function resolveDelegatedTargets(ownerRefKey, ownerStep, parentRefKey, step, context) {
  const rawLinks = new Set([normalizeRefKey(step.link)])
  // Executor splits place extra recipient links in direct navigation children.
  // The acceptance requirement and origin step ID remain on the source step.
  for (const child of step.children ?? []) {
    if (child.status === 'split' && child.requirement == null) rawLinks.add(normalizeRefKey(child.link))
  }
  for (const entry of executorSplitEntries(parentRefKey, context)) {
    if (entry.splitMeta.originPlanStepId === step.id) rawLinks.add(normalizeRefKey(entry.key))
  }
  const targets = []
  const targetSeen = new Set()
  const errors = []
  const errorSeen = new Set()
  for (const rawKey of rawLinks) {
    const resolved = resolveSplitRecipientChain(ownerRefKey, ownerStep, parentRefKey, rawKey, step, context)
    if (!resolved.ok) {
      const errKey = `${resolved.error.code}\0${resolved.error.link ?? ''}\0${resolved.error.gap}`
      if (!errorSeen.has(errKey)) { errorSeen.add(errKey); errors.push(resolved.error) }
      continue
    }
    if (!targetSeen.has(resolved.targetKey)) {
      targetSeen.add(resolved.targetKey)
      targets.push(resolved.targetKey)
    }
  }
  return { targets, errors }
}

function delegatedTargets(parentRefKey, step, context) {
  return resolveDelegatedTargets(parentRefKey, step, parentRefKey, step, context).targets
}

function parentPlanTracksChild(intake, parentRefKey, childRefKey) {
  if (!intake || typeof intake !== 'object') return { ok: false, blocked: false }
  const items = Array.isArray(intake.plan?.items) ? intake.plan.items : []
  const excluded = items.some(item => (
    item
    && normalizeRefKey(item.key) === childRefKey
    && isCancelledPlanItem(item)
  ))
  if (excluded) return { ok: false, blocked: true }
  const inItems = items.some(item => (
    item
    && !isCancelledPlanItem(item)
    && normalizeRefKey(item.key) === childRefKey
    && (!(item.directParentKey ?? item.parentKey) || normalizeRefKey(item.directParentKey ?? item.parentKey) === parentRefKey)
  ))
  const ownerSplits = Array.isArray(intake.plan?.ownerSplits) ? intake.plan.ownerSplits : []
  const inOwnerSplits = ownerSplits.some(entry => (
    entry
    && normalizeRefKey(entry.key) === childRefKey
    && (!entry.parentKey || normalizeRefKey(entry.directParentKey ?? entry.parentKey) === parentRefKey)
    && !entry.replacementKey
    && entry.countedAsCompleted !== false
    && !isCancelledCloseReason(entry.closeReason)
  ))
  const subIssues = Array.isArray(intake.baseline?.subIssues) ? intake.baseline.subIssues : []
  const intakeKey = `${intake.repoKey}#${intake.number}`
  const inSubIssues = intakeKey === parentRefKey && subIssues.some(item => item && normalizeRefKey(item.key) === childRefKey)
  return { ok: inItems || inOwnerSplits || inSubIssues, blocked: false }
}

function hasVerifiedParentChild(parentRefKey, childRefKey, { spaceId, intakeLookup }) {
  if (typeof intakeLookup !== 'function') return false
  const sources = parentPlanSources(parentRefKey, { spaceId, intakeLookup })
  const parentIntake = sources[0]
  const childIntake = intakeLookup(childRefKey)
  if (!intakeInSpace(parentIntake, spaceId) || !intakeInSpace(childIntake, spaceId)) return false
  if (parentIntake.spaceId && childIntake.spaceId && parentIntake.spaceId !== childIntake.spaceId) return false
  if (isCancelledIntake(childIntake)) return false
  if (normalizeRefKey(childIntake.directParentKey ?? childIntake.parentKey) !== parentRefKey) return false
  // An intermediate parent shares the root plan and split ledger.
  const checks = sources.map(intake => parentPlanTracksChild(intake, parentRefKey, childRefKey))
  return !checks.some(check => check.blocked) && checks.some(check => check.ok)
}

function hasParentLayeredOwnership(parentRefKey, childRefKey, step, { workStore, spaceId, intakeLookup }) {
  if (!hasVerifiedParentChild(parentRefKey, childRefKey, { spaceId, intakeLookup })) return false
  const parentPlan = loadPlanStepsForIssue(workStore, parentRefKey, spaceId)
  if (!parentPlan.latestVerified || parentPlan.unverified) return false
  const delegatesToChild = item => {
    if (item.status !== 'split') return false
    const resolved = resolveDelegatedTargets(parentRefKey, item, parentRefKey, item, { spaceId, intakeLookup })
    return resolved.errors.length > 0 || resolved.targets.includes(childRefKey)
  }
  const verifiedSteps = flattenSteps(stepsFromPlanRecord(parentPlan.latestVerified, parentRefKey))
  const parentOwns = verifiedSteps.some(item => (
    isSameStepIdentity(step, item)
    && item.requirement === 'required'
    && item.status !== 'cancelled'
    && !delegatesToChild(item)
  ))
  if (!parentOwns) return false
  const candidateBounce = parentPlan.flat.some(item => (
    isSameStepIdentity(step, item)
    && delegatesToChild(item)
  ))
  return !candidateBounce
}

function evaluateDelegatedStep(ownerRefKey, ownerStep, fromRefKey, targetRefKey, sourceStep, { workStore, spaceId, intakeLookup, visited }) {
  if (!targetRefKey || targetRefKey === fromRefKey) {
    return makeAcceptanceEntry(ownerRefKey, ownerStep, {
      code: 'REQUIRED_ACCEPTANCE_SPLIT_INVALID',
      verdict: 'unverified',
      gap: '必要验收「' + sourceStep.title + '」的拆分目标无效或指向自身。',
    })
  }
  if (visited.has(targetRefKey)) {
    return makeAcceptanceEntry(ownerRefKey, ownerStep, {
      code: 'REQUIRED_ACCEPTANCE_SPLIT_CYCLE',
      verdict: 'unverified',
      gap: '必要验收承接链路存在循环拆单（' + targetRefKey + '），禁止绕过。',
    })
  }
  if (!hasVerifiedParentChild(fromRefKey, targetRefKey, { spaceId, intakeLookup })) {
    return makeAcceptanceEntry(ownerRefKey, ownerStep, {
      code: 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
      verdict: 'unverified',
      gap: '必要验收「' + ownerStep.title + '」拆分给 ' + targetRefKey + ' 缺少可核实的父子/承接登记证据，禁止仅凭计划链接或同名项绕过；原单保持开放。',
    })
  }
  const registrations = executorSplitEntries(fromRefKey, { spaceId, intakeLookup })
    .filter(entry => normalizeRefKey(entry.key) === targetRefKey)
  if (registrations.some(({ splitMeta }) => splitMeta.originPlanStepId !== sourceStep.id
    || (splitMeta.originTicketKey && normalizeRefKey(splitMeta.originTicketKey) !== fromRefKey))) {
    return makeAcceptanceEntry(ownerRefKey, ownerStep, {
      code: 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
      verdict: 'unverified',
      gap: '承接工单 ' + targetRefKey + ' 的拆单登记与步骤 ' + sourceStep.id + ' 不一致。',
    })
  }
  const targetPlan = loadPlanStepsForIssue(workStore, targetRefKey, spaceId)
  if (!targetPlan.latestVerified) {
    return makeAcceptanceEntry(ownerRefKey, ownerStep, {
      code: 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
      verdict: 'unverified',
      gap: '必要验收「' + ownerStep.title + '」已拆给 ' + targetRefKey + '，但承接工单尚无已核实计划与验收结果；原单保持开放。',
    })
  }
  const targetSync = evaluatePlanSyncReadiness({ workStore, references: [targetRefKey], spaceId })
  if (!targetSync.ready || targetPlan.unverified) {
    return makeAcceptanceEntry(ownerRefKey, ownerStep, {
      code: 'REQUIRED_ACCEPTANCE_SPLIT_PENDING',
      verdict: 'unverified',
      gap: '必要验收承接工单 ' + targetRefKey + ' 的执行计划尚未同步核实；原单保持开放。',
    })
  }
  const requiredTitles = new Set(registrations.flatMap(({ splitMeta }) => {
    const text = splitMeta.acceptance
    if (!normalizeTitle(text)) return []
    const checklist = extractAcceptanceChecklist('## 验收标准\n' + text)
    return checklist.length ? checklist.map(item => normalizeTitle(item.text)) : [normalizeTitle(text)]
  }))
  const matchedRequired = targetPlan.flat.filter(item => item.requirement === 'required'
    && (requiredTitles.size ? requiredTitles.has(normalizeTitle(item.title)) : isSameStepIdentity(sourceStep, item)))
  const matchedTitles = new Set(matchedRequired.map(item => normalizeTitle(item.title)))
  if (matchedRequired.length === 0 || [...requiredTitles].some(title => !matchedTitles.has(title))) {
    return makeAcceptanceEntry(ownerRefKey, ownerStep, {
      code: 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
      verdict: 'unverified',
      gap: '承接工单 ' + targetRefKey + ' 的已核实计划缺少与「' + sourceStep.title + '」(' + sourceStep.id + ') 对应的必要验收项（补充项或无关已完成项不能替代）；原单保持开放。',
    })
  }
  const nextVisited = new Set(visited)
  nextVisited.add(targetRefKey)
  const leaves = []
  for (const matched of matchedRequired) {
    if (hasRequiredChild(matched) && matched.status !== 'cancelled' && !isProductFailureStep(matched)) {
      if (matched.status === 'split') leaves.push(matched)
      for (const child of flattenSteps(matched.children)) {
        if (child.requirement === 'required' && (child.status === 'split' || !hasRequiredChild(child))) leaves.push(child)
      }
    } else {
      leaves.push(matched)
    }
  }
  let firstGap = null
  for (const leaf of leaves) {
    if (leaf.status === 'completed') continue
    let gap = null
    if (leaf.status === 'cancelled') {
      gap = makeAcceptanceEntry(ownerRefKey, ownerStep, {
        code: 'REQUIRED_ACCEPTANCE_SPLIT_PENDING',
        verdict: 'cancelled',
        gap: '必要验收承接工单 ' + targetRefKey + ' 已取消对应项「' + leaf.title + '」；原单保持开放。',
      })
    } else if (leaf.status === 'split') {
      const nextLink = normalizeRefKey(leaf.link)
      if (!nextLink || nextLink === targetRefKey) {
        gap = makeAcceptanceEntry(ownerRefKey, ownerStep, {
          code: 'REQUIRED_ACCEPTANCE_SPLIT_INVALID',
          verdict: 'unverified',
          gap: '承接工单 ' + targetRefKey + ' 中「' + leaf.title + '」的拆分目标无效或指向自身，禁止绕过。',
        })
      } else if (nextVisited.has(nextLink)) {
        gap = makeAcceptanceEntry(ownerRefKey, ownerStep, {
          code: 'REQUIRED_ACCEPTANCE_SPLIT_CYCLE',
          verdict: 'unverified',
          gap: '必要验收承接链路存在循环拆单（' + nextLink + '），禁止绕过。',
        })
      } else if (leaf.responsibility === 'parent') {
        if (!hasParentLayeredOwnership(nextLink, targetRefKey, leaf, { workStore, spaceId, intakeLookup })) {
          gap = makeAcceptanceEntry(ownerRefKey, ownerStep, {
            code: 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
            verdict: 'unverified',
            gap: '承接工单 ' + targetRefKey + ' 的分层交付「' + leaf.title + '」缺少可核实的上级归属或必要验收承接（' + nextLink + '）。',
          })
        }
      } else {
        const context = { workStore, spaceId, intakeLookup, visited: nextVisited }
        const resolved = resolveDelegatedTargets(ownerRefKey, ownerStep, targetRefKey, leaf, context)
        const downstream = [
          ...resolved.errors,
          ...resolved.targets.map(key => evaluateDelegatedStep(ownerRefKey, ownerStep, targetRefKey, key, leaf, context)),
        ]
        gap = downstream.find(entry => entry?.isProductFailure) ?? downstream.find(Boolean)
      }
    } else if (isProductFailureStep(leaf)) {
      gap = makeAcceptanceEntry(ownerRefKey, ownerStep, {
        code: 'REQUIRED_ACCEPTANCE_SPLIT_PENDING',
        verdict: 'failed',
        isProductFailure: true,
        countsAsRework: true,
        gap: '必要验收承接工单 ' + targetRefKey + ' 的对应项「' + leaf.title + '」产品失败' + (leaf.blocker ? '：' + leaf.blocker : '。'),
      })
    } else {
      gap = makeAcceptanceEntry(ownerRefKey, ownerStep, {
        code: 'REQUIRED_ACCEPTANCE_SPLIT_PENDING',
        verdict: 'untested',
        isProductFailure: false,
        countsAsRework: false,
        gap: '必要验收承接工单 ' + targetRefKey + ' 的对应项「' + leaf.title + '」尚未完成（未测不算通过或产品失败，不计返工）；原单保持开放。',
      })
    }
    if (!gap) continue
    if (gap.isProductFailure) return gap
    if (!firstGap) firstGap = gap
  }
  return firstGap
}

function evaluateIssueStage(refKey, { workStore, spaceId, intakeLookup, visited }) {
  const info = loadPlanStepsForIssue(workStore, refKey, spaceId)
  const result = {
    reference: refKey,
    hasPlan: info.hasPlan,
    gaps: [],
    untested: [],
    productFailures: [],
    layered: [],
    supplementary: [],
  }
  if (!info.hasPlan) return result

  for (const step of info.flat) {
    if (step.requirement === 'supplementary') {
      result.supplementary.push({
        reference: refKey,
        stepId: step.id,
        title: step.title,
        status: step.status,
        blocker: step.blocker ?? null,
      })
      continue
    }
    if (step.requirement !== 'required') continue
    if (hasRequiredChild(step) && step.status !== 'split') continue
    if (step.status === 'completed') continue

    if (step.status === 'cancelled') {
      result.gaps.push(makeAcceptanceEntry(refKey, step, {
        code: 'REQUIRED_ACCEPTANCE_CANCELLED',
        verdict: 'cancelled',
        gap: '必要验收「' + step.title + '」被取消；未经需求变更确认不能视为已满足。',
      }))
      continue
    }

    if (step.status === 'split') {
      if (info.unverified) {
        result.gaps.push(makeAcceptanceEntry(refKey, step, {
          code: 'REQUIRED_ACCEPTANCE_SPLIT_PENDING',
          verdict: 'unverified',
          gap: '原单拆分计划尚未同步核实，保留必要验收「' + step.title + '」的责任。',
        }))
        continue
      }
      const linkKey = normalizeRefKey(step.link)
      if (!linkKey || linkKey === refKey) {
        result.gaps.push(makeAcceptanceEntry(refKey, step, {
          code: 'REQUIRED_ACCEPTANCE_SPLIT_INVALID',
          verdict: 'unverified',
          gap: '必要验收「' + step.title + '」的拆分目标无效或指向自身，禁止绕过。',
        }))
        continue
      }
      if (step.responsibility === 'parent') {
        if (hasParentLayeredOwnership(linkKey, refKey, step, { workStore, spaceId, intakeLookup })) {
          result.layered.push({ reference: refKey, stepId: step.id, title: step.title, ownerRef: linkKey, responsibility: 'parent' })
        } else {
          result.gaps.push(makeAcceptanceEntry(refKey, step, {
            code: 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED',
            verdict: 'unverified',
            gap: '分层交付「' + step.title + '」缺少可核实的上级归属或必要验收承接（' + linkKey + '），禁止通过拆单绕过。',
          }))
        }
        continue
      }
      const context = { workStore, spaceId, intakeLookup, visited }
      const resolved = resolveDelegatedTargets(refKey, step, refKey, step, context)
      for (const err of resolved.errors) {
        result.gaps.push(err)
        if (err.isProductFailure) result.productFailures.push(err)
        else if (err.verdict === 'untested') result.untested.push(err)
      }
      for (const targetRefKey of resolved.targets) {
        const splitGap = evaluateDelegatedStep(refKey, step, refKey, targetRefKey, step, context)
        if (!splitGap) continue
        if (targetRefKey) splitGap.link = targetRefKey
        result.gaps.push(splitGap)
        if (splitGap.isProductFailure) result.productFailures.push(splitGap)
        else if (splitGap.verdict === 'untested') result.untested.push(splitGap)
      }
      continue
    }

    if (step.status === 'failed' || (step.status === 'blocked' && step.blockerKind === 'product')) {
      const entry = makeAcceptanceEntry(refKey, step, {
        code: 'REQUIRED_ACCEPTANCE_FAILED',
        verdict: 'failed',
        isProductFailure: true,
        countsAsRework: true,
        gap: '必要验收「' + step.title + '」产品失败' + (step.blocker ? '：' + step.blocker : '。'),
      })
      result.gaps.push(entry)
      result.productFailures.push(entry)
      continue
    }

    if (step.status === 'blocked' && step.blockerKind === 'objective') {
      const entry = makeAcceptanceEntry(refKey, step, {
        code: 'REQUIRED_ACCEPTANCE_OBJECTIVE_BLOCKED',
        verdict: 'untested',
        isProductFailure: false,
        countsAsRework: false,
        gap: '必要验收「' + step.title + '」因客观阻塞未测（不算通过或产品失败，不计返工）' + (step.blocker ? '：' + step.blocker : '。'),
      })
      entry.minStage = minStageForStep(step, 'acceptance')
      result.gaps.push(entry)
      result.untested.push(entry)
      continue
    }

    const entry = makeAcceptanceEntry(refKey, step, {
      code: 'REQUIRED_ACCEPTANCE_PENDING',
      verdict: 'untested',
      isProductFailure: false,
      countsAsRework: false,
      gap: '必要验收「' + step.title + '」尚未完成（未测不算通过或产品失败，不计返工）' + (step.blocker ? '：' + step.blocker : '。'),
    })
    entry.minStage = minStageForStep(step, 'acceptance')
    result.gaps.push(entry)
    result.untested.push(entry)
  }
  return result
}

/**
 * #265: evaluate required acceptance gaps, objective blockers, supplementary
 * checks, and split/layered responsibilities per stage. Pure read-only.
 */
export function evaluateStageReadiness({ workStore, references = [], spaceId = null, stage = 'close', intakeLookup = null }) {
  const targetStage = STAGE_ORDER[stage] ? stage : 'close'
  const targetOrder = STAGE_ORDER[targetStage]
  const targets = []
  const gaps = []
  const untested = []
  const productFailures = []
  const layered = []
  const supplementary = []
  const seen = new Set()
  let hasAnyPlan = false
  for (const raw of references) {
    const { reference } = normalizeReference(raw)
    const refKey = normalizeRefKey(reference) ?? reference
    if (typeof refKey !== 'string' || refKey.trim() === '' || seen.has(refKey)) continue
    seen.add(refKey)
    const ev = evaluateIssueStage(refKey, { workStore, spaceId, intakeLookup, visited: new Set([refKey]) })
    if (ev.hasPlan) hasAnyPlan = true
    const blockingForRef = ev.gaps.filter(item => targetOrder >= item.minStage)
    gaps.push(...ev.gaps)
    untested.push(...ev.untested)
    productFailures.push(...ev.productFailures)
    layered.push(...ev.layered)
    supplementary.push(...ev.supplementary)
    targets.push({
      reference: refKey,
      hasPlan: ev.hasPlan,
      ready: blockingForRef.length === 0,
      pending: blockingForRef,
      gaps: ev.gaps,
      untested: ev.untested,
      productFailures: ev.productFailures,
      layered: ev.layered,
      supplementary: ev.supplementary,
    })
  }
  const pending = gaps.filter(item => targetOrder >= item.minStage)
  const stages = {}
  for (const name of CANONICAL_STAGES) {
    const order = STAGE_ORDER[name]
    const count = gaps.filter(item => order >= item.minStage).length
    stages[name] = { ready: count === 0, pendingCount: count }
  }
  return {
    ready: pending.length === 0,
    status: !hasAnyPlan ? 'none' : pending.length === 0 ? 'ready' : 'pending',
    stage: targetStage,
    reworkCount: productFailures.length,
    targets,
    pending,
    gaps,
    untested,
    productFailures,
    layered,
    supplementary,
    stages,
  }
}

function recordsOf(workStore, reference, spaceId = null) {
  if (!workStore || typeof workStore.list !== 'function') return []
  const found = workStore.list({ issueKey: reference })
  const rows = Array.isArray(found) ? found : []
  // #216: identical issue identities may exist in two spaces. A verified record
  // from another space must never satisfy this space's archive requirement.
  return spaceId ? rows.filter(record => record?.spaceId === spaceId) : rows
}

function nodeOf(record) { return record?.node ?? null }

function normalizeReference(entry) {
  if (typeof entry === 'string') return { reference: entry, role: null, node: null }
  return { reference: entry?.reference, role: entry?.role ?? null, node: entry?.node ?? null }
}

/**
 * A verified record is required for each business reference's execution and
 * review nodes. Pending/deferred/unverified records never count as archived.
 */
export function evaluatePreMergeReadiness({ workStore, references = [], spaceId = null, stage = 'merge', intakeLookup = null }) {
  const targets = []
  const seen = new Set()
  const pending = []
  for (const raw of references) {
    const { reference, role, node } = normalizeReference(raw)
    if (typeof reference !== 'string' || reference.trim() === '') continue
    const required = node ? [node] : (role && ROLE_NODES[role] ? ROLE_NODES[role] : REQUIRED_PRE_MERGE_NODES)
    const key = reference + '|' + required.join(',')
    if (seen.has(key)) continue
    seen.add(key)
    const records = recordsOf(workStore, reference, spaceId)
    const nodes = {}
    for (const wanted of required) {
      const candidates = records.filter(record => nodeOf(record) === wanted)
      // Current truth is the newest relevant record. An old verified copy must
      // not hide a newer necessary pending/deferred/unverified write.
      const latest = candidates.at(-1) ?? null
      if (latest?.status === 'verified') {
        nodes[wanted] = { state: 'verified', recordKey: latest.workKey ?? null }
        continue
      }
      const state = latest ? String(latest.status ?? 'unverified') : 'missing'
      const gap = latest?.gap?.message ?? (state === 'missing' ? '缺少已写入并读回核实的' + NODE_LABELS[wanted] + '工作记录。' : '工作记录' + (NODE_LABELS[wanted] ?? wanted) + '尚未核实：' + (STATUS_LABELS[state] ?? state))
      nodes[wanted] = { state, recordKey: latest?.workKey ?? null, gap }
      pending.push({ kind: 'work-record', reference, node: wanted, status: state, recordKey: latest?.workKey ?? null, gap })
    }
    targets.push({ reference, nodes, ready: Object.values(nodes).every(entry => entry.state === 'verified') })
  }
  const targetRefs = targets.map(item => item.reference)
  const planCheck = evaluatePlanSyncReadiness({ workStore, references: targetRefs, spaceId })
  const stageReadiness = evaluateStageReadiness({ workStore, references: targetRefs, spaceId, stage, intakeLookup })
  const combinedPending = [...pending, ...planCheck.pending, ...stageReadiness.pending]
  return { ready: combinedPending.length === 0, status: combinedPending.length === 0 ? 'ready' : 'pending', targets, planSync: planCheck, stageReadiness, pending: combinedPending, required: '合入前执行与审查工作记录已写入并读回核实' }
}

/**
 * #251: unsynced issue plans (deferred, writing, unverified, conflict, ambiguous,
 * prohibited) or unsynced plan-linked records block formal merge, handoff and close.
 * Issues with no plan-sync record stay unaffected (backward compatible with #216).
 */
export function evaluatePlanSyncReadiness({ workStore, references = [], spaceId = null }) {
  const targets = []
  const pending = []
  const seen = new Set()
  for (const raw of references) {
    const { reference } = normalizeReference(raw)
    if (typeof reference !== 'string' || reference.trim() === '' || seen.has(reference)) continue
    seen.add(reference)
    const records = recordsOf(workStore, reference, spaceId)
    const planRecords = records.filter(record => record?.kind === 'plan' || record?.node === 'plan')
    // Earlier unresolved plan records stay blocking unless a LATER verified plan
    // record explicitly lists their workKey in supersedes.
    const supersededKeys = new Set()
    for (let i = 0; i < planRecords.length; i += 1) {
      const record = planRecords[i]
      if (record?.status !== 'verified') continue
      const list = Array.isArray(record.supersedes) ? record.supersedes : (typeof record.supersedes === 'string' ? [record.supersedes] : [])
      for (const key of list) {
        if (typeof key !== 'string' || !key) continue
        const earlierIdx = planRecords.findIndex(item => item?.workKey === key)
        if (earlierIdx >= 0 && earlierIdx < i) supersededKeys.add(key)
      }
    }
    const unresolvedPlans = planRecords.filter(record => record?.status !== 'verified' && !supersededKeys.has(record.workKey))
    const latestPlan = planRecords.at(-1) ?? null
    const linkedPending = records.filter(record => record?.planLinked === true && record.status !== 'verified')
    const issuePending = []
    for (const unresolved of unresolvedPlans) {
      const state = String(unresolved.status ?? 'unverified')
      const gap = unresolved.gap?.message ?? ('执行计划尚未同步核实：' + (STATUS_LABELS[state] ?? state))
      issuePending.push({ kind: 'issue-plan', reference, node: 'plan', status: state, recordKey: unresolved.workKey ?? null, gap })
    }
    for (const linked of linkedPending) {
      const state = String(linked.status ?? 'unverified')
      const gap = linked.gap?.message ?? ('关联工作记录尚未同步核实：' + (STATUS_LABELS[state] ?? state))
      issuePending.push({ kind: 'work-record', reference, node: linked.node ?? 'execution', status: state, recordKey: linked.workKey ?? null, gap })
    }
    pending.push(...issuePending)
    const status = issuePending.length > 0 ? 'pending' : (planRecords.length > 0 ? 'verified' : 'none')
    targets.push({ reference, status, ready: issuePending.length === 0, recordKey: latestPlan?.workKey ?? null })
  }
  return { ready: pending.length === 0, status: pending.length === 0 ? (targets.some(t => t.status === 'verified') ? 'ready' : 'none') : 'pending', targets, pending }
}


/**
 * Each expected successful action must have its own verified receipt for the
 * same action and receiptId (which pins the real delivery record and commit).
 */
export function evaluateReceiptReadiness({ workStore, receipts = [], spaceId = null }) {
  const checked = []
  const pending = []
  for (const raw of receipts) {
    const reference = raw?.reference
    const action = raw?.action
    const receiptId = raw?.receiptId
    if (typeof reference !== 'string' || typeof action !== 'string' || typeof receiptId !== 'string') {
      checked.push({ ...raw, state: 'missing', gap: '宿主成功结果缺少可核验的引用/动作/记录标识。' })
      pending.push({ kind: 'action-receipt', reference, repoKey: raw?.repoKey ?? null, action, receiptId: receiptId ?? null, status: 'missing', gap: '宿主成功结果缺少可核验的引用/动作/记录标识。' })
      continue
    }
    const records = recordsOf(workStore, reference, spaceId)
    const candidates = records.filter(record => record.action === action && record.receiptId === receiptId)
    const latest = candidates.at(-1) ?? null
    if (latest?.status === 'verified' && latest.source?.hostAction?.success === true) {
      checked.push({ reference, repoKey: raw.repoKey ?? null, action, receiptId, state: 'verified', recordKey: latest.workKey ?? null, url: latest.url ?? null })
      continue
    }
    const state = latest ? String(latest.status ?? 'unverified') : 'missing'
    const gap = latest?.gap?.message ?? (state === 'missing' ? '真实成功结果尚未写入动作回执。' : '动作回执尚未核实：' + (STATUS_LABELS[state] ?? state))
    checked.push({ reference, repoKey: raw.repoKey ?? null, action, receiptId, state, recordKey: latest?.workKey ?? null, gap, failed: true })
    pending.push({ kind: 'action-receipt', reference, repoKey: raw.repoKey ?? null, action, receiptId, status: state, recordKey: latest?.workKey ?? null, gap })
  }
  return { ready: pending.length === 0, status: receipts.length === 0 ? 'awaiting-merge' : pending.length === 0 ? 'ready' : 'pending', expected: checked.length, verified: checked.filter(item => item.state === 'verified').length, receipts: checked, pending }
}

/**
 * Combine the read-only projections with real host results. `closed` is
 * informational only and never takes part in ready/archive.ready.
 */
/** Include host-successful action receipts still pending in the ledger (merge, release, deploy). */
export function outstandingReceiptTargets({ workStore, references = [], spaceId = null }) {
  const seen = new Set()
  const targets = []
  for (const reference of references) {
    for (const record of recordsOf(workStore, reference, spaceId)) {
      if (!['merge', 'release', 'deploy'].includes(record.action)) continue
      if (record.status === 'verified') continue
      if (record.source?.hostAction?.success !== true) continue
      if (typeof record.receiptId !== 'string' || record.receiptId === '') continue
      const key = reference + '|' + record.action + '|' + record.receiptId
      if (seen.has(key)) continue
      seen.add(key)
      targets.push({ reference, action: record.action, receiptId: record.receiptId, repoKey: record.source?.repoKey ?? null })
    }
  }
  return targets
}
export function buildDeliveryReadiness({ scope = 'single', reference, preMerge, receipts: receiptCheck, deliveries = [], closed = false, remaining = [], stageReadiness = null }) {
  const pre = preMerge ?? { ready: false, status: 'pending', targets: [], pending: [] }
  const deliveryRows = deliveries.map(item => ({ ...item }))
  const completed = deliveryRows.filter(item => item.status === 'merged' || item.status === 'delivered')
  const awaiting = deliveryRows.filter(item => item.status !== 'merged' && item.status !== 'delivered')
  const archive = receiptCheck ?? { ready: false, status: 'awaiting-merge', expected: 0, verified: 0, receipts: [], pending: [] }
  const delivery = { status: deliveryRows.length > 0 && awaiting.length === 0 ? 'delivered' : completed.length > 0 ? 'partial' : 'pending', total: deliveryRows.length, completed: completed.length, awaiting: awaiting.map(item => ({ reference: item.reference, repoKey: item.repoKey ?? null })) }
  const stagePending = stageReadiness && stageReadiness.ready === false ? (stageReadiness.pending ?? []) : []
  const seenAcceptance = new Set()
  const addPending = item => {
    if (item?.kind === 'required-acceptance') {
      const key = item.reference + '|' + item.stepId
      if (seenAcceptance.has(key)) return null
      seenAcceptance.add(key)
    }
    return { ...item }
  }
  const pending = [
    ...pre.pending.map(addPending).filter(Boolean),
    ...awaiting.map(item => ({ kind: 'delivery', reference: item.reference, repoKey: item.repoKey ?? null, status: 'awaiting-merge', gap: '该交付目标尚未产生已核实的成功事实。' })),
    ...(archive.pending ?? []).map(item => ({ ...item })),
    ...stagePending.map(addPending).filter(Boolean),
    ...remaining.map(item => ({ ...item })),
  ]
  const stageOk = !stageReadiness || stageReadiness.ready === true
  const ready = pre.ready === true && delivery.status === 'delivered' && archive.ready === true && stageOk
  const reason = ready ? 'ready' : pre.ready !== true ? 'PRE_MERGE_RECORDS_MISSING' : delivery.status !== 'delivered' ? 'DELIVERY_PENDING' : archive.ready !== true ? 'DELIVERY_RECEIPT_MISSING' : 'REQUIRED_ACCEPTANCE_PENDING'
  const extras = stageReadiness ? {
    stageReadiness,
    stages: stageReadiness.stages,
    gaps: stageReadiness.gaps,
    untested: stageReadiness.untested,
    productFailures: stageReadiness.productFailures,
    layered: stageReadiness.layered,
    supplementary: stageReadiness.supplementary,
    reworkCount: stageReadiness.reworkCount,
  } : {}
  return { scope, reference, ready, status: ready ? 'ready' : 'pending', reason, closed: closed === true, preMerge: pre, delivery, archive, completed, pending, ...extras }
}

export function renderDeliveryReadiness(value) {
  if (!value || typeof value !== 'object') return '交付存档核对：无结果。'
  const scopeLabel = value.scope === 'iteration' ? '迭代逐仓' : '独立单'
  const lines = [`交付存档核对 · ${scopeLabel} · ${value.reference ?? '未知引用'}`]
  lines.push('存档就绪：' + (value.ready ? '已就绪（合入前必要记录与已成功交付的动作回执均已核实）' : '未就绪 · ' + (value.reason ?? '待补')) + '；核档不依赖工单关闭（工单关闭=' + String(value.closed === true) + '）。')
  lines.push('合入前必要记录：' + (value.preMerge?.ready ? '已就绪' : '待补') + '（执行与审查）；真实交付结果：已确认 ' + String(value.delivery?.completed ?? 0) + ' / ' + String(value.delivery?.total ?? 0) + '。')
  lines.push('动作回执存档：' + (value.archive?.ready ? '已就绪' : value.archive?.status === 'awaiting-merge' ? '等待真实合入结果' : '缺失或未核实') + '（已核实 ' + String(value.archive?.verified ?? 0) + ' / ' + String(value.archive?.expected ?? 0) + '）。')
  if (value.completed?.length) {
    lines.push('', '真实成功事实（已由宿主核实，不因回执失败回滚，也不会为补回执重放）：')
    for (const item of value.completed) {
      const where = item.repoKey ? ' · ' + item.repoKey : ''
      const ref = item.prNumber ? ' · PR #' + item.prNumber : ''
      const commit = item.commit ? ' · ' + String(item.commit).slice(0, 12) : ''
      lines.push(`· ${item.reference ?? value.reference}${where} · ${item.action ?? 'merge'} · 状态 ${item.status}${ref}${commit}${item.url ? ' · ' + item.url : ''}`)
    }
  }
  if (value.stageReadiness && value.stageReadiness.status !== 'none') {
    const stageSummary = CANONICAL_STAGES.map(name => STAGE_LABELS[name] + (value.stageReadiness.stages?.[name]?.ready ? '就绪' : '待补(' + String(value.stageReadiness.stages?.[name]?.pendingCount ?? 0) + ')')).join(' · ')
    lines.push('阶段状态：' + stageSummary + '（返工计数=' + String(value.stageReadiness.reworkCount ?? 0) + '）。')
    if (value.stageReadiness.untested?.length) {
      lines.push('', '必要验收未测（不算通过或产品失败，不计返工）：')
      for (const item of value.stageReadiness.untested) lines.push(`· [${item.stepId}] ${item.title}（阶段：${STAGE_LABELS[item.stage] ?? item.stage}）：${item.gap}`)
    }
    if (value.stageReadiness.productFailures?.length) {
      lines.push('', '产品失败（计入返工）：')
      for (const item of value.stageReadiness.productFailures) lines.push(`· [${item.stepId}] ${item.title}：${item.gap}`)
    }
    if (value.stageReadiness.layered?.length) {
      lines.push('', '分层交付（整体责任由上级追踪）：')
      for (const item of value.stageReadiness.layered) lines.push(`· [${item.stepId}] ${item.title} → 责任工单 ${item.ownerRef}`)
    }
    if (value.stageReadiness.supplementary?.length) {
      lines.push('', '补充检查（默认不阻塞）：')
      for (const item of value.stageReadiness.supplementary) lines.push(`· [${item.stepId}] ${item.title}（状态：${item.status}）`)
    }
  }
  if (value.pending?.length) {
    lines.push('', '待补事项：')
    for (const item of value.pending) {
      const kind = item.kind === 'required-acceptance' ? '必要验收' : item.kind === 'issue-plan' ? '执行计划' : item.kind === 'work-record' ? '工作记录' : item.kind === 'action-receipt' ? '动作回执' : '交付进展'
      const node = item.node ? ' · ' + (NODE_LABELS[item.node] ?? item.node) : ''
      const repo = item.repoKey ? ' · ' + item.repoKey : ''
      const action = item.action ? ' · ' + item.action : ''
      lines.push(`· [${kind}] ${item.reference ?? value.reference}${repo}${node}${action} · ${STATUS_LABELS[item.status] ?? item.status}：${item.gap ?? '待补'}`)
    }
  } else if (value.ready) lines.push('', '无待补事项。')
  return lines.join('\n')
}
