import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export class MainSettleStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'MainSettleStoreError'
    this.code = code
  }
}

/**
 * T38 (#47, Q60-Q61, Q111): per-repository delivery ledger for one main issue.
 * Each record binds ONE explicit authorization to ONE repo's pinned final
 * candidate (repo + official target + exact SHA + verified approver + either
 * native user-turn source or strict preset-policy source) and records that
 * repo's protected merge receipts. Per-repo
 * results are stored independently: a partial delivery never closes the main
 * issue and never authorizes the remaining repositories. mergeAuthorized stays
 * false forever. The delivery summary (per repo PR, actual versions, important
 * changes, remaining risks) is persisted per main issue for the inbox (#34).
 */
const DELIVERY_STATUS = new Set(['approved', 'delivered', 'superseded'])
const SUMMARY_REPO_STATUS = new Set(['missing-candidate', 'candidate-stale', 'candidate-incomplete', 'candidate-mismatch', 'awaiting-approval', 'approved', 'delivered', 'held'])
const RECEIPT_STATE = new Set(['confirmed', 'pending', 'unmatched'])
const COMMIT_RE = /^[0-9a-f]{40,64}$/

function invalid(reason) {
  throw new Error('dsh-ghost-hive: invalid main settle store (' + reason + ')')
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function isCommit(value) {
  return typeof value === 'string' && COMMIT_RE.test(value)
}

function isIso(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

function validateReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') invalid('receipt shape')
  if (receipt.eventId !== null && typeof receipt.eventId !== 'string') invalid('receipt event id')
  if (!RECEIPT_STATE.has(receipt.state)) invalid('receipt state')
  if (receipt.phase !== null && receipt.phase !== 'merge' && receipt.phase !== 'close') invalid('receipt phase')
  if (receipt.prNumber !== null && (!Number.isSafeInteger(receipt.prNumber) || receipt.prNumber <= 0)) invalid('receipt pr number')
  if (receipt.prUrl !== null && typeof receipt.prUrl !== 'string') invalid('receipt pr url')
  if (receipt.head !== null && !isCommit(receipt.head)) invalid('receipt head')
  if (receipt.base !== null && !isCommit(receipt.base)) invalid('receipt base')
  if (!isNonEmptyString(receipt.receivedAt)) invalid('receipt receivedAt')
  if (receipt.detail !== null && typeof receipt.detail !== 'string') invalid('receipt detail')
}

function normalizeApprovalSource(source, { candidateCommit = null, targetBranch = null } = {}) {
  const fail = detail => { throw new MainSettleStoreError('APPROVAL_SOURCE_REQUIRED', detail) }
  if (source?.kind === 'native-user-turn') {
    if (!isNonEmptyString(source.sessionId) || !Number.isSafeInteger(source.seq) || source.seq <= 0 || !isIso(source.at)) {
      fail('批准必须绑定当前原生用户回合（会话 + 事件序号 + 时间）。')
    }
    return { kind: 'native-user-turn', sessionId: source.sessionId, seq: source.seq, at: source.at }
  }
  if (source?.kind === 'preset-policy') {
    if ('sessionId' in source || 'seq' in source || 'at' in source) fail('预设策略授权不得伪装成用户回合。')
    if (!Number.isSafeInteger(source.policyRevision) || source.policyRevision < 1) fail('预设策略授权缺少策略修订号。')
    if (!['manual', 'allowlist', 'model', 'full'].includes(source.mode)) fail('预设策略授权策略档位无效。')
    if (!isNonEmptyString(source.reason) || !isIso(source.evaluatedAt)) fail('预设策略授权缺少判定依据或时间。')
    const evidence = source.evidence
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) || !Number.isSafeInteger(evidence.prNumber)
      || evidence.prNumber <= 0 || !isNonEmptyString(evidence.reviewId)
      || !Number.isSafeInteger(evidence.reviewRound) || evidence.reviewRound <= 0) fail('预设策略授权缺少候选来源证据。')
    if (candidateCommit && evidence.candidateCommit !== candidateCommit) fail('预设策略证据与批准候选提交不一致。')
    if (targetBranch && evidence.targetBranch !== targetBranch) fail('预设策略证据与目标分支不一致。')
    if (source.allowlistMatch !== null && source.allowlistMatch !== undefined && (typeof source.allowlistMatch !== 'object' || Array.isArray(source.allowlistMatch))) fail('预设策略白名单命中记录无效。')
    if (source.model !== null && source.model !== undefined && (typeof source.model !== 'object' || Array.isArray(source.model))) fail('预设策略模型判定记录无效。')
    return {
      kind: 'preset-policy', policyRevision: source.policyRevision, mode: source.mode,
      modeSource: typeof source.modeSource === 'string' ? source.modeSource : null,
      modeSourceRule: typeof source.modeSourceRule === 'string' ? source.modeSourceRule : null,
      reason: String(source.reason).slice(0, 500), evaluatedAt: source.evaluatedAt,
      allowlistMatch: source.allowlistMatch ? structuredClone(source.allowlistMatch) : null,
      model: source.model ? structuredClone(source.model) : null,
      evidence: structuredClone(evidence),
    }
  }
  fail('批准必须来自当前原生用户回合，或用户维护的预设策略对精确仓/目标分支/候选的允许判定。')
}

function validateDelivery(record, seenActive) {
  if (!record || !isNonEmptyString(record.id)) invalid('missing or duplicate id')
  if (!isNonEmptyString(record.spaceId)) invalid('missing space id')
  if (!isNonEmptyString(record.mainKey) || !Number.isSafeInteger(record.mainNumber) || record.mainNumber <= 0) invalid('invalid main issue identity')
  if (!isNonEmptyString(record.repoKey)) invalid('missing repo key')
  if (!isNonEmptyString(record.candidateId)) invalid('missing candidate id')
  if (!record.pr || !Number.isSafeInteger(record.pr.number) || record.pr.number <= 0 || !isNonEmptyString(record.pr.url)) invalid('missing pr receipt')
  const approval = record.approval
  if (!approval || !isCommit(approval.candidateCommit) || !isNonEmptyString(approval.targetBranch)
    || !isNonEmptyString(approval.approvedBy) || !isNonEmptyString(approval.approvedAt) || !isNonEmptyString(approval.instruction)) {
    invalid('approval')
  }
  try {
    normalizeApprovalSource(approval.source, { candidateCommit: approval.candidateCommit, targetBranch: approval.targetBranch })
  } catch {
    invalid('approval source')
  }
  if (!record.target || !isNonEmptyString(record.target.branch) || !isCommit(record.target.head) || !isIso(record.target.verifiedAt)) invalid('target')
  if (!DELIVERY_STATUS.has(record.status)) invalid('status')
  if (record.mergeAuthorized !== false) invalid('merge authority must never be granted by delivery')
  if (record.delivery !== null) {
    const delivery = record.delivery
    if (!Number.isSafeInteger(delivery.prNumber) || delivery.prNumber <= 0 || !isNonEmptyString(delivery.prUrl)) invalid('delivery pull request')
    if (!isCommit(delivery.headBefore) || !isCommit(delivery.headAfter) || !isIso(delivery.deliveredAt)) invalid('delivery scene')
    if (record.status === 'approved') invalid('delivery on approved record')
  }
  if (record.status === 'delivered' && record.delivery === null) invalid('delivered without delivery scene')
  if (!Array.isArray(record.receipts)) invalid('receipts')
  record.receipts.forEach(validateReceipt)
  if (record.status === 'approved' && record.receipts.some(item => item.phase === 'merge' && item.state === 'confirmed')) {
    invalid('confirmed merge receipt on approved record')
  }
  if (record.status === 'delivered') {
    const lastMerge = [...record.receipts].reverse().find(item => item.phase === 'merge')
    if (!lastMerge || lastMerge.state !== 'confirmed' || lastMerge.head !== record.delivery.headAfter) invalid('delivered without confirmed merge receipt')
  }
  if (record.holdReason !== null) {
    const hold = record.holdReason
    if (!isNonEmptyString(hold.code) || !isIso(hold.at)) invalid('hold reason')
    if (typeof hold.detail !== 'string') invalid('hold detail')
    if (record.status === 'delivered') invalid('hold on terminal record')
  }
  if (record.pendingWrite !== null) {
    const pending = record.pendingWrite
    if (pending.phase !== 'merge' || !isCommit(pending.candidateCommit) || !isCommit(pending.base) || !isIso(pending.at)) invalid('pending write')
    if (!Number.isSafeInteger(pending.prNumber) || pending.prNumber <= 0) invalid('pending write pr')
    if (record.status !== 'approved') invalid('merge seal on non-approved record')
    if (record.approval.candidateCommit !== pending.candidateCommit) invalid('merge seal candidate mismatch')
  }
  if (record.supersededBy !== null && !isNonEmptyString(record.supersededBy)) invalid('supersededBy')
  if (record.status === 'superseded' && record.supersededBy === null) invalid('superseded without successor')
  if (record.status !== 'superseded' && record.supersededBy !== null) invalid('supersededBy on active record')
  if (record.status === 'approved' || record.status === 'delivered') {
    const key = record.spaceId + ' ' + record.mainKey + '#' + record.mainNumber + ' ' + record.repoKey
    if (seenActive.has(key)) invalid('multiple active deliveries for one main issue and repository')
    seenActive.add(key)
  }
  if (!isIso(record.createdAt) || !isIso(record.updatedAt)) invalid('timestamps')
}

function validateSummary(summary) {
  if (!summary || !isNonEmptyString(summary.id)) invalid('summary id')
  if (!isNonEmptyString(summary.spaceId)) invalid('summary space id')
  if (!isNonEmptyString(summary.mainKey) || !Number.isSafeInteger(summary.mainNumber) || summary.mainNumber <= 0) invalid('summary main identity')
  if (summary.status !== 'partial' && summary.status !== 'settled') invalid('summary status')
  if (!isIso(summary.generatedAt)) invalid('summary generatedAt')
  if (!Array.isArray(summary.repos)) invalid('summary repos')
  for (const repo of summary.repos) {
    if (!repo || !isNonEmptyString(repo.repoKey)) invalid('summary repo key')
    if (!SUMMARY_REPO_STATUS.has(repo.status)) invalid('summary repo status')
    if (repo.candidateId !== null && !isNonEmptyString(repo.candidateId)) invalid('summary candidate id')
    if (repo.pr !== null && (!repo.pr || !Number.isSafeInteger(repo.pr.number) || repo.pr.number <= 0 || !isNonEmptyString(repo.pr.url))) invalid('summary pr')
    if (repo.approvedVersion !== null && !isCommit(repo.approvedVersion)) invalid('summary approved version')
    if (repo.deliveredVersion !== null && !isCommit(repo.deliveredVersion)) invalid('summary delivered version')
    if (!Array.isArray(repo.changes) || repo.changes.some(file => typeof file !== 'string')) invalid('summary changes')
    if (!Array.isArray(repo.risks) || repo.risks.some(risk => typeof risk !== 'string')) invalid('summary risks')
    if (!Array.isArray(repo.gaps) || repo.gaps.some(gap => typeof gap !== 'string')) invalid('summary gaps')
    if (!Array.isArray(repo.sources) || repo.sources.some(source => typeof source !== 'string')) invalid('summary sources')
    if (repo.detail !== null && typeof repo.detail !== 'string') invalid('summary detail')
    if (repo.approvedBy !== null && !isNonEmptyString(repo.approvedBy)) invalid('summary approvedBy')
  }
  if (!Array.isArray(summary.remaining) || summary.remaining.some(item => typeof item !== 'string')) invalid('summary remaining')
  if (summary.mainClose !== null) {
    const close = summary.mainClose
    if (!isIso(close.at) || !isNonEmptyString(close.eventId)) invalid('summary main close')
    if (close.actor !== undefined && !isNonEmptyString(close.actor)) invalid('summary close actor')
    if (summary.status !== 'settled') invalid('mainClose on unsettled summary')
  }
  if (summary.mainCloseAttempt !== null) {
    const attempt = summary.mainCloseAttempt
    if (attempt.number !== summary.mainNumber || attempt.state !== 'closed' || !isIso(attempt.closedAt) || !isIso(attempt.responseAt)) invalid('summary close attempt')
  }
  if (summary.closeWatermark !== undefined && summary.closeWatermark !== null && typeof summary.closeWatermark !== 'string') invalid('summary close watermark')
  if (summary.closeSealAt !== undefined && summary.closeSealAt !== null && !isIso(summary.closeSealAt)) invalid('summary close seal')
  if (!Array.isArray(summary.receipts)) invalid('summary receipts')
  summary.receipts.forEach(validateReceipt)
  if (summary.status === 'settled') {
    const lastClose = [...summary.receipts].reverse().find(item => item.phase === 'close')
    if (!lastClose || lastClose.state !== 'confirmed') invalid('settled without confirmed close receipt')
  }
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.deliveries) || !Array.isArray(document.summaries)) invalid('unsupported format')
  const ids = new Set()
  const seenActive = new Set()
  for (const record of document.deliveries) {
    if (ids.has(record.id)) invalid('duplicate id')
    ids.add(record.id)
    validateDelivery(record, seenActive)
  }
  for (const record of document.deliveries) {
    if (record.supersededBy !== null && !ids.has(record.supersededBy)) invalid('supersededBy unknown record')
  }
  const summaryKeys = new Set()
  for (const summary of document.summaries) {
    validateSummary(summary)
    const key = summary.spaceId + ' ' + summary.mainKey + '#' + summary.mainNumber
    if (summaryKeys.has(key)) invalid('duplicate summary for one main issue')
    summaryKeys.add(key)
  }
  return document
}

export function openMainSettleStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, deliveries: [], summaries: [] }
    persist(document)
  }

  function persist(next) {
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }

  function byId(next, id) {
    const record = next.deliveries.find(item => item.id === id)
    if (!record) throw new MainSettleStoreError('DELIVERY_NOT_FOUND', '分仓交付登记不存在：' + id)
    return record
  }

  function normalizeReceipt(receipt) {
    if (!receipt || !RECEIPT_STATE.has(receipt.state)) throw new MainSettleStoreError('INVALID_RECEIPT', '未知的交付回执状态：' + (receipt && receipt.state))
    return {
      state: receipt.state,
      eventId: typeof receipt.eventId === 'string' && receipt.eventId !== '' ? receipt.eventId : null,
      phase: receipt.phase ?? null,
      prNumber: Number.isSafeInteger(receipt.prNumber) && receipt.prNumber > 0 ? receipt.prNumber : null,
      prUrl: typeof receipt.prUrl === 'string' && receipt.prUrl.trim() !== '' ? receipt.prUrl.trim() : null,
      head: isCommit(receipt.head) ? receipt.head : null,
      base: isCommit(receipt.base) ? receipt.base : null,
      detail: typeof receipt.detail === 'string' ? receipt.detail.slice(0, 1000) : null,
      receivedAt: new Date().toISOString(),
    }
  }

  function activeKeyOf(record) {
    return record.spaceId + ' ' + record.mainKey + '#' + record.mainNumber + ' ' + record.repoKey
  }

  return {
    list() {
      return structuredClone(document.deliveries)
    },
    listByMain(spaceId, mainKey, mainNumber) {
      return structuredClone(document.deliveries.filter(item => item.spaceId === spaceId && item.mainKey === mainKey && item.mainNumber === mainNumber))
    },
    getById(id) {
      const record = document.deliveries.find(item => item.id === id)
      return record ? structuredClone(record) : undefined
    },
    /** The one active (approved or delivered) delivery for one repo of one main issue. */
    getActiveByRepo({ spaceId, mainKey, mainNumber, repoKey }) {
      const record = document.deliveries.find(item => item.spaceId === spaceId && item.mainKey === mainKey && item.mainNumber === mainNumber
        && item.repoKey === repoKey && (item.status === 'approved' || item.status === 'delivered'))
      return record ? structuredClone(record) : undefined
    },
    /** Bind one explicit user approval to one repo's pinned final candidate. */
    approve(input) {
      const { spaceId, mainKey, mainNumber, repoKey, candidateId, pr, approval } = input
      if (!isNonEmptyString(spaceId)) throw new MainSettleStoreError('SPACE_REQUIRED', '缺少空间身份。')
      if (!isNonEmptyString(mainKey) || !Number.isSafeInteger(mainNumber) || mainNumber <= 0) throw new MainSettleStoreError('MAIN_REQUIRED', '缺少明确主单归属，不能批准交付。')
      if (!isNonEmptyString(repoKey)) throw new MainSettleStoreError('REPO_REQUIRED', '缺少明确仓库归属，不能批准交付。')
      if (!isNonEmptyString(candidateId)) throw new MainSettleStoreError('CANDIDATE_REQUIRED', '缺少最终交付候选登记。')
      if (!pr || !Number.isSafeInteger(pr.number) || pr.number <= 0 || !isNonEmptyString(pr.url)) throw new MainSettleStoreError('PR_REQUIRED', '缺少最终 PR 回执，不能批准交付。')
      if (!approval || !isCommit(approval.candidateCommit) || !isNonEmptyString(approval.targetBranch)
        || !isNonEmptyString(approval.approvedBy) || !isNonEmptyString(approval.approvedAt) || !isNonEmptyString(approval.instruction)) {
        throw new MainSettleStoreError('APPROVAL_REQUIRED', '缺少绑定的批准事实（候选/目标/账号/时间/指令）。')
      }
      let normalizedSource
      if (approval.source?.kind === 'native-user-turn') {
        if (!isNonEmptyString(approval.source.sessionId) || !Number.isSafeInteger(approval.source.seq)
          || approval.source.seq <= 0 || !isIso(approval.source.at)) {
          throw new MainSettleStoreError('APPROVAL_SOURCE_REQUIRED', '批准必须绑定当前原生用户回合（会话 + 事件序号 + 时间）。')
        }
        normalizedSource = { kind: 'native-user-turn', sessionId: approval.source.sessionId, seq: approval.source.seq, at: approval.source.at }
      } else if (approval.source?.kind === 'preset-policy') {
        const source = approval.source
        const bad = detail => new MainSettleStoreError('APPROVAL_SOURCE_REQUIRED', '预设策略分仓授权登记无效：' + detail)
        if (!Number.isSafeInteger(source.policyRevision) || source.policyRevision < 1) throw bad('策略修订号')
        if (!['manual', 'allowlist', 'model', 'full'].includes(source.mode)) throw bad('策略档位')
        if (!isNonEmptyString(source.reason) || !isIso(source.evaluatedAt)) throw bad('判定依据')
        if ('sessionId' in source || 'seq' in source || 'at' in source) throw bad('预设策略授权不得伪装成用户回合')
        const evidence = source.evidence
        if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) || !isNonEmptyString(evidence.releaseId)
          || !Number.isSafeInteger(evidence.prNumber) || evidence.prNumber <= 0 || !isNonEmptyString(evidence.reviewId)
          || !Number.isSafeInteger(evidence.reviewRound) || evidence.reviewRound <= 0) throw bad('候选来源证据')
        if (evidence.candidateCommit !== approval.candidateCommit || evidence.targetBranch !== approval.targetBranch) throw bad('证据与候选/目标不一致')
        if (source.allowlistMatch !== null && source.allowlistMatch !== undefined && (typeof source.allowlistMatch !== 'object' || Array.isArray(source.allowlistMatch))) throw bad('白名单命中记录')
        if (source.model !== null && source.model !== undefined && (typeof source.model !== 'object' || Array.isArray(source.model))) throw bad('模型判定记录')
        normalizedSource = {
          kind: 'preset-policy', policyRevision: source.policyRevision, mode: source.mode,
          modeSource: typeof source.modeSource === 'string' ? source.modeSource : null,
          modeSourceRule: typeof source.modeSourceRule === 'string' ? source.modeSourceRule : null,
          reason: String(source.reason).slice(0, 500), evaluatedAt: source.evaluatedAt,
          allowlistMatch: source.allowlistMatch ? structuredClone(source.allowlistMatch) : null,
          model: source.model ? structuredClone(source.model) : null,
          evidence: structuredClone(evidence),
        }
      } else {
        throw new MainSettleStoreError('APPROVAL_SOURCE_REQUIRED', '批准必须来自当前原生用户回合，或来自用户有效预设策略对精确仓/目标分支/候选的允许判定；其他来源不构成批准。')
      }
      if (!input.target || !isNonEmptyString(input.target.branch) || !isCommit(input.target.head) || !isIso(input.target.verifiedAt)) {
        throw new MainSettleStoreError('TARGET_REQUIRED', '缺少已核对的正式目标分支头。')
      }
      const active = document.deliveries.find(item => item.status !== 'superseded' && item.spaceId === spaceId
        && item.mainKey === mainKey && item.mainNumber === mainNumber && item.repoKey === repoKey
        && (item.status === 'approved' || item.status === 'delivered'))
      const supersedes = input.supersedes ?? null
      if (active && supersedes !== active.id) throw new MainSettleStoreError('DELIVERY_ALREADY_ACTIVE', '主单 ' + mainKey + '#' + mainNumber + ' 的 ' + repoKey + ' 已有活跃交付登记 ' + active.id + '；改用取代或复用路径。')
      if (!active && supersedes !== null) throw new MainSettleStoreError('DELIVERY_NOT_ACTIVE', '取代目标 ' + supersedes + ' 不是当前活跃登记。')
      const now = new Date().toISOString()
      const record = {
        id: 'main-delivery-' + randomUUID(),
        spaceId,
        mainKey,
        mainNumber,
        repoKey,
        candidateId,
        pr: { number: pr.number, url: pr.url },
        approval: {
          candidateCommit: approval.candidateCommit,
          targetBranch: approval.targetBranch,
          approvedBy: approval.approvedBy,
          approvedAt: approval.approvedAt,
          instruction: String(approval.instruction).slice(0, 1000),
          source: normalizedSource,
        },
        target: { branch: input.target.branch, head: input.target.head, verifiedAt: input.target.verifiedAt },
        status: 'approved',
        delivery: null,
        receipts: [],
        holdReason: null,
        pendingWrite: null,
        mergeAuthorized: false,
        createdAt: now,
        updatedAt: now,
        supersededBy: null,
      }
      const next = structuredClone(document)
      if (active) {
        const stale = byId(next, active.id)
        stale.status = 'superseded'
        stale.supersededBy = record.id
        stale.updatedAt = now
      }
      next.deliveries.push(record)
      commit(next)
      return structuredClone(record)
    },
    /** Record one merge/close receipt. Only a matching confirmed merge receipt advances the ledger to delivered. */
    recordReceipt(id, receipt) {
      const existing = document.deliveries.find(item => item.id === id)
      if (!existing) throw new MainSettleStoreError('DELIVERY_NOT_FOUND', '分仓交付登记不存在：' + id)
      if (existing.status !== 'approved') throw new MainSettleStoreError('DELIVERY_NOT_ACTIVE', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能记录交付回执。')
      const normalized = normalizeReceipt(receipt)
      const now = normalized.receivedAt
      const next = structuredClone(document)
      const target = byId(next, id)
      target.receipts.push(normalized)
      const sealedBase = existing.pendingWrite?.phase === 'merge' ? existing.pendingWrite.base : null
      if (normalized.state === 'confirmed' && normalized.phase === 'merge' && normalized.head !== null
        && (normalized.head !== existing.target.head || (sealedBase !== null && normalized.head !== sealedBase))) {
        target.status = 'delivered'
        target.delivery = {
          prNumber: normalized.prNumber ?? -1,
          prUrl: normalized.prUrl ?? '',
          headBefore: sealedBase ?? existing.target.head,
          headAfter: normalized.head,
          deliveredAt: now,
        }
        target.holdReason = null
        target.pendingWrite = null
      } else {
        target.holdReason = { code: 'RECEIPT_UNCONFIRMED', detail: '交付回执未确认（state=' + normalized.state + ', phase=' + normalized.phase + '），保持待核实。', at: now }
      }
      target.updatedAt = now
      commit(next)
      return structuredClone(next.deliveries.find(item => item.id === id))
    },
    /** Keep one repo's delivery pending while its remote state is conflicting or uncertain. Other repos stay parallel. */
    hold(id, { code, detail }) {
      const existing = document.deliveries.find(item => item.id === id)
      if (!existing) throw new MainSettleStoreError('DELIVERY_NOT_FOUND', '分仓交付登记不存在：' + id)
      if (existing.status !== 'approved') throw new MainSettleStoreError('DELIVERY_NOT_ACTIVE', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能改为待处理。')
      if (!isNonEmptyString(code)) throw new MainSettleStoreError('HOLD_CODE_REQUIRED', '缺少待处理原因代码。')
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = byId(next, id)
      target.holdReason = { code, detail: String(detail ?? '').slice(0, 1000), at: now }
      target.updatedAt = now
      commit(next)
      return structuredClone(next.deliveries.find(item => item.id === id))
    },
    /** Re-verify the recorded target after the caller re-checked the real remote. */
    updateTarget(id, { head, verifiedAt }) {
      const existing = document.deliveries.find(item => item.id === id)
      if (!existing) throw new MainSettleStoreError('DELIVERY_NOT_FOUND', '分仓交付登记不存在：' + id)
      if (existing.status !== 'approved') throw new MainSettleStoreError('DELIVERY_NOT_APPROVED', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能重核目标。')
      if (!isCommit(head) || !isNonEmptyString(verifiedAt)) throw new MainSettleStoreError('TARGET_REQUIRED', '缺少已核对的目标分支头。')
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = byId(next, id)
      target.target = { branch: existing.target.branch, head, verifiedAt }
      target.updatedAt = now
      commit(next)
      return structuredClone(next.deliveries.find(item => item.id === id))
    },
    /** Durable pre-write seal: pin the exact candidate, base and PR BEFORE the merge write. */
    markPendingWrite(id, { phase, candidateCommit, base, prNumber }) {
      const existing = document.deliveries.find(item => item.id === id)
      if (!existing) throw new MainSettleStoreError('DELIVERY_NOT_FOUND', '分仓交付登记不存在：' + id)
      if (existing.status !== 'approved') throw new MainSettleStoreError('DELIVERY_NOT_ACTIVE', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能记录写封条。')
      if (phase !== 'merge') throw new MainSettleStoreError('INVALID_WRITE_PHASE', '分仓交付写封条只支持 merge 相位')
      if (!isCommit(candidateCommit) || !isCommit(base) || !Number.isSafeInteger(prNumber) || prNumber <= 0) {
        throw new MainSettleStoreError('PENDING_WRITE_REQUIRED', '写封条必须钉住精确候选、原始基准与 PR 编号。')
      }
      if (existing.approval.candidateCommit !== candidateCommit) throw new MainSettleStoreError('PENDING_CANDIDATE_MISMATCH', '写封条候选与批准候选不一致。')
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = byId(next, id)
      target.pendingWrite = { phase, candidateCommit, base, prNumber, at: now }
      target.updatedAt = now
      commit(next)
      return structuredClone(next.deliveries.find(item => item.id === id))
    },
    /** Clear the seal after a credibly rejected write (e.g. explicit 409); uncertain failures keep the seal. */
    clearPendingWrite(id) {
      const existing = document.deliveries.find(item => item.id === id)
      if (!existing) throw new MainSettleStoreError('DELIVERY_NOT_FOUND', '分仓交付登记不存在：' + id)
      if (existing.status !== 'approved') throw new MainSettleStoreError('DELIVERY_NOT_ACTIVE', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能清除写封条。')
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = byId(next, id)
      target.pendingWrite = null
      target.updatedAt = now
      commit(next)
      return structuredClone(next.deliveries.find(item => item.id === id))
    },
    getSummary({ spaceId, mainKey, mainNumber }) {
      const summary = document.summaries.find(item => item.spaceId === spaceId && item.mainKey === mainKey && item.mainNumber === mainNumber)
      return summary ? structuredClone(summary) : undefined
    },
    /** Persist the latest delivery summary for one main issue (replaces the previous snapshot). */
    saveSummary(summary) {
      if (!summary || !isNonEmptyString(summary.id) || !isNonEmptyString(summary.spaceId)
        || !isNonEmptyString(summary.mainKey) || !Number.isSafeInteger(summary.mainNumber) || summary.mainNumber <= 0) {
        throw new MainSettleStoreError('SUMMARY_REQUIRED', '缺少摘要归属（空间 + 主单）。')
      }
      const next = structuredClone(document)
      const index = next.summaries.findIndex(item => item.spaceId === summary.spaceId && item.mainKey === summary.mainKey && item.mainNumber === summary.mainNumber)
      if (index >= 0) next.summaries[index] = structuredClone(summary)
      else next.summaries.push(structuredClone(summary))
      commit(next)
      return structuredClone(summary)
    },
  }
}
