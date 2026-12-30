import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { StandaloneError, isBusinessRepo, validateStandaloneReviewSnapshot } from './model.js'

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function workspaceMember(workspaceRegistry, repo, sessionId) {
  if (typeof workspaceRegistry?.get !== 'function') return false
  const workspace = workspaceRegistry.get(repo.workspaceId)
  return Boolean(workspace && Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId))
}

function recipientFor({ audience, sessionId, reason = null, workspaceRegistry, repo }) {
  if (!nonEmpty(sessionId)) return { audience, sessionId: null, eligible: false, reason: reason ?? '会话未登记' }
  if (!workspaceMember(workspaceRegistry, repo, sessionId)) {
    return { audience, sessionId, eligible: false, reason: '会话已不属于该业务仓的绑定工作区' }
  }
  return { audience, sessionId, eligible: true, reason: null }
}

/** Resolve current recipients from the bound business repo; stale snapshots never receive results. */
export function resolveStandaloneResultRecipients({ listSpaces, workspaceRegistry, record }) {
  const snapshot = validateStandaloneReviewSnapshot(record?.standalone, { repoKey: record?.repoKey })
  const space = listSpaces().find(item => item.id === record.spaceId)
  if (!space) throw new StandaloneError('SPACE_NOT_FOUND', `独立单所属空间不存在：${record.spaceId}`)
  const repo = allSpaceRepos(space).find(item => repositoryKey(item) === record.repoKey) ?? null
  if (!repo || !isBusinessRepo(space, repo)) {
    throw new StandaloneError('NOT_BUSINESS_REPO', '审查结果对应的仓库不是该空间已绑定的业务仓，拒绝回传。')
  }
  if (snapshot.repoKey !== record.repoKey) {
    throw new StandaloneError('STANDALONE_BINDING_INVALID', '独立单快照与审查记录仓库不一致，拒绝回传。')
  }
  if (repo.owner?.id !== snapshot.ownerId) {
    throw new StandaloneError('OWNER_IDENTITY_CHANGED', '业务仓负责人身份与独立单审查快照不一致，需重新核实归属后再回传。')
  }
  const owner = recipientFor({
    audience: 'repo-owner',
    sessionId: repo.owner?.sessionId,
    reason: repo.owner?.sessionId ? null : '业务仓负责人暂无原生会话',
    workspaceRegistry,
    repo,
  })
  const recipients = [owner]
  const final = record.status === 'passed' || record.status === 'adjudication-required'
  const initiatedBy = snapshot.initiatedBy
  if (final && initiatedBy.kind === 'space-manager' && space.managerSessionId && space.coordinationRepo) {
    recipients.push(recipientFor({ audience: 'origin-initiator', sessionId: space.managerSessionId, workspaceRegistry, repo: space.coordinationRepo }))
  }
  if (final && initiatedBy.kind === 'ordinary-main' && initiatedBy.sessionId !== owner.sessionId) {
    recipients.push(recipientFor({ audience: 'origin-initiator', sessionId: initiatedBy.sessionId, workspaceRegistry, repo }))
  }
  return { space, repo, ownerId: repo.owner?.id ?? null, ownerSessionId: repo.owner?.sessionId ?? null, recipients }
}

export function buildStandaloneOwnerHandoffInstruction({ record, ownerId, ownerSessionId }) {
  if (!record?.standalone) throw new StandaloneError('NOT_STANDALONE', '只有业务仓独立单才移交给本仓负责人。')
  validateStandaloneReviewSnapshot(record.standalone, { repoKey: record.repoKey })
  const standalone = record.standalone
  if (!nonEmpty(ownerId) || ownerId !== standalone.ownerId) throw new StandaloneError('OWNER_IDENTITY_CHANGED', '移交对象不是该业务仓负责人。')
  if (!nonEmpty(ownerSessionId)) throw new StandaloneError('OWNER_SESSION_UNAVAILABLE', '业务仓负责人尚无原生会话，不能移交。')
  const issueKey = record.issueKey ?? (record.repoKey + '#' + record.number)
  const header = {
    issueKey,
    repoKey: record.repoKey,
    spaceId: record.spaceId,
    ownerId: standalone.ownerId,
    ownerSessionId,
    initiatedBy: standalone.initiatedBy.kind,
    initiatorSessionId: standalone.initiatedBy.sessionId,
    managerRole: 'repo-owner',
    coordinationManagerReplaced: false,
  }
  return [
    '[HIVE-STANDALONE-OWNER-HANDOFF] ' + JSON.stringify(header),
    '业务仓独立单 ' + issueKey + ' 已接管：' + (standalone.initiatedBy.kind === 'repo-owner' ? '业务仓负责人直接交办' : standalone.initiatedBy.kind === 'space-manager' ? '项目主管交办' : '普通原生主会话交办（原发起人 ' + standalone.initiatedBy.sessionId + '）') + '。',
    '本单由本仓负责人 ' + ownerId + '（原生会话 ' + ownerSessionId + '）负责管理：安排本仓执行、独立审查和交付回传，不创建或替换协调主单，不接替空间主管，也不授予任何其他仓库的操作权。',
    ...(record.queue?.after ? [`前置工单 ${record.queue.after} 须成功交付并通过独立审查。等待调度解锁，不得提前开工。`] : []),
    '后续独立审查结果会回到本仓负责人；普通主会话发起的最终结果同时回传给原发起人，原发起人不取得管理权。审查通过不等于批准合入，仍需仓库规则与用户对固定候选的明确批准。',
  ].join('\n')
}
export function buildStandaloneResultInstruction({ record, round, audience, final, ownerId, ownerSessionId }) {
  const verdict = round.verdict
  const passed = verdict === 'pass'
  const statusLabel = record.status === 'passed'
    ? '审查通过'
    : record.status === 'adjudication-required'
      ? '审查循环停止，等待独立裁定'
      : '审查未通过，等待原执行者修复'
  const header = {
    reviewId: record.id,
    issueKey: record.issueKey,
    round: round.round,
    verdict,
    status: record.status,
    candidateCommit: round.candidateCommit,
    audience,
    final: Boolean(final),
    managerRole: 'repo-owner',
    ownerId,
    mergeAuthorized: false,
  }
  const lines = [
    `[HIVE-STANDALONE-RESULT] ${JSON.stringify(header)}`,
    audience === 'repo-owner'
      ? `业务仓独立单 ${record.issueKey} 的独立审查结果回到本仓负责人（${ownerId}）。`
      : `业务仓独立单 ${record.issueKey} 的最终审查结果回传原发起人；本单始终由本仓负责人（${ownerId}）负责管理。`,
    `审查登记 ${record.id} · 第 ${round.round} 轮 · 结论 ${statusLabel}（${verdict}）· 固定候选 ${round.candidateCommit}。`,
    `审查者会话 ${record.reviewer.sessionId} 独立于原执行会话 ${record.executorSessionId}；本次结果只回传，不改变工单归属、不接替空间主管，也不授予其他仓库操作权。`,
  ]
  if (final && record.status === 'adjudication-required') {
    lines.push('含初审连续三次正式不通过（初审及两轮修复复审），循环已停止；请由本仓负责人按独立裁定流程处理，不自动重开或放行。')
  } else if (passed) {
    lines.push('审查通过只放行交付；合入仍须仓库规则与用户针对该固定候选的明确批准。后续交付由本仓负责人管理。')
  } else {
    lines.push('未通过的发现保留在审查登记中，由本仓负责人安排原执行者修复并复审；不在本消息中自动送修。')
  }
  if (round.findings.length > 0) {
    lines.push(`本轮发现 ${round.findings.length} 项：`)
    for (const [index, finding] of round.findings.slice(0, 5).entries()) {
      lines.push(`${index + 1}. [${finding.category}] ${finding.summary}${finding.location ? '（' + finding.location + '）' : ''}`)
    }
    if (round.findings.length > 5) lines.push(`其余 ${round.findings.length - 5} 项见审查登记 ${record.id}。`)
  }
  if (round.tests.length > 0) {
    const native = round.tests.map(entry => `${entry.command} → ${entry.exitCode}`).join('；')
    lines.push(`原生测试证据：${native}`)
  }
  if (audience === 'origin-initiator') lines.push(`原发起人如需后续处理，请联系本仓负责人${ownerSessionId ? '（' + ownerSessionId + '）' : ''}。`)
  return lines.join('\n')
}

function normalizedReceipt({ record, round, audience, recipient, outcome, detail, deliveryId, key, final, instruction }) {
  return {
    version: 1,
    deliveryId,
    key,
    audience,
    sessionId: recipient.sessionId,
    outcome,
    detail: detail ?? null,
    round: round.round,
    final: Boolean(final),
    verdict: round.verdict,
    at: new Date().toISOString(),
    instruction,
  }
}

/**
 * Persist and deliver one completed review round to the standalone business repo
 * owner, and the terminal outcome to a distinct ordinary initiator. Stable native
 * request keys make retries idempotent; a missing/stale recipient is recorded as
 * unavailable and never faked. Passing never grants merge authority.
 */
export async function routeStandaloneReviewResult({ reviewStore, listSpaces, workspaceRegistry, reviewId, deliver }) {
  const record = reviewStore.getById(reviewId)
  if (!record) throw new StandaloneError('REVIEW_NOT_FOUND', `审查登记不存在：${reviewId}`)
  if (!record.standalone) return { standalone: false, reviewId, deliveries: [], pending: false }
  const round = record.rounds.at(-1)
  if (!round || record.status === 'in-review') {
    return { standalone: true, reviewId, issueKey: record.issueKey, status: record.status, pending: true, deliveries: [], reason: '本轮审查尚无结论，未回传结果。' }
  }
  const { recipients, ownerId, ownerSessionId } = resolveStandaloneResultRecipients({ listSpaces, workspaceRegistry, record })
  const final = record.status === 'passed' || record.status === 'adjudication-required'
  const deliveries = []
  for (const recipient of recipients) {
    const key = recipient.audience === 'repo-owner' ? `round-${round.round}` : `final-${record.status}`
    const deliveryId = recipient.audience === 'repo-owner'
      ? `hive-standalone-${record.id}-round-${round.round}-owner`
      : `hive-standalone-${record.id}-final-${record.status}-origin`
    const prior = (record.resultDeliveries ?? []).find(item => item.deliveryId === deliveryId) ?? null
    if (prior && (prior.outcome === 'accepted' || prior.outcome === 'observed')) {
      deliveries.push(prior)
      continue
    }
    if (!recipient.eligible) {
      if (prior?.outcome === 'unavailable' && prior.sessionId === recipient.sessionId) {
        deliveries.push(prior)
        continue
      }
      const unavailable = reviewStore.recordResultDelivery(reviewId, {
        deliveryId,
        key,
        audience: recipient.audience,
        sessionId: recipient.sessionId ?? 'unavailable',
        outcome: 'unavailable',
        detail: recipient.reason,
        round: round.round,
        final: recipient.audience === 'origin-initiator' ? true : final,
        verdict: round.verdict,
      })
      deliveries.push(unavailable)
      continue
    }
    if (typeof deliver !== 'function') throw new StandaloneError('DELIVER_REQUIRED', '缺少把独立审查结果回传到原生会话的投递入口。')
    const instruction = buildStandaloneResultInstruction({ record, round, audience: recipient.audience, final: recipient.audience === 'origin-initiator' ? true : final, ownerId, ownerSessionId })
    const priorOutcome = prior?.outcome ?? null
    // Persist the in-flight attempt before the external write; the stable key is reused on retry.
    reviewStore.recordResultDelivery(reviewId, normalizedReceipt({ record, round, audience: recipient.audience, recipient, outcome: 'unknown', detail: '已登记投递，等待宿主回执。', deliveryId, key, final: recipient.audience === 'origin-initiator' ? true : final, instruction }))
    let receipt
    try {
      receipt = await deliver({ sessionId: recipient.sessionId, deliveryId, instruction, audience: recipient.audience, previousOutcome: priorOutcome, spaceId: record.spaceId, reviewId: record.id, issueKey: record.issueKey })
    } catch (error) {
      const failed = reviewStore.recordResultDelivery(reviewId, normalizedReceipt({ record, round, audience: recipient.audience, recipient, outcome: 'error', detail: String(error?.message ?? error).slice(0, 1000), deliveryId, key, final: recipient.audience === 'origin-initiator' ? true : final, instruction }))
      deliveries.push(failed)
      continue
    }
    if (!receipt || receipt.sessionId !== recipient.sessionId) {
      const rejected = reviewStore.recordResultDelivery(reviewId, normalizedReceipt({ record, round, audience: recipient.audience, recipient, outcome: 'rejected', detail: `回执归属不符：期望 ${recipient.sessionId}，实际 ${receipt?.sessionId ?? '未知'}`, deliveryId, key, final: recipient.audience === 'origin-initiator' ? true : final, instruction }))
      deliveries.push(rejected)
      continue
    }
    const outcome = ['accepted', 'observed', 'rejected', 'unknown', 'error'].includes(receipt.outcome) ? receipt.outcome : 'unknown'
    const stored = reviewStore.recordResultDelivery(reviewId, normalizedReceipt({ record, round, audience: recipient.audience, recipient, outcome, detail: typeof receipt.detail === 'string' ? receipt.detail.slice(0, 1000) : null, deliveryId, key, final: recipient.audience === 'origin-initiator' ? true : final, instruction }))
    deliveries.push(stored)
  }
  return {
    standalone: true,
    reviewId,
    issueKey: record.issueKey,
    status: record.status,
    round: round.round,
    verdict: round.verdict,
    final,
    ownerId,
    ownerSessionId,
    deliveries,
  }
}
