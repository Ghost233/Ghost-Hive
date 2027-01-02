// Isolated service entry for owner parallel arrangement (#161). GitHub-free: formal tickets
// already exist in the persisted intake plan; this module only schedules in-repo work.
import { parseIssueReference } from '../github-issue.js'
import { findCallerRepos, repoMatchesReference } from '../intake.js'
import { isNoWorktreeMode, releaseIssueWorktreeWriter } from '../worktree.js'
import { ArrangementError, createOwnerArrangement, updateOwnerArrangement, evaluateOwnerArrangement as evaluate, buildOwnerSummaryReport, recordExecutorAdvice, applyExecutorAdvice, normalizeArrangementTicket as normalizeTicket, normalizeSharedDeliveryOption } from './arrangement.js'
import { findSameRepoActiveIssues, renderSameRepoActiveIssues } from './repo-issues.js'

function iso(now) { return now instanceof Date ? now.toISOString() : (typeof now === 'string' && now ? now : new Date().toISOString()) }
function parseRef(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  const canonical = /^github\.com\/([^/]+\/[^#]+#\d+)$/.exec(raw)
  return parseIssueReference(canonical ? canonical[1] : raw)
}
function modelOf(agent) { try { return agent?.model?.current?.() ?? null } catch { return null } }

function ownerCaller({ listSpaces, workspaceRegistry, agent, ref }) {
  if (!workspaceRegistry) throw new ArrangementError('WORKSPACE_MISMATCH', '负责人会话需要核实的绑定工作区。')
  const callers = findCallerRepos({ listSpaces, workspaceRegistry, agent })
  const caller = callers.find(({ space, repo }) => repo?.owner?.sessionId === agent?.session?.id && repoMatchesReference(repo, ref))
  if (!caller) throw new ArrangementError('OWNER_SESSION_REQUIRED', `只有已登记为 ${ref.owner}/${ref.repo} 仓库负责人的原生会话才能安排仓内任务。`)
  if ((caller.space?.lifecycle?.state ?? 'active') !== 'active') throw new ArrangementError('SPACE_ARRANGE_LIFECYCLE_INACTIVE', '空间当前不是 active，不能调整仓内执行安排。')
  return caller
}
function callerManagerId(intakeStore, ref, rootRecord) {
  try { const direct = intakeStore.getTakeover?.(ref); if (direct?.mainSessionId) return direct.mainSessionId } catch { /* fall back to iteration record */ }
  return rootRecord?.mainSessionId ?? null
}
function findPlanContext(intakeStore, ref) {
  const records = intakeStore.listTakeovers()
  let rootRecord = records.find(record => record?.plan?.items?.some(item => item.key === ref.key && item.included && item.cancelled !== true)) ?? null
  if (!rootRecord) {
    const direct = intakeStore.getTakeover?.(ref) ?? null
    if (direct?.plan) rootRecord = direct
  }
  if (!rootRecord?.plan) return null
  const target = rootRecord.plan.items.find(item => item.key === ref.key)
  if (!target) return null
  return { rootRecord, plan: rootRecord.plan, target, rootKey: rootRecord.repoKey + '#' + rootRecord.number }
}
function descendantsOf(context, ref) {
  const { plan, rootKey } = context
  const byKey = new Map(plan.items.filter(item => item?.key).map(item => [item.key, item]))
  const belongs = item => {
    if (item.key === ref.key || !item.included || item.cancelled || ['gap', 'evidence'].includes(item.role)) return false
    if (!item.repoKey || item.repoKey !== ref.repoKey) return false
    if (ref.key === rootKey) return item.role !== 'root'
    const seen = new Set()
    let parent = item.parentKey
    while (parent && !seen.has(parent)) {
      if (parent === ref.key) return true
      seen.add(parent); parent = byKey.get(parent)?.parentKey ?? null
    }
    return false
  }
  return plan.items.filter(belongs)
}
function specFromItem({ item, raw = {}, intakeRecord = null, existing = null, index = 0, ref, now }) {
  const isSummary = item.summary === true || item.role === 'summary'
  const includedRaw = raw.excluded !== undefined ? raw.excluded !== true : raw.exclude !== undefined ? raw.exclude !== true : raw.included !== undefined ? raw.included !== false : raw.include !== undefined ? raw.include !== false : existing ? existing.included : true
  const prerequisites = [...new Set(item.dependencies ?? [])]
  const noWorktree = isNoWorktreeMode(raw) || isNoWorktreeMode(item) || isNoWorktreeMode(intakeRecord) || existing?.noWorktree === true
  const sharedDelivery = raw.sharedDelivery !== undefined
    ? normalizeSharedDeliveryOption(raw.sharedDelivery, { repoKey: item.repoKey, ticketKey: item.key })
    : existing?.sharedDelivery ?? null
  return {
    key: item.key, repoKey: item.repoKey, title: item.title ?? existing?.title ?? null,
    role: isSummary ? 'summary' : 'child', summary: isSummary, executable: !isSummary,
    included: includedRaw, cancelled: raw.cancelled === true,
    relation: item.relation ?? existing?.relation ?? 'child', parentKey: item.parentKey ?? ref.key, summaryKey: ref.key,
    prerequisites, dependenciesMissing: [...new Set(item.dependenciesMissing ?? [])],
    prerequisiteDetails: (item.dependencyDetails ?? []).map(detail => ({ key: detail.key, status: detail.status ?? 'unknown', reason: detail.reason ?? null, ...(detail.evidence !== undefined ? { evidence: detail.evidence } : {}) })),
    after: raw.after !== undefined ? raw.after : raw.dependsOn !== undefined ? raw.dependsOn : existing?.after ?? [],
    priority: Number.isFinite(raw.priority) ? raw.priority : existing?.priority ?? item.queue?.manualPriority ?? 0,
    sequence: existing?.sequence ?? index,
    hold: raw.hold !== undefined ? raw.hold === true : existing?.hold ?? false,
    holdReason: raw.hold === true ? (raw.holdReason ?? raw.note ?? '负责人暂缓') : existing?.hold ? existing.holdReason : null,
    kind: raw.kind === 'rework' ? 'rework' : existing?.kind ?? 'child',
    readyToStart: item.readiness?.readyToStart === undefined ? existing?.readyToStart ?? null : item.readiness.readyToStart === true,
    readinessBlockers: item.readiness?.blockers ?? existing?.readinessBlockers ?? [],
    executableScope: item.executableScope ?? existing?.executableScope ?? null,
    ...(noWorktree ? { noWorktree: true } : {}),
    ...(sharedDelivery ? { sharedDelivery } : {}),
    note: raw.note !== undefined ? raw.note : existing?.note ?? null,
    plannedAt: existing?.plannedAt ?? now, updatedAt: now,
  }
}
function resolveRef(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !raw.reference) throw new ArrangementError('ARRANGEMENT_TICKET_INVALID', '每项安排必须是对已接管正式工单的 reference，不允许在安排阶段创建或接管其他工单。')
  return parseRef(raw.reference)
}
function validateCandidateKey(ref, candidates, arrangementRootKey) {
  if (ref.key === arrangementRootKey) throw new ArrangementError('SUMMARY_NOT_EXECUTABLE', '原单承担汇总，不进入执行安排；请安排它的下级任务。')
  if (!candidates.has(ref.key)) throw new ArrangementError('ARRANGEMENT_TICKET_NOT_IN_SCOPE', `${ref.key} 不在本次安排范围的原执行计划内；保留既有独立归属，先按授权拆分或接管。`)
}
function priorityOfRaw(raw) { return raw && raw.priority !== undefined ? raw.priority : undefined }
function explicitAdjustmentFromRaw(raw) {
  const adjustment = { reference: raw.reference }
  for (const field of ['after', 'priority', 'hold', 'holdReason', 'kind', 'cancelled', 'excluded', 'exclude', 'included', 'include', 'sharedDelivery', 'noWorktree', 'note']) if (raw[field] !== undefined) adjustment[field] = raw[field]
  if (raw.dependsOn !== undefined && adjustment.after === undefined) adjustment.after = raw.dependsOn
  return adjustment
}

function hasOtherAdjustmentFields(raw) {
  return ['after', 'dependsOn', 'priority', 'hold', 'holdReason', 'kind', 'cancelled', 'excluded', 'exclude', 'included', 'include', 'sharedDelivery', 'noWorktree'].some(field => raw[field] !== undefined)
}

function validateSharedSourceWorktree({ worktreeStore, space, repoKey, sharedDelivery }) {
  if (!sharedDelivery || sharedDelivery.mode !== 'serial' || sharedDelivery.fromIssue === undefined || sharedDelivery.fromIssue === null) return
  if (!worktreeStore || typeof worktreeStore.getByIssue !== 'function') return
  const target = worktreeStore.getByIssue(repoKey, sharedDelivery.fromIssue)
  if (!target) return
  if (target.spaceId !== space.id || target.repoKey !== repoKey) {
    throw new ArrangementError('SHARED_WORKTREE_OWNERSHIP_MISMATCH', `共享工作树来源工单 ${repoKey}#${sharedDelivery.fromIssue} 不属于当前空间/仓库。`)
  }
  if (target.deliveryIsolation === 'independent') {
    throw new ArrangementError('SHARED_WORKTREE_INDEPENDENT_DELIVERY', `工单 ${repoKey}#${sharedDelivery.fromIssue} 标记为独立交付，不能作为共享来源。`)
  }
  if (sharedDelivery.key && target.sharedDelivery?.key && target.sharedDelivery.key !== sharedDelivery.key) {
    throw new ArrangementError('SHARED_WORKTREE_DELIVERY_MISMATCH', `工单 ${repoKey}#${sharedDelivery.fromIssue} 属于交付 ${target.sharedDelivery.key}，与 ${sharedDelivery.key} 不一致。`)
  }
}

async function releaseArrangedWriters({ releaseRequests, space, repo, existing, intakeStore, executionStore, worktreeStore, exec, note }) {
  if (releaseRequests.length === 0) return []
  if (!worktreeStore || typeof worktreeStore.getByIssue !== 'function') {
    throw new ArrangementError('WORKTREE_STORE_REQUIRED', '释放共享写入锁需要工作树登记存储。')
  }
  const outcomes = []
  for (const request of releaseRequests) {
    const childRef = request.ref
    if (!existing.tickets.some(t => t.key === childRef.key)) {
      throw new ArrangementError('ARRANGEMENT_TICKET_NOT_FOUND', `${childRef.key} 不在本次负责人安排内，不能释放其共享写入锁。`)
    }
    const intake = intakeStore?.getTakeover?.({ repoKey: childRef.repoKey, number: childRef.number }) ?? { repoKey: childRef.repoKey, number: childRef.number, spaceId: space.id }
    if (intake.spaceId && intake.spaceId !== space.id) {
      throw new ArrangementError('SPACE_ACCESS_DENIED', `工单 ${childRef.key} 不属于当前负责人的空间，拒绝释放写入锁。`)
    }
    const outcome = await releaseIssueWorktreeWriter({
      space,
      intake,
      store: worktreeStore,
      executionStore,
      exec,
      reason: request.note ?? note ?? 'owner-release',
    })
    if (outcome.released === false && outcome.reason === 'not-writer') {
      throw new ArrangementError('SHARED_WORKTREE_NOT_WRITER', `工单 ${childRef.key} 不是当前写入方（当前持有者：${outcome.holder}），拒绝释放。`)
    }
    outcomes.push({ issueKey: childRef.key, ...outcome })
  }
  return outcomes
}
function persistPriorityChanges({ intakeStore, tickets, agent, model, now }) {
  const applied = []
  for (const ticket of tickets) {
    if (!intakeStore || typeof intakeStore.setManualPriority !== 'function') continue
    const existing = intakeStore.getTakeover?.({ repoKey: ticket.repoKey, number: ticket.number })
    if (!existing) continue
    if (existing.queue?.manualPriority === ticket.priority) continue
    intakeStore.setManualPriority({ repoKey: ticket.repoKey, number: ticket.number, priority: ticket.priority, sessionId: agent?.session?.id ?? null, model })
    applied.push({ key: ticket.key, priority: ticket.priority })
  }
  return applied
}

export async function executeOwnerArrange({
  listSpaces, workspaceRegistry, intakeStore, executionStore = null, arrangementStore, reworkStore = null, worktreeStore = null, workRecordStore = null,
  canAct = null, exec = undefined, agent,
  reference, tickets = undefined, adjustments = [], policy = undefined, note = null, now = new Date(),
}) {
  if (!arrangementStore) throw new ArrangementError('ARRANGEMENT_STORE_REQUIRED', '负责人安排存储未接入。')
  const ref = parseRef(reference)
  const { space, repo } = ownerCaller({ listSpaces, workspaceRegistry, agent, ref })
  if (typeof canAct === 'function' && !canAct(space.id)) {
    throw new ArrangementError('SPACE_ARRANGE_LIFECYCLE_INACTIVE', 'Hive 或该空间当前已暂停或停用，拒绝修改安排或释放写权。')
  }
  const nowIso = iso(now)
  const context = findPlanContext(intakeStore, ref)
  if (!context) throw new ArrangementError('ITERATION_NOT_FOUND', `${ref.key} 尚未被 Hive 接管并保存执行计划，无法安排下级任务。`)
  if (context.rootRecord.spaceId !== space.id) throw new ArrangementError('SPACE_ACCESS_DENIED', `原计划不属于当前负责人的空间，拒绝跨空间安排。`)
  const candidates = new Map(descendantsOf(context, ref).map(item => [item.key, item]))
  const existing = arrangementStore.getByRoot(ref.key)
  const model = modelOf(agent)
  const ownerId = repo?.owner?.id ?? null
  const sessionId = agent?.session?.id ?? null
  const inputTickets = Array.isArray(tickets) ? tickets : []
  const inputAdjustments = Array.isArray(adjustments) ? adjustments : []
  const priorityUpdates = []
  const releaseRequests = []

  if (!existing) {
    if (inputTickets.some(raw => raw?.releaseWriter === true) || inputAdjustments.some(raw => raw?.releaseWriter === true)) {
      throw new ArrangementError('ARRANGEMENT_NOT_FOUND', `${ref.key} 尚无负责人安排，不能释放共享写入锁。`)
    }
    const selected = Array.isArray(tickets) ? inputTickets : [...candidates.values()].map(item => ({ reference: item.key }))
    if (selected.length === 0) throw new ArrangementError('OWNER_ARRANGE_CHILDREN_REQUIRED', '至少需要一项原计划内的独立下级任务；正式子单先按授权拆分或接管。')
    const seen = new Set()
    const specs = selected.map((raw, index) => {
      const childRef = resolveRef(raw)
      if (childRef.key === ref.key) throw new ArrangementError('SUMMARY_NOT_EXECUTABLE', '原单承担汇总，不进入执行安排。')
      if (childRef.repoKey !== ref.repoKey) throw new ArrangementError('OWNER_ARRANGE_CROSS_REPO_FORBIDDEN', '仓内并行安排只能使用原仓库工单。')
      if (!candidates.has(childRef.key)) throw new ArrangementError('ARRANGEMENT_TICKET_NOT_IN_SCOPE', `${childRef.key} 不在本次原计划的已纳入范围内；不能覆盖既有归属或越过授权拆分。`)
      if (seen.has(childRef.key)) throw new ArrangementError('ARRANGEMENT_TICKET_DUPLICATE', `同一工单重复安排：${childRef.key}`)
      seen.add(childRef.key)
      const priority = priorityOfRaw(raw)
      if (priority !== undefined) priorityUpdates.push({ key: childRef.key, priority })
      const intakeRecord = intakeStore?.getTakeover?.({ repoKey: childRef.repoKey, number: childRef.number }) ?? null
      const spec = specFromItem({ item: candidates.get(childRef.key), raw, intakeRecord, index, ref, now: nowIso })
      validateSharedSourceWorktree({ worktreeStore, space, repoKey: ref.repoKey, sharedDelivery: spec.sharedDelivery })
      return spec
    })
    const record = createOwnerArrangement({ spaceId: space.id, repoKey: ref.repoKey, rootKey: ref.key, rootTitle: context.target.title ?? repo?.owner?.displayName ?? null, ownerId, ownerSessionId: sessionId, managerSessionId: callerManagerId(intakeStore, ref, context.rootRecord), tickets: specs, policy: policy ?? {}, now: nowIso })
    const saved = arrangementStore.put(record)
    const marked = saved.tickets.filter(ticket => priorityUpdates.some(update => update.key === ticket.key && update.priority === ticket.priority))
    const appliedPriority = priorityUpdates.length > 0 ? persistPriorityChanges({ intakeStore, tickets: marked, agent, model, now: nowIso }) : []
  const evaluated = evaluate({ arrangement: saved, intakeStore, executionStore, reworkStore, now: nowIso })
  const report = buildOwnerSummaryReport({ arrangement: saved, evaluation: evaluated, intakeStore, executionStore, reworkStore })
  const sameRepoActive = await findSameRepoActiveIssues({
    repoKey: ref.repoKey,
    workspacePath: repo?.workspacePath ?? null,
    spaces: typeof listSpaces === 'function' ? (listSpaces({ includeArchived: true }) ?? []) : [],
    excludeRootKey: ref.key,
    intakeStore, arrangementStore, executionStore, worktreeStore, workRecordStore,
    ...(exec ? { exec } : {}),
    now: nowIso,
  })
  return { found: true, created: true, changed: true, reused: false, arrangement: evaluated, report, appliedPriority, sameRepoActive }
  }

  // Update an existing owner arrangement. Adjustments never alter requirements or ticket ownership.
  let base = structuredClone(existing)
  const added = []
  for (const raw of inputTickets) {
    const childRef = resolveRef(raw)
    validateCandidateKey(childRef, candidates, ref.key)
    if (childRef.repoKey !== ref.repoKey) throw new ArrangementError('OWNER_ARRANGE_CROSS_REPO_FORBIDDEN', '仓内并行安排只能使用原仓库工单。')
    const found = base.tickets.find(ticket => ticket.key === childRef.key)
    if (raw.releaseWriter === true) releaseRequests.push({ ref: childRef, note: raw.note ?? null })
    if (found) {
      if (hasOtherAdjustmentFields(raw) || raw.releaseWriter !== true) inputAdjustments.push(explicitAdjustmentFromRaw(raw))
      if (raw.priority !== undefined) priorityUpdates.push({ key: childRef.key, priority: raw.priority })
      continue
    }
    const intakeRecord = intakeStore?.getTakeover?.({ repoKey: childRef.repoKey, number: childRef.number }) ?? null
    const normalized = normalizeTicket(specFromItem({ item: candidates.get(childRef.key), raw, intakeRecord, index: base.tickets.length, ref, now: nowIso }), { rootKey: ref.key, repoKey: ref.repoKey, sequence: base.tickets.length, now: nowIso })
    validateSharedSourceWorktree({ worktreeStore, space, repoKey: ref.repoKey, sharedDelivery: normalized.sharedDelivery })
    base.tickets.push(normalized); added.push(normalized.key)
    if (raw.priority !== undefined) priorityUpdates.push({ key: childRef.key, priority: raw.priority })
  }
  const normalizedAdjustments = []
  for (const raw of inputAdjustments) {
    if (!raw || typeof raw !== 'object' || !raw.reference) throw new ArrangementError('ARRANGEMENT_TICKET_INVALID', '每项调整必须带完整工单 reference。')
    const childRef = parseRef(raw.reference)
    if (childRef.key === ref.key) throw new ArrangementError('SUMMARY_NOT_EXECUTABLE', '原单承担汇总，不能调整其执行属性；请调整下级任务。')
    if (!base.tickets.some(ticket => ticket.key === childRef.key)) throw new ArrangementError('ARRANGEMENT_TICKET_NOT_FOUND', `${childRef.key} 不在本次负责人安排内，不能调整。`)
    if (raw.releaseWriter === true) {
      releaseRequests.push({ ref: childRef, note: raw.note ?? null })
      if (!hasOtherAdjustmentFields(raw)) continue
    }
    if (raw.priority !== undefined) { if (!Number.isFinite(raw.priority)) throw new ArrangementError('ARRANGEMENT_PRIORITY_INVALID', '人工优先级必须是有限数字。'); priorityUpdates.push({ key: childRef.key, priority: raw.priority }) }
    const intakeRecord = intakeStore?.getTakeover?.({ repoKey: childRef.repoKey, number: childRef.number }) ?? null
    const adjustment = { ...explicitAdjustmentFromRaw(raw), reference: childRef.key }
    if (isNoWorktreeMode(intakeRecord)) adjustment.noWorktree = true
    if (adjustment.sharedDelivery !== undefined) {
      const normalizedShared = normalizeSharedDeliveryOption(adjustment.sharedDelivery, { repoKey: childRef.repoKey, ticketKey: childRef.key })
      validateSharedSourceWorktree({ worktreeStore, space, repoKey: ref.repoKey, sharedDelivery: normalizedShared })
      adjustment.sharedDelivery = normalizedShared
    }
    normalizedAdjustments.push(adjustment)
  }
  let updated = updateOwnerArrangement({ arrangement: base, actorSessionId: sessionId, note, adjustments: normalizedAdjustments, policy: policy !== undefined ? policy : null, now: nowIso })
  const writerReleases = await releaseArrangedWriters({ releaseRequests, space, repo, existing: updated, intakeStore, executionStore, worktreeStore, exec, note })
  const releasedAny = writerReleases.some(item => item.released === true)
  const policyChanged = policy !== undefined && JSON.stringify(updated.policy) !== JSON.stringify(existing.policy)
  if (added.length > 0 || policyChanged || releasedAny) {
    if (!updated.changed) {
      updated = { ...updated, revision: existing.revision + 1, updatedAt: nowIso, decisions: [...(updated.decisions ?? []), { id: 'decision-added-' + existing.revision, type: releasedAny ? 'shared-writer-release' : 'owner-arrangement-update', actorSessionId: sessionId, note, added, ...(releasedAny ? { writerReleases } : {}), at: nowIso }] }
    } else if (releasedAny) {
      updated.decisions = [...(updated.decisions ?? []), { id: 'decision-writer-' + existing.revision, type: 'shared-writer-release', actorSessionId: sessionId, note, writerReleases, at: nowIso }]
    }
  }
  const beforeTickets = new Map(existing.tickets.map(ticket => [ticket.key, ticket]))
  const priorityChanged = updated.tickets.some(ticket => (beforeTickets.get(ticket.key)?.priority ?? ticket.priority) !== ticket.priority)
  if (!updated.changed && added.length === 0 && !policyChanged && !priorityChanged && !releasedAny) {
    const evaluated = evaluate({ arrangement: existing, intakeStore, executionStore, reworkStore, now: nowIso })
    const report = buildOwnerSummaryReport({ arrangement: existing, evaluation: evaluated, intakeStore, executionStore, reworkStore })
    return { found: true, created: false, changed: false, reused: true, arrangement: evaluated, report, appliedPriority: [], ...(writerReleases.length ? { writerReleases } : {}) }
  }
  const { changed, ...toSave } = updated
  const saved = arrangementStore.put({ ...toSave, revision: existing.revision + 1, updatedAt: nowIso }, { expectedRevision: existing.revision })
  const appliedPriority = persistPriorityChanges({ intakeStore, tickets: saved.tickets.filter(ticket => priorityUpdates.some(update => update.key === ticket.key && update.priority === ticket.priority)), agent, model, now: nowIso })
  const evaluated = evaluate({ arrangement: saved, intakeStore, executionStore, reworkStore, now: nowIso })
  const report = buildOwnerSummaryReport({ arrangement: saved, evaluation: evaluated, intakeStore, executionStore, reworkStore })
  const sameRepoActive = added.length > 0
    ? await findSameRepoActiveIssues({
      repoKey: ref.repoKey,
      workspacePath: repo?.workspacePath ?? null,
      spaces: typeof listSpaces === 'function' ? (listSpaces({ includeArchived: true }) ?? []) : [],
      excludeRootKey: ref.key,
      intakeStore, arrangementStore, executionStore, worktreeStore, workRecordStore,
      ...(exec ? { exec } : {}),
      now: nowIso,
    })
    : null
  return { found: true, created: false, changed: true, reused: false, arrangement: evaluated, report, appliedPriority, ...(writerReleases.length ? { writerReleases } : {}), ...(sameRepoActive ? { sameRepoActive } : {}) }
}

export async function executeOwnerReviewAdvice({
  listSpaces, workspaceRegistry, intakeStore, executionStore = null, arrangementStore, reworkStore = null, agent,
  reference, adviceId, decision, note = null, now = new Date(),
}) {
  const ref = parseRef(reference)
  const { space, repo } = ownerCaller({ listSpaces, workspaceRegistry, agent, ref })
  const existing = arrangementStore.getByRoot(ref.key)
  if (!existing) throw new ArrangementError('ARRANGEMENT_NOT_FOUND', `${ref.key} 尚无负责人平行安排。`)
  if (existing.spaceId !== space.id) throw new ArrangementError('SPACE_ACCESS_DENIED', '安排的所属空间与当前负责人空间不一致，拒绝跨空间复核建议。')
  const nowIso = iso(now)
  const result = applyExecutorAdvice({ arrangement: existing, adviceId, decision, actorSessionId: agent?.session?.id ?? null, note, now: nowIso })
  const { adviceEntry, changed: appliedChange, ...next } = result
  next.revision = existing.revision + 1; next.updatedAt = nowIso
  const saved = arrangementStore.put(next, { expectedRevision: existing.revision })
  let priorityApplied = []
  if (decision === 'accept' && adviceEntry.kind === 'priority') {
    const ticket = saved.tickets.find(item => item.key === adviceEntry.ticketKey)
    if (ticket) {
      const item = intakeStore.getTakeover?.({ repoKey: ticket.repoKey, number: ticket.number })
      if (item && item.queue?.manualPriority !== ticket.priority) {
        intakeStore.setManualPriority({ repoKey: ticket.repoKey, number: ticket.number, priority: ticket.priority, sessionId: agent.session.id, model: modelOf(agent) })
        priorityApplied = [{ key: ticket.key, priority: ticket.priority }]
      }
    }
  }
  const evaluated = evaluate({ arrangement: saved, intakeStore, executionStore, reworkStore, now: nowIso })
  const report = buildOwnerSummaryReport({ arrangement: saved, evaluation: evaluated, intakeStore, executionStore, reworkStore })
  return { found: true, changed: Boolean(appliedChange), advice: adviceEntry, arrangement: evaluated, report, appliedPriority: priorityApplied }
}

export async function executeExecutorSuggestAdjustment({
  listSpaces, intakeStore, executionStore, arrangementStore, agent, reference, kind, note = null, payload = {}, now = new Date(),
}) {
  const ref = parseRef(reference)
  if (!executionStore || typeof executionStore.getByIssue !== 'function') throw new ArrangementError('EXECUTION_STORE_REQUIRED', '执行建议需要执行登记存储。')
  const existing = arrangementStore.findByTicket(ref.key)
  if (!existing) throw new ArrangementError('ARRANGEMENT_NOT_FOUND', `${ref.key} 尚无负责人安排，无法提出安排建议。`)
  const ticket = existing.tickets.find(item => item.key === ref.key)
  if (!ticket || ref.key === existing.rootKey) throw new ArrangementError('ARRANGEMENT_TICKET_NOT_FOUND', '只有执行子单可以提出安排建议，汇总原单不执行。')
  const execution = executionStore.getByIssue(ref.repoKey, ref.number)
  if (!execution) throw new ArrangementError('EXECUTOR_SESSION_REQUIRED', `${ref.key} 尚无已登记执行会话，不能作为执行者提建议。`)
  const sid = agent?.session?.id ?? null
  const header = agent?.session?.header ?? null
  const subagent = !header || Boolean(header.parentSession) || header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0
  const registered = execution.sessionId === sid && execution.spaceId === existing.spaceId && execution.repoKey === ref.repoKey && execution.number === ref.number
  if (!sid || subagent || !registered) throw new ArrangementError('EXECUTOR_SESSION_REQUIRED', `${ref.key} 当前有效执行者会话与登记不符（或属于其他空间/子代理），不能代替其他执行者建议。`)
  const space = (listSpaces() ?? []).find(item => item.id === existing.spaceId)
  if (!space || (space.lifecycle?.state ?? 'active') !== 'active') throw new ArrangementError('SPACE_ARRANGE_LIFECYCLE_INACTIVE', '空间已暂停或归档，不接收新的安排建议。')
  const nowIso = iso(now)
  const safePayload = structuredClone(payload && typeof payload === 'object' ? payload : {})
  if (kind === 'after' && Array.isArray(safePayload.after)) {
    safePayload.after = safePayload.after.map(value => { try { return parseRef(value).key } catch { throw new ArrangementError('ADVICE_PAYLOAD_INVALID', `顺序建议包含无效工单引用：${value}`) } })
  }
  const result = recordExecutorAdvice({ arrangement: existing, ticketKey: ref.key, authorSessionId: sid, kind, note, payload: safePayload, now: nowIso })
  const { adviceEntry, ...next } = result
  next.revision = existing.revision + 1; next.updatedAt = nowIso
  const saved = arrangementStore.put(next, { expectedRevision: existing.revision })
  const evaluated = evaluate({ arrangement: saved, intakeStore, executionStore, now: nowIso })
  return { found: true, status: 'pending', advice: adviceEntry, arrangementRevision: saved.revision, arrangement: evaluated, summary: { dispatchable: evaluated.dispatchable, backlog: evaluated.backlog, pendingAdvice: saved.advice.filter(item => item.status === 'pending').length } }
}

export async function executeManagerSummaryResults({ listSpaces, workspaceRegistry = null, intakeStore, executionStore = null, arrangementStore, reworkStore = null, agent, reference, now = new Date(), resultOf = null }) {
  const ref = parseRef(reference)
  const existing = arrangementStore.getByRoot(ref.key) ?? arrangementStore.findByTicket(ref.key)
  if (!existing) throw new ArrangementError('ARRANGEMENT_NOT_FOUND', `${ref.key} 尚无负责人安排与下级结果可汇总。`)
  const sid = agent?.session?.id ?? null
  if (!sid) throw new ArrangementError('ARRANGEMENT_VIEW_FORBIDDEN', '查看汇总需要已登记的原生会话。')
  const space = (listSpaces() ?? []).find(item => item.id === existing.spaceId)
  if (!space) throw new ArrangementError('ARRANGEMENT_VIEW_FORBIDDEN', '安排所属空间不存在或已解绑，不能查看下级结果。')
  let callers = []
  if (workspaceRegistry) { try { callers = findCallerRepos({ listSpaces, workspaceRegistry, agent }) } catch { callers = [] } }
  const [host, ownerName, repoName] = existing.repoKey.split('/')
  const spaceMember = callers.some(({ space: candidateSpace }) => candidateSpace?.id === existing.spaceId)
  const ownerAllowed = callers.some(({ space: candidateSpace, repo: candidate }) => candidateSpace?.id === existing.spaceId && candidate?.owner?.sessionId === sid
    && candidate?.remote?.host === host && candidate?.remote?.owner?.toLowerCase() === ownerName.toLowerCase() && candidate?.remote?.repo?.toLowerCase() === repoName.toLowerCase())
  const direct = intakeStore.getTakeover?.(ref) ?? null
  // Authority comes from the current intake/space records and live workspace membership,
  // never from a caller-supplied or merely stored managerSessionId. Business summary rows
  // produced by #160 may carry mainSessionId=null; the owning space's recorded manager
  // remains the authority for those rows.
  let managerId = space.managerSessionId ?? null
  if (!managerId) {
    // Without the registered authority, admit only one unambiguous current claim.
    // Never pick the first historical row (order must not grant access).
    const claims = new Set()
    try {
      for (const record of intakeStore.listTakeovers?.() ?? []) {
        if (record?.spaceId === existing.spaceId && typeof record.mainSessionId === 'string' && record.mainSessionId.trim() !== '') claims.add(record.mainSessionId)
      }
    } catch { claims.add('__unreadable__') }
    if (direct?.spaceId === existing.spaceId && typeof direct.mainSessionId === 'string' && direct.mainSessionId.trim() !== '') claims.add(direct.mainSessionId)
    if (claims.size === 1) managerId = [...claims][0]
  }
  const managerAllowed = Boolean(spaceMember && managerId && managerId === sid)
  if (!ownerAllowed && !managerAllowed) throw new ArrangementError('ARRANGEMENT_VIEW_FORBIDDEN', '只有主管分配原单的主管会话或登记负责人可查看下级结果。')
  const evaluated = evaluate({ arrangement: existing, intakeStore, executionStore, reworkStore, now: iso(now) })
  const report = buildOwnerSummaryReport({ arrangement: existing, evaluation: evaluated, intakeStore, executionStore, reworkStore, resultOf })
  return { found: true, report }
}

export function ownerArrangementSummaryForProgress({ arrangementStore, intakeStore, executionStore = null, reworkStore = null, ref, record, now = new Date() }) {
  const arrangement = arrangementStore.getByRoot(ref.key) ?? arrangementStore.findByTicket(ref.key)
  if (!arrangement) return null
  const recordSpaceId = record?.spaceId ?? null
  if (!recordSpaceId || arrangement.spaceId !== recordSpaceId) return { error: '负责人安排所属空间与当前工单记录不一致，拒绝展示。' }
  const evaluated = evaluate({ arrangement, intakeStore, executionStore, reworkStore, now: iso(now) })
  return buildOwnerSummaryReport({ arrangement, evaluation: evaluated, intakeStore, executionStore, reworkStore })
}

export function renderOwnerArrangementResult(value) {
  if (!value?.arrangement && !value?.report && !value?.advice) return '负责人安排无结果。'
  const a = value.arrangement ?? null, report = value.report ?? null
  const lines = []
  const title = report?.title ?? a?.rootTitle ?? a?.rootKey ?? '负责人安排'
  const root = report?.assignedKey ?? a?.rootKey ?? ''
  lines.push(`负责人并行安排 ${title}${root ? '（' + root + '）' : ''} · 修订 ${a?.revision ?? report?.revision ?? '未知'}${value.reused ? ' · 未变更复用' : value.created ? ' · 已建立' : value.changed ? ' · 已调整' : ''}`)
  lines.push(`汇总单 ${root}：仅汇总，不建立执行会话或工作树，不重复执行。`)
  if (a?.backlog) lines.push(`返修积压 ${a.backlog.count}/${a.backlog.threshold}${a.backlog.throttled ? ' · 已缓派新单（在跑、返修和合规续做继续）' : ''}`)
  const children = report?.children ?? a?.tickets?.filter(t => t.key !== a.rootKey) ?? []
  for (const child of children) {
    const state = child.stateLabel ?? child.state
    const extra = child.result ? ` · 结果：${child.result.summary ?? ('原生回合 ' + (child.result.deliveryId ?? '已完成'))}` : ''
    const why = child.gate?.reason ?? child.reason ?? ''
    lines.push(`- ${child.key} · ${state}${extra}${why ? ' · ' + why : ''}`)
  }
  if (report) lines.push(`下级结果 ${report.counts.resultReady}/${report.counts.total} 已具备；整体${report.complete ? '通过汇总' : '尚未完成（不以部分结果替代整体）'}。`)
  if (value.advice) lines.push(`执行者建议 ${value.advice.id}（${value.advice.kind}）· ${value.advice.status === 'pending' ? '待负责人复核' : value.advice.status === 'accepted' ? '负责人已采纳' : '负责人未采纳'}${value.advice.note ? ' · ' + value.advice.note : ''}`)
  if (Array.isArray(value.writerReleases) && value.writerReleases.length > 0) {
    for (const rel of value.writerReleases) lines.push(`共享写入锁 ${rel.issueKey}：${rel.released ? '已释放' : '未释放（' + (rel.reason ?? 'unknown') + '）'}`)
  }
  if (value.sameRepoActive && Array.isArray(value.sameRepoActive.items) && value.sameRepoActive.items.length > 0) {
    lines.push(renderSameRepoActiveIssues(value.sameRepoActive))
  }
  return lines.join('\n')
}
