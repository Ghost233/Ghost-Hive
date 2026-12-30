import crypto from 'node:crypto'
import { parseWorkReference } from '../github-issue.js'
import { executeRecordWork } from '../work-record/index.js'
import { sanitizeEvidenceUrl } from '../work-record/sanitize.js'
import { assertReviewerIndependent } from '../review.js'
import { assertIndependentParticipant } from './independence.js'
import { contestingParties } from '../adjudicate.js'
import { REVIEW_AXES } from '../review-store.js'

const CONCLUSION_LABELS = {
  misjudged: '误审（misjudged）',
  'missed-fix': '漏修（missed-fix）',
  infeasible: '方案不可行（infeasible）',
  ambiguous: '需求歧义（ambiguous）',
  'resource-wait': '资源不足等待（resource-wait）',
  undecidable: '无法裁定（undecidable）',
}

const DEFAULT_ARBITER_NEXT_STEPS = {
  misjudged: ['误审结论已留档（不等于放行）；无新证据不得重复阻塞已撤销意见，由仓库负责人或用户决定后续审查与交付安排。'],
  'missed-fix': ['已退回原执行者按确认的漏修项修复并提交新候选复审。'],
  infeasible: ['已交仓库负责人处置方案不可行事项。'],
  ambiguous: ['已交主管协调用户澄清需求歧义。'],
  'resource-wait': ['当前因资源不足进入等待，不强行推进或重复阻塞；资源就绪后再恢复核对。'],
  undecidable: ['审查保持停止，等待用户人工决定。'],
}

const WORK_RECORD_OPTION_KEYS = [
  'listSpaces', 'workspaceRegistry', 'intakeStore', 'executionStore',
  'reviewStore', 'adjudicateStore', 'jointSource', 'workStore',
  'policy', 'workRecordUnavailableAfterMs', 'exec', 'env',
  'ghPath', 'originUrl', 'signal', 'agent',
]

function clip(text, limit = 300) {
  const value = String(text ?? '').trim()
  return value.length <= limit ? value : value.slice(0, limit - 1) + '…'
}

// Generic long-hex redaction in sanitizeRecordText strips bare 40-char SHAs inside prose.
// Use 12-char short SHAs in summary/result prose; full SHAs stay in version.commit and /commit/<sha> URLs.
function shortSha(commit) {
  return typeof commit === 'string' && /^[0-9a-f]{7,64}$/i.test(commit) ? commit.toLowerCase().slice(0, 12) : '未知'
}

function stringItems(value, limit = 12, maxLen = 400) {
  if (value === undefined || value === null) return []
  const list = Array.isArray(value) ? value : [value]
  const out = []
  for (const raw of list) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    out.push(clip(trimmed, maxLen))
    if (out.length >= limit) break
  }
  return out
}

function safeRecordId(raw) {
  const clean = String(raw ?? '').replace(/[^A-Za-z0-9._-]/g, '-')
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(clean)) return clean
  return 'rec-' + crypto.createHash('sha256').update(String(raw ?? '')).digest('hex').slice(0, 24)
}

function requirementsDigest(requirements) {
  if (!requirements || typeof requirements !== 'object') return null
  return crypto.createHash('sha256').update(JSON.stringify({
    source: requirements.source ?? '',
    title: requirements.title ?? '',
    body: requirements.body ?? '',
  })).digest('hex').slice(0, 16)
}

function reviewExecutorParties(review) {
  const parties = []
  const add = (sessionId, label) => {
    if (typeof sessionId === 'string' && sessionId !== '') parties.push({ sessionId, label })
  }
  add(review?.executorSessionId, '历任开发者')
  add(review?.activeExecutorSessionId, '现任开发者')
  for (const transfer of review?.executorTransfers ?? []) {
    add(transfer?.fromSessionId, '历任开发者')
    add(transfer?.toSessionId, '历任开发者')
  }
  add(review?.currentCandidate?.ownerSessionId, '当前候选执行者')
  return parties
}

function findExecution(executionStore, review, execution) {
  if (execution && typeof execution === 'object') return execution
  if (!executionStore) return null
  if (review?.executionId && typeof executionStore.getById === 'function') {
    const found = executionStore.getById(review.executionId)
    if (found) return found
  }
  if (typeof executionStore.getByIssue === 'function' && review?.repoKey && Number.isSafeInteger(review?.number)) {
    return executionStore.getByIssue(review.repoKey, review.number) ?? null
  }
  return null
}

function collectEvidence({ ref, commit, requirements, priorRecords, prRecord, execRecords, extraEvidence = [] }) {
  const seen = new Set()
  const items = []
  const add = (label, rawUrl) => {
    const url = sanitizeEvidenceUrl(rawUrl)
    if (!url || seen.has(url) || items.length >= 20) return
    seen.add(url)
    items.push({ label: clip(label, 120) || '公开依据', url })
  }
  if (typeof commit === 'string' && /^[0-9a-f]{7,64}$/i.test(commit)) {
    add('受验候选提交', `https://${ref.host}/${ref.owner}/${ref.repo}/commit/${commit.toLowerCase()}`)
  }
  if (prRecord?.pr?.url) add(prRecord.pr.number ? `关联 PR #${prRecord.pr.number}` : '关联 PR', prRecord.pr.url)
  for (const rec of priorRecords) {
    const priorSha = rec?.source?.binding?.candidateCommit
    if (typeof priorSha === 'string' && /^[0-9a-f]{7,64}$/i.test(priorSha)) {
      add(`前轮受验候选（第 ${rec.source?.binding?.round ?? '?'} 轮）`, `https://${ref.host}/${ref.owner}/${ref.repo}/commit/${priorSha.toLowerCase()}`)
    }
  }
  for (const rec of execRecords) {
    if (rec?.receipt?.url) add(`关联执行成果（${rec.workKey}）`, rec.receipt.url)
  }
  if (requirements?.source) add('原始需求', requirements.source)
  for (const entry of extraEvidence) {
    if (entry && typeof entry === 'object' && entry.url) add(entry.label ?? '补充证据', entry.url)
  }
  add('所属工单', `https://${ref.host}/${ref.owner}/${ref.repo}/issues/${ref.number}`)
  return items
}

function collectContext({ ref, review, commit, workStore, executionPrStore, planChanges, linkedOutcomes }) {
  const records = typeof workStore?.list === 'function' ? workStore.list({ issueKey: ref.key, spaceId: review.spaceId }) : []
  const priorRecords = records.filter(item => item?.role === 'reviewer' && item?.source?.binding?.reviewId === review.id)
  const execRecords = records.filter(item => item?.node === 'execution' && item?.status === 'verified' && (!commit || item?.version?.commit === commit))
  const planRecords = records.filter(item => item?.node === 'allocation' || item?.kind === 'decision')
  const prRecord = typeof executionPrStore?.findByExecutionCandidate === 'function' && review.executionId && commit
    ? executionPrStore.findByExecutionCandidate(review.executionId, commit) ?? null
    : null

  const plans = [...stringItems(planChanges, 6, 300)]
  for (const change of review.manualChanges ?? []) {
    const label = [change?.id, change?.kind, change?.note ?? change?.summary].filter(Boolean).join(' · ')
    if (label) plans.push(clip(label, 300))
  }
  for (const rec of planRecords.slice(-3)) {
    plans.push(`${rec.workKey}（${rec.title}${rec.receipt?.url ? ' · ' + rec.receipt.url : ''}）`)
  }

  const outcomes = [...stringItems(linkedOutcomes, 6, 300)]
  if (prRecord?.pr?.url) outcomes.push(`PR ${prRecord.pr.number ? '#' + prRecord.pr.number : ''}（${prRecord.status ?? '已登记'}）· ${prRecord.pr.url}`)
  for (const rec of execRecords.slice(-3)) {
    outcomes.push(`执行记录 ${rec.workKey}${rec.version?.commit ? ' · ' + shortSha(rec.version.commit) : ''}${rec.receipt?.url ? ' · ' + rec.receipt.url : ''}`)
  }
  if (review.executionId && outcomes.length === 0) outcomes.push(`执行登记 ${review.executionId}`)

  return { priorRecords, execRecords, prRecord, plans, outcomes }
}

function recordEnvelope({ ready = false, status, verified = false, wrote = false, reused = false, workKey = null, url = null, role, review, round = null, adjudicationId = null, conclusion = null, previousRound = null, independenceChecked = false, errorCode = null, gap = null, record = null }) {
  return {
    ready, status, verified, wrote, reused, workKey, url, role, node: 'review',
    reviewId: review?.id ?? null, round: round?.round ?? null, verdict: round?.verdict ?? null,
    adjudicationId, conclusion, previousRound, independenceChecked, errorCode, gap, record,
  }
}

function failureEnvelope(status, error, meta) {
  const code = String(error?.code ?? meta.fallbackCode)
  const message = clip(error?.message ?? error, 500)
  return recordEnvelope({ ...meta, status, errorCode: code, gap: { code, message } })
}

async function dispatchRecord(options, payload, meta) {
  const base = {}
  for (const key of WORK_RECORD_OPTION_KEYS) base[key] = options[key]
  try {
    const recorded = await executeRecordWork({ ...base, ...payload })
    const saved = recorded?.record ?? null
    const verified = recorded?.verified === true && recorded?.status === 'verified'
    return recordEnvelope({
      ...meta,
      ready: verified,
      status: recorded?.status ?? 'unverified',
      verified,
      wrote: recorded?.wrote === true,
      reused: recorded?.reused === true,
      workKey: recorded?.workKey ?? saved?.workKey ?? null,
      url: saved?.receipt?.url ?? null,
      independenceChecked: true,
      errorCode: verified ? null : (recorded?.gap?.code ?? null),
      gap: recorded?.gap ?? null,
      record: saved,
    })
  } catch (error) {
    return failureEnvelope('failed', error, { ...meta, independenceChecked: true, fallbackCode: 'REVIEW_RECORD_FAILED' })
  }
}

function formatRequirementsBlock(requirements) {
  if (!requirements) return '需求：未登记原始需求'
  const digest = requirementsDigest(requirements)
  return `需求：${clip(requirements.title, 160)}（来源：${clip(requirements.source, 200)}${digest ? ' · 摘要哈希 ' + digest : ''}）`
}

function formatUncovered(uncovered) {
  const items = stringItems(uncovered, 8, 300)
  return items.length > 0 ? items.map(item => '- ' + item).join('\n') : '- 未声明额外未覆盖项（仅覆盖所列受验候选与证据）'
}

function latestRoundRecord(priorRecords, roundNumber) {
  const matches = priorRecords.filter(item => item?.source?.binding?.round === roundNumber)
  const formal = matches.filter(item => item?.kind === 'review')
  const pool = formal.length > 0 ? formal : matches
  return pool.findLast(item => item?.status === 'verified') ?? pool.at(-1) ?? null
}

/** Publish one immutable, independently verified review round comment (pass or fail) to the Issue. */
export async function publishReviewRoundRecord(options) {
  const { review, round, sessionController, executionStore, workStore, executionPrStore } = options
  const meta = { role: 'reviewer', review, round }
  if (!review || !round) return failureEnvelope('blocked', { code: 'INVALID_REVIEW_ROUND', message: '缺少审查登记或轮次信息，未写入工单评论。' }, { ...meta, fallbackCode: 'INVALID_REVIEW_ROUND' })
  const execution = findExecution(executionStore, review, options.execution)
  if (!execution) return failureEnvelope('blocked', { code: 'INDEPENDENCE_UNVERIFIED', message: '缺少执行登记，无法核实审查者独立性（#195/#219），未写入工单评论。' }, { ...meta, fallbackCode: 'INDEPENDENCE_UNVERIFIED' })
  try {
    await assertReviewerIndependent({
      sessionController, execution, reviewer: { sessionId: round.reviewerSessionId }, extraParties: reviewExecutorParties(review),
    })
  } catch (error) {
    return failureEnvelope('blocked', error, { ...meta, fallbackCode: 'REVIEWER_NOT_INDEPENDENT' })
  }

  let ref
  try { ref = parseWorkReference(review.issueKey ?? `${review.repoKey}#${review.number}`) }
  catch (error) { return failureEnvelope('failed', error, { ...meta, independenceChecked: true, fallbackCode: 'REVIEW_RECORD_FAILED' }) }

  const ctx = collectContext({ ref, review, commit: round.candidateCommit, workStore, executionPrStore, planChanges: options.planChanges, linkedOutcomes: options.linkedOutcomes })
  const prevRoundObj = round.round > 1 ? (review.rounds ?? []).find(item => item?.round === round.round - 1) ?? null : null
  const prevRecord = prevRoundObj ? latestRoundRecord(ctx.priorRecords, prevRoundObj.round) : null
  const previousRound = prevRoundObj ? {
    round: prevRoundObj.round,
    candidateCommit: prevRoundObj.candidateCommit ?? null,
    verdict: prevRoundObj.verdict ?? null,
    workKey: prevRecord?.workKey ?? null,
    url: prevRecord?.receipt?.url ?? null,
    findingIds: (prevRoundObj.findings ?? []).map(item => item?.id).filter(Boolean),
  } : null

  const verdictLabel = round.verdict === 'pass' ? '通过' : '未通过'
  const roundLabel = round.round === 1 ? '初审' : '复审'
  const scopeItems = stringItems(options.scope, 10, 300)
  const scopeLine = scopeItems.length > 0
    ? scopeItems.join('；')
    : `基线 ${shortSha(review.baseCommit)}..候选 ${shortSha(round.candidateCommit)}（${(round.changedFiles ?? []).length} 个变更文件；六轴检查）`

  const lines = [
    `轮次：第 ${round.round} 轮（${roundLabel}） · 结论：${verdictLabel} · 审查登记：${review.id}`,
    `实际候选：${shortSha(round.candidateCommit)}（分支 ${review.branch ?? '未知'} · 基线 ${shortSha(review.baseCommit)}）`,
    '独立性核验：已通过宿主血缘核验（#195/#219）；前轮评论原样保留，本条为独立追加。',
    formatRequirementsBlock(review.requirements),
    `计划变更：${ctx.plans.length > 0 ? ctx.plans.join('；') : '无已记录计划变更（不改计划评论及其注册）'}`,
    `关联成果：${ctx.outcomes.length > 0 ? ctx.outcomes.join('；') : '未登记额外关联成果'}`,
    `审查范围：${scopeLine}`,
  ]
  if (previousRound) {
    const prevFindings = previousRound.findingIds.length > 0 ? ` · 前轮问题 ${previousRound.findingIds.join('、')}` : ''
    const prevRef = [previousRound.workKey, previousRound.url].filter(Boolean).join(' · ')
    lines.push(`前轮审查：第 ${previousRound.round} 轮（${previousRound.verdict === 'pass' ? '通过' : '未通过'} · 候选 ${shortSha(previousRound.candidateCommit)}${prevFindings}${prevRef ? ' · ' + prevRef : ''}）`)
  }
  if (options.basis && String(options.basis).trim()) lines.push(`综合依据：${clip(options.basis, 1600)}`)
  const axisEntries = REVIEW_AXES.filter(key => round.axes?.[key]).map(key => `${key}=${round.axes[key].checked ? '已核' : '未核'}(${clip(round.axes[key].evidence, 120)})`)
  if (axisEntries.length > 0) lines.push(`六轴依据：${axisEntries.join('；')}`)
  if ((round.findings ?? []).length > 0) {
    lines.push('发现项：')
    for (const f of round.findings.slice(0, 12)) {
      const priorSuffix = f.priorFindingId ? ` · 关联前轮 ${clip(f.priorFindingId, 80)}` : ''
      const newEvidenceSuffix = f.newEvidence ? ` · 新证据：${clip(f.newEvidence, 240)}` : ''
      lines.push(`- [${f.id ?? 'F'}] ${f.category ?? 'other'}：${clip(f.summary, 240)}${f.location ? '（' + f.location + '）' : ''}${priorSuffix} — ${clip(f.evidence, 240)}${newEvidenceSuffix}`)
    }
  } else {
    lines.push('发现项：无阻塞发现。')
  }
  lines.push('未覆盖项：', formatUncovered(options.uncovered))
  lines.push(round.verdict === 'pass'
    ? '权限声明：本结论仅记录审查通过，不构成合入授权（mergeAuthorized=false）；仍需仓库规则与固定候选批准。'
    : '权限声明：本结论不放行结果、不授权合入（mergeAuthorized=false）。')

  const verification = (round.tests ?? []).map(entry => ({
    command: entry.command,
    exitCode: entry.exitCode,
    passed: entry.exitCode === 0,
    result: `${entry.summary ? clip(entry.summary, 200) + ' · ' : ''}候选 ${shortSha(entry.native?.head ?? round.candidateCommit)}（原生事件 #${entry.native?.seq ?? '?'}）`,
  }))
  const defaultNextSteps = round.verdict === 'pass'
    ? ['审查通过；仍需仓库规则与固定候选批准后方可合入。']
    : (review.status === 'adjudication-required'
      ? ['已达轮次上限，等待独立只读仲裁接手。']
      : ['退回原执行者按发现项修复并提交新候选复审。'])
  const nextSteps = stringItems(options.nextSteps, 8, 300)
  const evidence = collectEvidence({
    ref, commit: round.candidateCommit, requirements: review.requirements,
    priorRecords: prevRecord ? [prevRecord] : [], prRecord: ctx.prRecord, execRecords: ctx.execRecords,
    extraEvidence: options.evidence,
  })

  return dispatchRecord(options, {
    reference: ref.key,
    role: 'reviewer',
    kind: 'review',
    node: 'review',
    reviewId: review.id,
    round: round.round,
    recordId: safeRecordId(`review-${review.id}-r${round.round}`),
    title: `第 ${round.round} 轮${roundLabel}（${verdictLabel}） · 候选 ${shortSha(round.candidateCommit)}`,
    summary: lines.join('\n').slice(0, 7900),
    version: { branch: review.branch ?? undefined, commit: round.candidateCommit, label: `第 ${round.round} 轮 · ${verdictLabel}` },
    verification,
    evidence,
    nextSteps: nextSteps.length > 0 ? nextSteps : defaultNextSteps,
    blockers: round.verdict === 'fail' ? (round.findings ?? []).slice(0, 10).map(f => `[${f.id ?? 'F'}] ${clip(f.summary, 200)}`) : [],
  }, { ...meta, previousRound })
}

/** Publish one immutable, independently verified adjudication comment preserving all prior review comments verbatim. */
export async function publishAdjudicationRecord(options) {
  const { adjudication, review, sessionController, executionStore, reviewStore, workStore, executionPrStore } = options
  const meta = { role: 'arbiter', review, adjudicationId: adjudication?.id ?? null, conclusion: adjudication?.conclusion ?? null }
  if (!adjudication || !review) return failureEnvelope('blocked', { code: 'INVALID_ADJUDICATION', message: '缺少仲裁登记或审查登记，未写入工单评论。' }, { ...meta, fallbackCode: 'INVALID_ADJUDICATION' })
  const execution = findExecution(executionStore, review, options.execution)
  if (!execution) return failureEnvelope('blocked', { code: 'INDEPENDENCE_UNVERIFIED', message: '缺少执行登记，无法核实仲裁者独立性（#195/#219），未写入工单评论。' }, { ...meta, fallbackCode: 'INDEPENDENCE_UNVERIFIED' })
  try {
    await assertIndependentParticipant({
      sessionController,
      candidate: adjudication.adjudicator,
      parties: contestingParties({ review, execution, reviewStore }),
      role: '仲裁者',
      action: '仲裁',
      stateLabel: '仲裁状态',
      codes: {
        controllerRequired: 'SESSION_CONTROLLER_REQUIRED',
        lineageUnverified: 'ADJUDICATOR_LINEAGE_UNVERIFIED',
        sessionUnknown: 'ADJUDICATOR_SESSION_UNKNOWN',
        notIndependent: 'ADJUDICATOR_NOT_INDEPENDENT',
      },
      makeError: (code, message) => Object.assign(new Error(message), { code }),
    })
  } catch (error) {
    return failureEnvelope('blocked', error, { ...meta, fallbackCode: 'ADJUDICATOR_NOT_INDEPENDENT' })
  }

  let ref
  try { ref = parseWorkReference(adjudication.issueKey ?? review.issueKey ?? `${review.repoKey}#${review.number}`) }
  catch (error) { return failureEnvelope('failed', error, { ...meta, independenceChecked: true, fallbackCode: 'REVIEW_RECORD_FAILED' }) }

  const commit = review.currentCandidate?.commit ?? review.rounds?.at(-1)?.candidateCommit ?? null
  const ctx = collectContext({ ref, review, commit, workStore, executionPrStore, planChanges: options.planChanges, linkedOutcomes: options.linkedOutcomes })
  const conclusionLabel = CONCLUSION_LABELS[adjudication.conclusion] ?? adjudication.conclusion
  const scopeItems = stringItems(options.scope, 10, 300)
  const scopeLine = scopeItems.length > 0
    ? scopeItems.join('；')
    : `审查登记 ${review.id}（共 ${(review.rounds ?? []).length} 轮）· 候选 ${shortSha(commit)}`

  const lines = [
    `仲裁登记：${adjudication.id} · 关联审查：${review.id} · 结论：${conclusionLabel}`,
    `实际候选：${shortSha(commit)}（分支 ${review.branch ?? '未知'} · 基线 ${shortSha(review.baseCommit)}）`,
    '独立性核验：已通过宿主血缘核验（#195/#219，排除全部历任开发者与正式审查参与者）。',
    '保留前文声明：前轮审查评论与原始记录原样保留，不编辑、不删除；本条为独立追加的仲裁结论。',
    formatRequirementsBlock(review.requirements),
    `计划变更：${ctx.plans.length > 0 ? ctx.plans.join('；') : '无已记录计划变更（不改计划评论及其注册）'}`,
    `关联成果：${ctx.outcomes.length > 0 ? ctx.outcomes.join('；') : '未登记额外关联成果'}`,
    `裁定范围：${scopeLine}`,
  ]
  if (ctx.priorRecords.length > 0) {
    lines.push('关联前轮审查记录：')
    for (const rec of ctx.priorRecords) {
      const roundNo = rec.source?.binding?.round ?? '?'
      const verdict = rec.source?.binding?.verdict === 'pass' ? '通过' : '未通过'
      lines.push(`- 第 ${roundNo} 轮（${verdict}） · ${rec.workKey}${rec.receipt?.url ? ' · ' + rec.receipt.url : ''}`)
    }
  }
  lines.push(`总体依据：${clip(adjudication.evidence, 1200)}`)
  if ((adjudication.items ?? []).length > 0) {
    lines.push('逐项裁定：')
    for (const item of adjudication.items.slice(0, 12)) {
      const rulingTags = [
        item.established === undefined ? null : (item.established ? '成立' : '不成立'),
        item.requiredInIssue === undefined ? null : (item.requiredInIssue ? '本单必修' : '非本单必修'),
        item.blocking === undefined ? null : (item.blocking ? '阻塞' : '不阻塞'),
      ].filter(Boolean)
      const rulingSuffix = rulingTags.length > 0 ? ` [${rulingTags.join(' · ')}]` : ''
      lines.push(`- [第 ${item.round} 轮${item.findingId ? ' / ' + item.findingId : ''}]${rulingSuffix} ${clip(item.summary, 240)} — 依据：${clip(item.basis, 300)}`)
    }
  }
  const hasWithdrawn = adjudication.conclusion === 'misjudged'
    || (adjudication.items ?? []).some(item => item.established === false || item.blocking === false)
  if (hasWithdrawn) lines.push('防复提声明：无新证据不得重复阻塞已撤销或不成立的意见。')
  if (adjudication.delivery) lines.push(`退回投递：${adjudication.delivery.outcome}（稳定键 ${adjudication.delivery.deliveryId}）`)
  if (adjudication.handoff) lines.push(`内部交接：${adjudication.handoff.role} · ${adjudication.handoff.status}${adjudication.handoff.reason ? '（' + clip(adjudication.handoff.reason, 200) + '）' : ''}`)
  if (adjudication.status === 'waiting') lines.push('等待状态：资源不足等待中，不强行推进或重复阻塞。')
  lines.push('未覆盖项：', formatUncovered(options.uncovered))
  lines.push('权限声明：本仲裁结论不放行结果、不授权合入（releaseAuthorized=false，mergeAuthorized=false），不重置审查轮次。')

  const nextSteps = stringItems(options.nextSteps, 8, 300)
  const evidence = collectEvidence({
    ref, commit, requirements: review.requirements,
    priorRecords: ctx.priorRecords, prRecord: ctx.prRecord, execRecords: ctx.execRecords,
    extraEvidence: options.evidence,
  })

  return dispatchRecord(options, {
    reference: ref.key,
    role: 'arbiter',
    kind: 'arbitration',
    node: 'review',
    adjudicationId: adjudication.id,
    recordId: safeRecordId(`adjudication-${adjudication.id}`),
    title: `独立仲裁（${conclusionLabel}） · 审查 ${review.id}`,
    summary: lines.join('\n').slice(0, 7900),
    version: commit ? { branch: review.branch ?? undefined, commit, label: `仲裁 · ${adjudication.conclusion}` } : null,
    verification: [],
    evidence,
    nextSteps: nextSteps.length > 0 ? nextSteps : (DEFAULT_ARBITER_NEXT_STEPS[adjudication.conclusion] ?? ['保留停止状态，等待后续决策。']),
    blockers: (adjudication.items ?? []).filter(item => item.blocking === true || (item.blocking === undefined && adjudication.conclusion === 'missed-fix')).slice(0, 10).map(i => `[第 ${i.round} 轮${i.findingId ? '/' + i.findingId : ''}] ${clip(i.summary, 200)}`),
  }, meta)
}
