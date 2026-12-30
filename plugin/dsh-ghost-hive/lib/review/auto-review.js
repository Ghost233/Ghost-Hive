import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { workspaceDirectory } from '../workspace.js'
import { assertIndependentParticipant } from './independence.js'
import { startIndependentReview, deliverReviewBriefing, inspectReviewCandidate } from '../review.js'

const defaultExec = promisify(execFile)
const ACCEPTED_RECEIPT = new Set(['accepted', 'observed'])
const ACTIVE_REVIEW = new Set(['in-review', 'fix-requested'])

function canonical(dir) {
  try { return dir ? fs.realpathSync(dir) : null } catch { return null }
}

function errorText(error) { return String(error?.message ?? error).slice(0, 600) }
function makeCodeError(code, message) { const error = new Error(message); error.code = code; return error }

function developerParties(execution) {
  const seen = new Set()
  const parties = []
  const add = (sessionId, label) => {
    if (typeof sessionId !== 'string' || sessionId === '' || seen.has(sessionId)) return
    seen.add(sessionId)
    parties.push({ sessionId, label })
  }
  add(execution.sessionId, '现任开发者')
  add(execution.originalSessionId, '历任开发者')
  for (const entry of execution.sessions ?? []) add(entry.sessionId, '历任开发者')
  return parties
}

/**
 * Issue #223: automatic first-candidate delivery to an independent review.
 *
 * The durable review pool is the pending-work ledger. This coordinator only
 * reacts to a settled, non-superseded execution candidate, verifies the real
 * worktree, and arranges a reviewer that the Host proves independent through
 * the existing #219 eligibility check. No manager or owner session is woken.
 * Duplicate arrivals, unknown deliveries and stale candidates are reconciled
 * against reviewStore before anything can start another round.
 */
export function createAutoReviewCoordinator({
  store, intakeStore, executionStore, reviewStore, adjudicationStore = null, reviewPool,
  sessionController, liveSessions, workspaceRegistry, setPermission,
  modelForRole = null, canActInSpace = () => true, checkStageReady = null, deliverBriefing = null,
  readRequirements = null, exec = defaultExec, logger = null,
}) {
  if (!reviewPool || typeof reviewPool.submit !== 'function') throw new Error('自动送审需要审查工作池。')
  const locks = new Map()
  function withLock(key, work) {
    const previous = locks.get(key) ?? Promise.resolve()
    const next = previous.then(work, work)
    const settled = next.catch(() => {})
    locks.set(key, settled)
    settled.finally(() => { if (locks.get(key) === settled) locks.delete(key) })
    return next
  }
  const workKeyOf = ref => 'review:' + ref
  const inspect = execution => inspectReviewCandidate({ execution, exec })
  async function isDescendant(path, base, head) {
    if (!base || !head || base === head) return false
    try {
      await exec('git', ['-C', path, 'merge-base', '--is-ancestor', base, head], { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
      return true
    } catch { return false }
  }

  // Only a later, completed seat can supersede a pass. A repeated release,
  // an active review or an unresolved repair stays on the original path.
  function afterPass(execution, prior) {
    const seat = execution.seats?.at(-1)
    const delivery = execution.deliveries?.find(d => d.id === seat?.deliveryId)
    return prior.status === 'passed' && prior.issueKey === execution.issueKey && prior.spaceId === execution.spaceId
      && execution.status === 'settled' && execution.seats.length > 1 && seat?.status === 'released'
      && seat.releaseReason?.startsWith('settled:') && !delivery?.superseded && delivery?.endKind === 'completed'
      && delivery.sessionId === execution.sessionId && Date.parse(seat.acquiredAt) >= Date.parse(prior.rounds.at(-1)?.reviewedAt)
      && Date.parse(seat.releasedAt) >= Date.parse(seat.acquiredAt)
  }
  // Include suspended and archived spaces: their managers and owners remain
  // non-reviewers even when they are not in the default active listing.
  function allSpaces() {
    try {
      const listed = store?.listSpaces?.({ includeArchived: true })
      if (Array.isArray(listed)) return listed
    } catch { /* fall through to the legacy no-argument view */ }
    try { return store?.listSpaces?.() ?? [] } catch { return [] }
  }
  const addSession = (set, id) => { if (typeof id === 'string' && id !== '') set.add(id) }

  function excludedSessionIds(execution) {
    const ids = new Set()
    for (const party of developerParties(execution)) ids.add(party.sessionId)
    for (const record of intakeStore?.listTakeovers?.() ?? []) {
      for (const id of [record.mainSessionId, record.managerSessionId, record.takeover?.sessionId, record.sessionId]) addSession(ids, id)
    }
    for (const space of allSpaces()) {
      addSession(ids, space.managerSessionId)
      addSession(ids, space.manager?.sessionId)
      for (const repo of allSpaceRepos(space)) {
        addSession(ids, repo.owner?.sessionId)
        addSession(ids, repo.ownerSessionId)
      }
    }
    for (const review of reviewStore.list()) {
      if (ACTIVE_REVIEW.has(review.status)) ids.add(review.reviewer?.sessionId)
    }
    for (const adjudication of adjudicationStore?.list?.() ?? []) {
      if (adjudication.status === 'in-progress') ids.add(adjudication.adjudicator?.sessionId)
    }
    for (const record of executionStore.list()) {
      if (record.seats?.at(-1)?.status !== 'held') continue
      for (const party of developerParties(record)) ids.add(party.sessionId)
    }
    ids.delete('')
    return ids
  }

  function issueHistoryParties(execution, rowById = null) {
    const parties = developerParties(execution)
    const seen = new Set(parties.map(party => party.sessionId))
    const add = (sessionId, label) => {
      if (typeof sessionId !== 'string' || sessionId === '' || seen.has(sessionId)) return
      seen.add(sessionId); parties.push({ sessionId, label })
    }
    // #219 requires every listed party to exist in the Host list. Keep this
    // issue's own participants mandatory (fail-closed if missing), but only
    // include unrelated managers/owners/takeovers that the Host can still see;
    // a deleted manager of an archived space must not lock active work.
    const addVisible = (sessionId, label) => {
      if (rowById?.has(sessionId)) add(sessionId, label)
    }
    for (const review of reviewStore.list()) {
      if (review.issueKey !== execution.issueKey) continue
      add(review.reviewer?.sessionId, '原审查者')
    }
    for (const adjudication of adjudicationStore?.list?.() ?? []) {
      if (`${adjudication.repoKey}#${adjudication.number}` !== execution.issueKey && adjudication.issueKey !== execution.issueKey) continue
      add(adjudication.adjudicator?.sessionId, '原仲裁者')
    }
    for (const space of allSpaces()) {
      addVisible(space.managerSessionId, '空间主管')
      addVisible(space.manager?.sessionId, '空间主管')
      for (const repo of allSpaceRepos(space)) { addVisible(repo.owner?.sessionId, '仓库负责人'); addVisible(repo.ownerSessionId, '仓库负责人') }
    }
    for (const record of intakeStore?.listTakeovers?.() ?? []) {
      addVisible(record.mainSessionId, '总管主会话')
      addVisible(record.managerSessionId, '空间主管')
      addVisible(record.takeover?.sessionId, '接管会话')
      addVisible(record.sessionId, '接管会话')
    }
    return parties
  }

  /** Complete parent-chain check against EVERY excluded party, including absent archived ones. */
  function checkCandidateLineage({ sessionId, row, rowById, excluded }) {
    const fail = (reasonCode, reason) => ({ ok: false, reasonCode, reason })
    if (excluded.has(sessionId)) return fail('REVIEWER_NOT_INDEPENDENT', `审查候选 ${sessionId} 属于排除参与方；不能独立审查。`)
    const visited = new Set([sessionId])
    let parent = row?.parentSessionId
    while (parent !== undefined && parent !== null && parent !== '') {
      if (typeof parent !== 'string' || parent.trim() === '') {
        return fail('REVIEWER_LINEAGE_UNVERIFIED', `审查候选 ${sessionId} 的父级链无法核实；保留待审。`)
      }
      if (excluded.has(parent)) {
        return fail('REVIEWER_NOT_INDEPENDENT', `审查候选 ${sessionId} 的祖先 ${parent} 属于主管、负责人或其他排除参与方；不能独立审查。`)
      }
      if (visited.has(parent)) {
        return fail('REVIEWER_LINEAGE_UNVERIFIED', `审查候选 ${sessionId} 的父级链存在循环（${parent}）；血缘无法核实，保留待审。`)
      }
      visited.add(parent)
      const parentRow = rowById.get(parent)
      if (!parentRow) {
        return fail('REVIEWER_LINEAGE_UNVERIFIED', `审查候选 ${sessionId} 的父级会话 ${parent} 不在宿主会话列表；血缘无法核实，保留待审。`)
      }
      parent = parentRow.parentSessionId
    }
    return { ok: true }
  }

  function rowInWorkspace(row, execution, binding) {
    const cwd = canonical(row.cwd)
    if (!cwd) return false
    const allowed = [canonical(binding?.workspacePath), canonical(execution.worktreePath)].filter(Boolean)
    return allowed.includes(cwd)
  }

  async function idle(sessionId, row) {
    if (row?.running === true) return false
    if (typeof sessionController?.state !== 'function') return false
    try {
      const state = await sessionController.state({ sessionId }, AbortSignal.timeout(5000))
      if (state?.running === true) return false
      for (const key of ['pendingInput', 'queue']) {
        if (Array.isArray(state?.[key]) && state[key].length > 0) return false
      }
      return true
    } catch { return false }
  }

  /** Resolve the current review role model once before any reviewer session side effect. */
  async function resolveReviewModel(execution) {
    if (typeof modelForRole !== 'function') return { ok: true, selection: null, source: 'host-default' }
    try {
      const resolved = await modelForRole({ role: 'review', spaceId: execution.spaceId, repoKey: execution.repoKey })
      return { ok: true, selection: resolved?.selection ?? null, source: resolved?.source ?? 'host-default' }
    } catch (error) {
      return { ok: false, reasonCode: 'reviewer-model-unavailable', reason: `无法解析审查角色模型：${errorText(error)}；保留待审。` }
    }
  }

  async function applyReviewModel(sessionId, selection) {
    if (!selection) return { ok: true }
    let found = null
    try { found = typeof sessionController.resolveAgent === 'function' ? await sessionController.resolveAgent(sessionId) : null } catch { found = null }
    const agent = found?.agent ?? found
    if (!agent?.model?.select) return { ok: false, reasonCode: 'reviewer-model-unavailable', reason: `审查会话 ${sessionId} 无法应用已配置的审查角色模型；拒绝静默沿用其他模型，保留待审。` }
    try { agent.model.select(selection); return { ok: true } } catch (error) {
      return { ok: false, reasonCode: 'reviewer-model-unavailable', reason: `审查角色模型应用失败：${errorText(error)}；保留待审。` }
    }
  }

  /** Every selected reviewer, reused or new, must be read-only and use the latest review model. */
  async function ensureReviewerReady({ sessionId, live, model }) {
    if (live === undefined || live === null) return { ok: false, reasonCode: 'reviewer-session-unavailable', reason: `审查会话 ${sessionId} 未处于活跃状态，无法确认只读权限；保留待审。` }
    try { await setPermission(live, 'read-only') } catch (error) {
      return { ok: false, reasonCode: 'reviewer-permission-failed', reason: `无法把审查会话设为只读：${errorText(error)}；保留待审。` }
    }
    return applyReviewModel(sessionId, model.selection)
  }

  async function selectOrCreateReviewer({ space, execution, binding, pendingReviewerSessionId = null }) {
    const controller = sessionController
    if (!controller || typeof controller.list !== 'function') {
      return { ok: false, reasonCode: 'reviewer-unavailable', reason: '宿主原生会话入口不可用，无法核对或创建合格审查会话；保留待审。' }
    }
    // One native session-list read supplies every candidate and lineage check.
    let rows = []
    try { rows = (await controller.list({}, AbortSignal.timeout(30_000)))?.items ?? [] } catch { rows = [] }
    const rowById = new Map(rows.map(row => [row.sessionId, row]))
    const excluded = excludedSessionIds(execution)
    const parties = issueHistoryParties(execution, rowById)
    const model = await resolveReviewModel(execution)
    if (!model.ok) {
      return { ok: false, reasonCode: model.reasonCode, reason: model.reason, ...(pendingReviewerSessionId ? { pendingReviewerSessionId } : {}) }
    }
    // Reuse the session already created for this pending work before considering
    // any other candidate. Temporary readiness failures keep that same session
    // pending; they never justify creating a replacement on every retry.
    if (pendingReviewerSessionId) {
      const keep = (reasonCode, reason) => ({ ok: false, reasonCode, reason, pendingReviewerSessionId })
      const row = rowById.get(pendingReviewerSessionId)
      if (!row) return keep('reviewer-pending-unavailable', `待启用审查会话 ${pendingReviewerSessionId} 暂未出现在宿主会话列表；保留该会话待重试，不另建。`)
      if (!rowInWorkspace(row, execution, binding)) return keep('reviewer-workspace-mismatch', `待启用审查会话 ${pendingReviewerSessionId} 不在受审工作区；保留待审。`)
      const lineage = checkCandidateLineage({ sessionId: pendingReviewerSessionId, row, rowById, excluded })
      if (!lineage.ok) return keep(lineage.reasonCode, `${lineage.reason} 保留待审。`)
      if (!(await idle(pendingReviewerSessionId, row))) return keep('reviewer-busy', `待启用审查会话 ${pendingReviewerSessionId} 暂不空闲；保留待审。`)
      try {
        await assertIndependentParticipant({
          sessionController: controller, candidate: { sessionId: pendingReviewerSessionId }, parties,
          role: '审查者', action: '审查', stateLabel: '审查状态',
          codes: { controllerRequired: 'SESSION_CONTROLLER_REQUIRED', lineageUnverified: 'REVIEWER_LINEAGE_UNVERIFIED', sessionUnknown: 'REVIEWER_SESSION_UNKNOWN', notIndependent: 'REVIEWER_NOT_INDEPENDENT' },
          makeError: makeCodeError,
        })
      } catch (error) { return keep(error?.code ?? 'REVIEWER_NOT_INDEPENDENT', `${errorText(error)}；保留待审。`) }
      const live = liveSessions?.get?.(pendingReviewerSessionId)
      const ready = await ensureReviewerReady({ sessionId: pendingReviewerSessionId, live, model })
      if (!ready.ok) return keep(ready.reasonCode, ready.reason)
      return { ok: true, reviewer: { sessionId: pendingReviewerSessionId, workspacePath: binding.workspacePath }, created: false, modelSource: model.source, pendingReviewerSessionId }
    }
    const history = []
    for (const review of [...reviewStore.list()].reverse()) {
      const id = review.reviewer?.sessionId
      if (typeof id === 'string' && id !== '' && !history.includes(id)) history.push(id)
    }
    for (const id of history) {
      if (excluded.has(id)) continue
      const row = rowById.get(id)
      if (!row || !rowInWorkspace(row, execution, binding)) continue
      const lineage = checkCandidateLineage({ sessionId: id, row, rowById, excluded })
      if (!lineage.ok) continue
      if (!(await idle(id, row))) continue
      try {
        await assertIndependentParticipant({
          sessionController: controller, candidate: { sessionId: id }, parties,
          role: '审查者', action: '审查', stateLabel: '审查状态',
          codes: { controllerRequired: 'SESSION_CONTROLLER_REQUIRED', lineageUnverified: 'REVIEWER_LINEAGE_UNVERIFIED', sessionUnknown: 'REVIEWER_SESSION_UNKNOWN', notIndependent: 'REVIEWER_NOT_INDEPENDENT' },
          makeError: makeCodeError,
        })
      } catch { continue }
      const live = liveSessions?.get?.(id)
      const ready = await ensureReviewerReady({ sessionId: id, live, model })
      if (!ready.ok) continue
      return { ok: true, reviewer: { sessionId: id, workspacePath: binding.workspacePath }, created: false, modelSource: model.source }
    }
    // No qualified idle historical reviewer is available: create a fresh
    // read-only native Session in the reviewed repository workspace.
    if (typeof controller.create !== 'function' || typeof liveSessions?.get !== 'function' || typeof setPermission !== 'function') {
      return { ok: false, reasonCode: 'no-eligible-reviewer', reason: '没有空闲且独立的合格审查会话，宿主创建新审查会话的入口不可用；保留待审。' }
    }
    const workspaces = typeof workspaceRegistry?.list === 'function' ? workspaceRegistry.list() : []
    const nativeWorkspace = workspaces.find(item => item.id === binding.workspaceId)
      ?? workspaces.find(item => { const dir = canonical(workspaceDirectory(workspaceRegistry, item)); return dir !== null && (dir === canonical(binding.workspacePath) || dir === canonical(execution.worktreePath)) })
    if (!nativeWorkspace) return { ok: false, reasonCode: 'reviewer-workspace-unavailable', reason: '无法定位受审仓库的原生工作区，未创建审查会话；保留待审。' }
    let created
    try { created = await controller.create({ workspaceId: nativeWorkspace.id }) } catch (error) {
      return { ok: false, reasonCode: 'reviewer-create-failed', reason: `创建独立审查会话失败：${errorText(error)}；保留待审。` }
    }
    const sessionId = created?.sessionId
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return { ok: false, reasonCode: 'reviewer-create-failed', reason: '宿主未返回独立审查会话标识；保留待审。' }
    if (typeof controller.rename === 'function') { try { await controller.rename({ sessionId, title: `Hive · 独立审查 · ${execution.issueKey}` }) } catch { /* title is cosmetic */ } }
    const live = liveSessions.get(sessionId)
    const ready = await ensureReviewerReady({ sessionId, live, model })
    if (!ready.ok) return { ok: false, reasonCode: ready.reasonCode, reason: ready.reason, pendingReviewerSessionId: sessionId }
    return { ok: true, reviewer: { sessionId, workspacePath: binding.workspacePath }, created: true, modelSource: model.source }
  }

  async function startEntry(entry) {
    const workKey = entry.workKey
      const executionId = entry.executionId
    return withLock(workKey, async () => {
      const execution = executionStore.getById(executionId)
      if (!execution || execution.issueKey !== workKey.slice('review:'.length)) {
        return { accepted: false, deferred: true, reasonCode: 'execution-unavailable', reason: '待审工作的执行登记不存在；保留待审。' }
      }
      if (!canActInSpace(execution.spaceId)) {
        return { accepted: false, deferred: true, reasonCode: 'hive-paused', reason: 'Hive 或该空间已暂停；保留待审，恢复后接续。' }
      }
      const space = store.getSpace(execution.spaceId)
      const intake = intakeStore.getTakeover({ repoKey: execution.repoKey, number: execution.number })
      if (!space || !intake) return { accepted: false, deferred: true, reasonCode: 'review-context-missing', reason: '受审空间或工单登记缺失；保留待审。' }
      const binding = allSpaceRepos(space).find(repo => repositoryKey(repo) === execution.repoKey)
      if (!binding) return { accepted: false, deferred: true, reasonCode: 'repo-binding-missing', reason: '受审仓库未绑定到该空间；保留待审。' }
      const stageGate = typeof checkStageReady === 'function' ? checkStageReady({ issueKey: execution.issueKey, spaceId: execution.spaceId, stage: 'review' }) : null
      if (stageGate && stageGate.ready === false) {
        return { accepted: false, deferred: true, reasonCode: 'REQUIRED_ACCEPTANCE_PENDING', reason: '当前阶段（审查）存在未满足的必要前置检查或产品失败，保留待审。', detail: { stageReadiness: stageGate } }
      }
      const expectedCommit = entry.candidate?.commit ?? null
      const verification = await inspect(execution)
      if (!verification.ok) {
        return { accepted: false, deferred: true, reasonCode: verification.code ?? 'candidate-unverified', reason: `候选暂不可核验：${verification.reason}；保留待审。` }
      }
      if (expectedCommit !== null && verification.candidate.commit !== expectedCommit) {
        return { accepted: false, deferred: true, reasonCode: 'candidate-changed', reason: `工作树当前提交 ${verification.candidate.commit} 已不是待审候选 ${expectedCommit}；旧候选不会替代新候选，保留待审等待重新核对。` }
      }
      const existing = reviewStore.getByExecution(executionId)
      const successor = existing && afterPass(execution, existing) && (!entry.candidate || entry.candidate.seatId === execution.seats.at(-1).id)
        && await isDescendant(verification.candidate.path, existing.currentCandidate.commit, verification.candidate.commit)
      if (existing && !successor) {
        if (!existing || existing.reviewer?.sessionId === undefined) return { accepted: false, deferred: true, reasonCode: 'existing-review-unresolved', reason: '执行已有审查登记但审查者缺失；保留待审。' }
        if (existing.currentCandidate?.commit !== verification.candidate.commit) {
          return { accepted: true, settle: true, outcome: 'already-reviewed', reviewId: existing.id, reason: '该执行已有审查登记；不开始第二轮。' }
        }
        if (existing.status !== 'in-review') {
          return { accepted: true, settle: true, outcome: 'already-reviewed', reviewId: existing.id, reason: '该执行已有审查结论；不开始第二轮。' }
        }
        // A recorded accepted receipt means the round is active; a new non-probe
        // briefing waits for an idle reviewer. Unknown receipts are only probed.
        const existingRound = existing.currentCandidate.round
        const existingDeliveryId = `hive-review-${existing.id}-${existingRound}-${existing.currentCandidate.commit}`
        const priorBriefing = (existing.briefings ?? []).findLast(item => item.deliveryId === existingDeliveryId)
        if (priorBriefing?.outcome !== 'unknown' && !(await idle(existing.reviewer.sessionId, null))) {
          return { accepted: false, deferred: true, reasonCode: 'reviewer-busy', reason: `既有审查者 ${existing.reviewer.sessionId} 暂不空闲；保留待审，不另开一轮。`, detail: { reviewId: existing.id } }
        }
        let briefing
        try { briefing = await sendBriefing(existing.id, execution.spaceId) } catch (error) {
          return { accepted: false, deferred: true, reasonCode: 'briefing-deferred', reason: `既有审查简报暂未确认：${errorText(error)}；保留待审，不另开一轮。`, detail: { reviewId: existing.id } }
        }
        if (!ACCEPTED_RECEIPT.has(briefing?.outcome)) {
          return { accepted: false, deferred: true, reasonCode: 'briefing-unconfirmed', reason: `既有审查简报回执为 ${briefing?.outcome ?? '未知'}；先核实，不另开一轮。`, detail: { reviewId: existing.id, outcome: briefing?.outcome ?? null } }
        }
        return { accepted: true, reviewId: existing.id, reviewer: { sessionId: existing.reviewer.sessionId }, candidate: { commit: verification.candidate.commit, branch: verification.candidate.branch, changedFiles: verification.candidate.changedFiles }, briefing, reusedExisting: true }
      }
      // A different active review on the same issue must not be duplicated.
      const active = reviewStore.list().find(review => review.issueKey === execution.issueKey && ACTIVE_REVIEW.has(review.status))
      if (active) return { accepted: true, settle: true, outcome: 'issue-already-in-review', reviewId: active.id, reason: '同一工单已在独立审查中；不开始第二轮。' }
      let requirements
      try {
        if (typeof readRequirements !== 'function') throw new Error('缺少原始需求读取入口。')
        requirements = await readRequirements({ space, execution, intake })
      } catch (error) {
        return { accepted: false, deferred: true, reasonCode: 'requirements-unavailable', reason: `原始需求暂不可读取：${errorText(error)}；保留待审。` }
      }
      if (!requirements || typeof requirements.source !== 'string' || requirements.source.trim() === '' || typeof requirements.title !== 'string' || requirements.title.trim() === '' || typeof requirements.body !== 'string' || requirements.body.trim() === '') {
        return { accepted: false, deferred: true, reasonCode: 'requirements-unavailable', reason: '原始需求不完整，不能只凭摘要开审；保留待审。' }
      }
      const selected = await selectOrCreateReviewer({ space, execution, binding, pendingReviewerSessionId: entry.pendingReviewerSessionId ?? null })
      if (!selected.ok) {
        return { accepted: false, deferred: true, reasonCode: selected.reasonCode, reason: selected.reason, ...(selected.pendingReviewerSessionId ? { pendingReviewerSessionId: selected.pendingReviewerSessionId } : {}) }
      }
      let started
      try {
        started = await startIndependentReview({
          space, intake, executionStore, reviewStore, adjudicationStore, sessionController,
          executionId: execution.id, reviewer: selected.reviewer, requirements, resumeBriefing: true,
          ...(exec ? { exec } : {}),
        })
      } catch (error) {
        return { accepted: false, deferred: true, reasonCode: error?.code ?? 'review-start-deferred', reason: `独立审查暂未建立：${errorText(error)}；保留待审。` }
      }
      let briefing
      try { briefing = await sendBriefing(started.record.id, execution.spaceId) } catch (error) {
        return { accepted: false, deferred: true, reasonCode: 'briefing-deferred', reason: `审查已登记但简报暂未确认：${errorText(error)}；保留待审，不另开一轮。`, detail: { reviewId: started.record.id, reviewerSessionId: selected.reviewer.sessionId, createdReviewer: selected.created } }
      }
      if (!ACCEPTED_RECEIPT.has(briefing?.outcome)) {
        return { accepted: false, deferred: true, reasonCode: 'briefing-unconfirmed', reason: `审查简报回执为 ${briefing?.outcome ?? '未知'}；先核实，不另开一轮。`, detail: { reviewId: started.record.id, reviewerSessionId: selected.reviewer.sessionId, outcome: briefing?.outcome ?? null, createdReviewer: selected.created } }
      }
      return { accepted: true, reviewId: started.record.id, reviewer: { sessionId: selected.reviewer.sessionId, created: selected.created, modelSource: selected.modelSource }, candidate: { commit: verification.candidate.commit, branch: verification.candidate.branch, changedFiles: verification.candidate.changedFiles }, requirementsSource: requirements.source, briefing }
    })
  }

  function sendBriefing(reviewId, spaceId) {
    if (typeof deliverBriefing === 'function') return deliverBriefing({ reviewId, spaceId })
    throw new Error('缺少独立审查简报投递入口。')
  }

  async function noteSettled(executionId) {
    const initial = executionStore.getById(executionId)
    if (!initial) return { status: 'ignored', reasonCode: 'execution-not-found' }
    const workKey = workKeyOf(initial.issueKey)
    // Arrival is serialized separately from startEntry so submitting into the pool
    // may synchronously pump the same work key without a self-deadlock.
    return withLock('arrival:' + workKey, async () => {
      const execution = executionStore.getById(executionId)
      if (!execution) return { status: 'ignored', reasonCode: 'execution-not-found' }
      const seat = execution.seats?.at(-1)
      if (seat?.status !== 'released' || typeof seat.releaseReason !== 'string' || !seat.releaseReason.startsWith('settled:')) {
        return { status: 'ignored', reasonCode: 'not-settled-release', issueKey: execution.issueKey }
      }
      const delivery = (execution.deliveries ?? []).find(item => item.id === seat.deliveryId) ?? execution.deliveries?.at(-1)
      if (delivery?.superseded) return { status: 'ignored', reasonCode: 'superseded-round', issueKey: execution.issueKey }
      const prior = reviewStore.getByExecution(executionId)
      if (prior && !afterPass(execution, prior)) return { status: 'already-reviewed', issueKey: execution.issueKey }
      if (reviewStore.list().some(review => review.issueKey === execution.issueKey && ACTIVE_REVIEW.has(review.status))) {
        return { status: 'already-in-review', issueKey: execution.issueKey }
      }
      const verification = await inspect(execution)
      const snapshot = reviewPool.snapshot()
      const activeEntry = snapshot.entries.filter(item => item.workKey === workKey && item.auto === true && ['queued', 'starting', 'running'].includes(item.status)).at(-1) ?? null
      if (!verification.ok) {
        // The seat settled, but the candidate is not verifiable yet (dirty
        // worktree, wrong branch, unreadable lineage). This is durable pending
        // work with a concrete reason, never a failed or silently ignored round.
        const reasonCode = verification.code ?? 'CANDIDATE_UNVERIFIED'
        const reason = `候选暂不可核验：${verification.reason}；保留待审，清理或恢复后自动接续。`
        if (activeEntry) {
          if (activeEntry.status !== 'queued') return { status: 'already-running', issueKey: execution.issueKey, workKey, candidate: activeEntry.candidate ?? null }
          const marked = typeof reviewPool.deferQueued === 'function'
            ? reviewPool.deferQueued({ workKey, reasonCode, reason, detail: { seatId: seat.id, releasedAt: seat.releasedAt ?? null } })
            : { entry: activeEntry }
          return { status: 'queued', deferred: true, issueKey: execution.issueKey, workKey, reasonCode, reason, entry: marked.entry ?? activeEntry }
        }
        const submitted = await reviewPool.submit({
          workKey, kind: 'initial-review', spaceId: execution.spaceId, auto: true,
          executionId: execution.id, candidate: null,
        })
        const entry = submitted.entry
        return {
          status: 'queued', deferred: entry.deferred === true, issueKey: execution.issueKey, workKey,
          reasonCode: entry.deferReasonCode ?? reasonCode, reason: entry.deferReason ?? reason,
          entry, started: submitted.started ?? [],
        }
      }
      if (prior && !await isDescendant(verification.candidate.path, prior.currentCandidate.commit, verification.candidate.commit)) {
        return { status: 'already-reviewed', issueKey: execution.issueKey }
      }
      const candidate = { commit: verification.candidate.commit, branch: verification.candidate.branch, baseCommit: execution.baseCommit, seatId: seat.id, releasedAt: seat.releasedAt ?? null }
      const fields = {
        workKey, kind: 'initial-review', spaceId: execution.spaceId, auto: true,
        executionId: execution.id, candidate,
      }
      if (activeEntry) {
        if (activeEntry.status !== 'queued') return { status: 'already-running', issueKey: execution.issueKey, workKey, candidate: activeEntry.candidate ?? null }
        const queuedCommit = activeEntry.candidate?.commit ?? null
        if (queuedCommit === candidate.commit) return { status: 'duplicate', issueKey: execution.issueKey, workKey, candidateCommit: candidate.commit }
        // Only a verified descendant may replace queued pending work. An older
        // or unrelated commit can never displace the newer queued candidate.
        const newer = queuedCommit === null || await isDescendant(verification.candidate.path, queuedCommit, candidate.commit)
        if (!newer) return { status: 'stale-candidate', issueKey: execution.issueKey, workKey, queuedCandidate: queuedCommit, candidateCommit: candidate.commit, reason: '到达的候选不是当前待审候选的后继；旧候选不能替换新候选。' }
        const replaced = typeof reviewPool.replaceQueued === 'function'
          ? await reviewPool.replaceQueued(fields)
          : await reviewPool.submit(fields)
        return { status: replaced.replaced ? 'replaced' : 'duplicate', issueKey: execution.issueKey, workKey, candidateCommit: candidate.commit, started: replaced.started ?? [], entry: replaced.entry }
      }
      const submitted = await reviewPool.submit(fields)
      return { status: 'queued', issueKey: execution.issueKey, workKey, candidateCommit: candidate.commit, entry: submitted.entry, started: submitted.started ?? [] }
    })
  }

  async function retryPending(spaceId = null) {
    if (typeof reviewPool.retryDeferred === 'function') reviewPool.retryDeferred({ autoOnly: true, spaceId })
    const result = await reviewPool.tick({ autoOnly: true })
    return { ok: true, started: result.started ?? [] }
  }

  async function resumePending(spaceId = null) {
    // A start intent persisted before its receipt is ambiguous. Put only those
    // auto entries back into the same queued work key; startEntry then checks
    // reviewStore and probes/proceeds without opening another round.
    const snapshot = reviewPool.snapshot()
    const requeued = []
    for (const entry of snapshot.entries) {
      if (entry.auto !== true) continue
      if (spaceId !== null && entry.spaceId !== spaceId) continue
      if (!['starting', 'running'].includes(entry.status)) continue
      const receipt = entry.startReceipt
      if (entry.starting !== true && receipt?.accepted === true && ACCEPTED_RECEIPT.has(receipt?.briefing?.outcome)) continue
      if (typeof reviewPool.requeueAuto === 'function' && reviewPool.requeueAuto(entry.workKey)) requeued.push(entry.workKey)
    }
    // Restore one controlled attempt for deferred auto entries, respecting pause
    // through canStart; this never touches manual pool work.
    if (typeof reviewPool.retryDeferred === 'function') reviewPool.retryDeferred({ autoOnly: true, spaceId })
    let started = []
    try { started = (await reviewPool.tick({ autoOnly: true }))?.started ?? [] } catch (error) {
      logger?.warn?.('dsh-ghost-hive: auto review resume pending: ' + errorText(error))
    }
    return { ok: true, requeued, started }
  }

  // noteSettled takes this per-issue lock synchronously, before Git inspection.
  // An unverified candidate must not permanently hold the ordinary resume lane.
  function hasPendingCandidate(execution, head) {
    const workKey = workKeyOf(execution.issueKey)
    if (locks.has('arrival:' + workKey)) return true
    return reviewPool.snapshot().entries.some(entry => entry.executionId === execution.id && entry.workKey === workKey
      && entry.auto === true && ['queued', 'starting', 'running'].includes(entry.status)
      && entry.candidate?.commit && entry.candidate.commit === head)
  }

  return { noteSettled, hasPendingCandidate, startEntry, retryPending, resumePending, selectOrCreateReviewer }
}
