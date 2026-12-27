import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export class FinalMergeStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'FinalMergeStoreError'
    this.code = code
  }
}

/**
 * T37 (#46): after the user explicitly approves one exact reviewed candidate
 * for the bound official target branch, that approved SHA may be merged into
 * the target and the single issue closed — only after the real result is
 * read back and confirmed. This ledger binds the approval (repo, target,
 * exact candidate, verified approver account, native user-turn source) and
 * records merge/close receipts plus durable pre-write seals (pendingWrite
 * pins the exact candidate, base and PR so a crash lands in a read-only
 * recovery path, never a blind re-write). It is never a standing release
 * permission: mergeAuthorized stays false forever and the loader enforces it.
 */
const MERGE_STATUS = new Set(['approved', 'merged', 'closed', 'superseded'])
const RECEIPT_STATE = new Set(['confirmed', 'pending', 'unmatched'])
const RECEIPT_PHASE = new Set(['merge', 'close'])
const WRITE_PHASE = new Set(['merge', 'close'])

function invalid(reason) {
  throw new Error('dsh-ghost-hive: invalid final-merge store (' + reason + ')')
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function isCommit(value) {
  return typeof value === 'string' && /^[0-9a-f]{7,64}$/i.test(value)
}

function isIso(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

function validateReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') invalid('receipt shape')
  if (receipt.eventId !== null && typeof receipt.eventId !== 'string') invalid('receipt event id')
  if (!RECEIPT_STATE.has(receipt.state)) invalid('receipt state')
  if (receipt.phase !== null && !RECEIPT_PHASE.has(receipt.phase)) invalid('receipt phase')
  if (receipt.prNumber !== null && (!Number.isSafeInteger(receipt.prNumber) || receipt.prNumber <= 0)) invalid('receipt pr number')
  if (receipt.prUrl !== null && typeof receipt.prUrl !== 'string') invalid('receipt pr url')
  if (receipt.head !== null && !isCommit(receipt.head)) invalid('receipt head')
  if (receipt.base !== null && !isCommit(receipt.base)) invalid('receipt base')
  if (!isNonEmptyString(receipt.receivedAt)) invalid('receipt receivedAt')
  if (receipt.detail !== null && typeof receipt.detail !== 'string') invalid('receipt detail')
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.merges)) invalid('unsupported format')
  const ids = new Set()
  const activeByIssue = new Map()
  for (const record of document.merges) {
    if (!record || !isNonEmptyString(record.id) || ids.has(record.id)) invalid('missing or duplicate id')
    ids.add(record.id)
    if (!isNonEmptyString(record.spaceId)) invalid('missing space id')
    if (!isNonEmptyString(record.issueKey)) invalid('missing issue key')
    if (!isNonEmptyString(record.repoKey) || !Number.isSafeInteger(record.number) || record.number <= 0) invalid('invalid issue identity')
    if (record.issueKey !== record.repoKey + '#' + record.number) invalid('issue key mismatch')
    if (!isNonEmptyString(record.releaseId)) invalid('missing release id')
    const approval = record.approval
    if (!approval || !isCommit(approval.candidateCommit) || !isNonEmptyString(approval.targetBranch)
      || !isNonEmptyString(approval.approvedBy) || !isNonEmptyString(approval.approvedAt) || !isNonEmptyString(approval.instruction)) {
      invalid('approval')
    }
    const approvalSource = approval.source
    if (!approvalSource || typeof approvalSource !== 'object' || Array.isArray(approvalSource)) invalid('approval source')
    if (approvalSource.kind === 'native-user-turn') {
      if (!isNonEmptyString(approvalSource.sessionId) || !Number.isSafeInteger(approvalSource.seq) || approvalSource.seq <= 0 || !isIso(approvalSource.at)) invalid('approval source')
    } else if (approvalSource.kind === 'preset-policy') {
      if (!Number.isSafeInteger(approvalSource.policyRevision) || approvalSource.policyRevision < 1) invalid('preset approval revision')
      if (!['manual', 'allowlist', 'model', 'full'].includes(approvalSource.mode)) invalid('preset approval mode')
      if (!isNonEmptyString(approvalSource.reason) || !isIso(approvalSource.evaluatedAt)) invalid('preset approval reason')
      if ('sessionId' in approvalSource || 'seq' in approvalSource || 'at' in approvalSource) invalid('preset approval must not carry a user turn')
      const evidence = approvalSource.evidence
      if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) || !isNonEmptyString(evidence.releaseId)
        || !Number.isSafeInteger(evidence.prNumber) || evidence.prNumber <= 0 || !isNonEmptyString(evidence.reviewId)
        || !Number.isSafeInteger(evidence.reviewRound) || evidence.reviewRound <= 0) invalid('preset approval evidence')
      if (evidence.candidateCommit !== approval.candidateCommit || evidence.targetBranch !== approval.targetBranch) invalid('preset approval evidence mismatch')
      if (approvalSource.allowlistMatch !== null && (typeof approvalSource.allowlistMatch !== 'object' || Array.isArray(approvalSource.allowlistMatch))) invalid('preset approval allowlist')
      if (approvalSource.model !== null && (typeof approvalSource.model !== 'object' || Array.isArray(approvalSource.model))) invalid('preset approval model')
    } else {
      invalid('approval source')
    }
    if (!record.target || !isNonEmptyString(record.target.branch) || !isCommit(record.target.head) || !isNonEmptyString(record.target.verifiedAt)) invalid('target')
    if (!MERGE_STATUS.has(record.status)) invalid('status')
    if (record.mergeAuthorized !== false) invalid('merge authority must never be granted by delivery')
    if (record.merge !== null) {
      const merge = record.merge
      if (!Number.isSafeInteger(merge.prNumber) || merge.prNumber <= 0 || !isNonEmptyString(merge.prUrl)) invalid('merge pull request')
      if (!isCommit(merge.headBefore) || !isCommit(merge.headAfter) || !isNonEmptyString(merge.mergedAt)) invalid('merge scene')
      if (record.status === 'approved') invalid('merge on approved record')
    }
    if (record.close !== null) {
      if (!isNonEmptyString(record.close.at) || !isNonEmptyString(record.close.eventId)) invalid('close')
      if (record.status !== 'closed') invalid('close on non-closed record')
    }
    if (record.closeAttempt !== null) {
      const attempt = record.closeAttempt
      if (!attempt || attempt.number !== record.number || attempt.state !== 'closed' || !isIso(attempt.closedAt) || !isIso(attempt.responseAt)) invalid('close attempt')
      if (record.status !== 'merged' && record.status !== 'closed') invalid('close attempt on non-merged record')
    }
    if (record.status === 'merged' && record.merge === null) invalid('merged without merge scene')
    if (record.status === 'closed' && (record.merge === null || record.close === null)) invalid('closed without merge/close scene')
    if (!Array.isArray(record.receipts)) invalid('receipts')
    record.receipts.forEach(validateReceipt)
    if (record.status === 'approved' && record.receipts.some(item => item.phase === 'merge' && item.state === 'confirmed')) {
      // 合入只以读回确认收尾：approved 记录不允许残留已确认的合入回执。
      invalid('confirmed merge receipt on approved record')
    }
    if (record.status === 'merged' || record.status === 'closed') {
      // The merge must rest on a confirmed read-back receipt of THIS merge.
      const lastMerge = [...record.receipts].reverse().find(item => item.phase === 'merge')
      if (!lastMerge || lastMerge.state !== 'confirmed' || lastMerge.head !== record.merge.headAfter) invalid('merged without confirmed merge receipt')
    }
    if (record.status === 'closed') {
      const lastClose = [...record.receipts].reverse().find(item => item.phase === 'close')
      if (!lastClose || lastClose.state !== 'confirmed') invalid('closed without confirmed close receipt')
    }
    if (record.holdReason !== null) {
      const hold = record.holdReason
      if (!isNonEmptyString(hold.code) || !isNonEmptyString(hold.at)) invalid('hold reason')
      if (typeof hold.detail !== 'string') invalid('hold detail')
      if (record.status === 'closed') invalid('hold on terminal record')
    }
    if (record.pendingWrite !== null) {
      const pending = record.pendingWrite
      if (!WRITE_PHASE.has(pending.phase) || !isCommit(pending.candidateCommit) || !isCommit(pending.base) || !isIso(pending.at)) invalid('pending write')
      if (!Number.isSafeInteger(pending.prNumber) || pending.prNumber <= 0) invalid('pending write pr')
      if (pending.phase === 'merge' && record.status !== 'approved') invalid('merge seal on non-approved record')
      if (pending.phase === 'close' && record.status !== 'merged') invalid('close seal on non-merged record')
      if (pending.phase === 'merge' && record.approval.candidateCommit !== pending.candidateCommit) invalid('merge seal candidate mismatch')
      if (pending.phase === 'close' && pending.watermark !== null && typeof pending.watermark !== 'string') invalid('close seal watermark')
    }
    if (record.supersededBy !== null && !isNonEmptyString(record.supersededBy)) invalid('supersededBy')
    if (record.status === 'superseded' && record.supersededBy === null) invalid('superseded without successor')
    if (record.status !== 'superseded' && record.supersededBy !== null) invalid('supersededBy on active record')
    if (record.status === 'approved' || record.status === 'merged') {
      if (activeByIssue.has(record.issueKey)) invalid('multiple active final merges for one issue')
      activeByIssue.set(record.issueKey, record.id)
    }
  }
  for (const record of document.merges) {
    if (record.supersededBy !== null && !ids.has(record.supersededBy)) invalid('supersededBy unknown record')
  }
  return document
}

export function openFinalMergeStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, merges: [] }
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

  function byId(id) {
    const record = document.merges.find(item => item.id === id)
    if (!record) throw new FinalMergeStoreError('MERGE_NOT_FOUND', '最终合入登记不存在：' + id)
    return record
  }

  function normalizeReceipt(receipt) {
    if (!receipt || !RECEIPT_STATE.has(receipt.state)) throw new FinalMergeStoreError('INVALID_RECEIPT', '未知的合入回执状态：' + (receipt && receipt.state))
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

  return {
    list() {
      return structuredClone(document.merges)
    },
    getById(id) {
      const record = document.merges.find(item => item.id === id)
      return record ? structuredClone(record) : undefined
    },
    getActiveByIssue(repoKey, number) {
      const issueKey = repoKey + '#' + number
      const record = document.merges.find(item => item.issueKey === issueKey && (item.status === 'approved' || item.status === 'merged'))
      return record ? structuredClone(record) : undefined
    },
    /** Bind one explicit user approval to the exact reviewed candidate and the bound official target. */
    approve(input) {
      const { spaceId, intake, releaseId, candidate, target, approvedBy, instruction, source } = input
      if (!isNonEmptyString(releaseId)) throw new FinalMergeStoreError('RELEASE_REQUIRED', '缺少最终 PR 登记，不能批准合入。')
      if (!intake || !isNonEmptyString(intake.repoKey) || !Number.isSafeInteger(intake.number) || intake.number <= 0) {
        throw new FinalMergeStoreError('ISSUE_REQUIRED', '缺少明确工单归属，不能批准合入。')
      }
      if (!candidate || !isCommit(candidate.commit)) throw new FinalMergeStoreError('CANDIDATE_REQUIRED', '缺少已批准的精确候选提交。')
      if (!target || !isNonEmptyString(target.branch) || !isCommit(target.head) || !isNonEmptyString(target.verifiedAt)) throw new FinalMergeStoreError('TARGET_REQUIRED', '缺少已核对的正式目标分支头。')
      if (!isNonEmptyString(approvedBy)) throw new FinalMergeStoreError('APPROVER_REQUIRED', '缺少已核实批准账号；系统不代替用户批准。')
      if (!isNonEmptyString(instruction)) throw new FinalMergeStoreError('INSTRUCTION_REQUIRED', '缺少明确的批准指令摘录；表述含糊时不批准。')
      let normalizedSource
      if (source?.kind === 'native-user-turn') {
        if (!isNonEmptyString(source.sessionId) || !Number.isSafeInteger(source.seq) || source.seq <= 0 || !isIso(source.at)) {
          throw new FinalMergeStoreError('APPROVAL_SOURCE_REQUIRED', '批准必须绑定当前原生用户回合（会话 + 事件序号 + 时间）；工具参数或模型生成的字面内容不构成批准。')
        }
        normalizedSource = { kind: 'native-user-turn', sessionId: source.sessionId, seq: source.seq, at: source.at }
      } else if (source?.kind === 'preset-policy') {
        const bad = detail => new FinalMergeStoreError('APPROVAL_SOURCE_REQUIRED', '预设策略合入授权登记无效：' + detail)
        if (!Number.isSafeInteger(source.policyRevision) || source.policyRevision < 1) throw bad('策略修订号')
        if (!['manual', 'allowlist', 'model', 'full'].includes(source.mode)) throw bad('策略档位')
        if (!isNonEmptyString(source.reason) || !isIso(source.evaluatedAt)) throw bad('判定依据')
        if ('sessionId' in source || 'seq' in source || 'at' in source) throw bad('预设策略授权不得伪装成用户回合')
        const evidence = source.evidence
        if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) || !isNonEmptyString(evidence.releaseId)
          || !Number.isSafeInteger(evidence.prNumber) || evidence.prNumber <= 0 || !isNonEmptyString(evidence.reviewId)
          || !Number.isSafeInteger(evidence.reviewRound) || evidence.reviewRound <= 0) throw bad('候选来源证据')
        if (evidence.candidateCommit !== candidate.commit || evidence.targetBranch !== target.branch) throw bad('证据与候选/目标不一致')
        if (source.allowlistMatch !== null && (typeof source.allowlistMatch !== 'object' || Array.isArray(source.allowlistMatch))) throw bad('白名单命中记录')
        if (source.model !== null && (typeof source.model !== 'object' || Array.isArray(source.model))) throw bad('模型判定记录')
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
        throw new FinalMergeStoreError('APPROVAL_SOURCE_REQUIRED', '批准必须来自当前原生用户回合，或来自用户有效预设策略对精确仓/目标分支/候选的允许判定；其他来源不构成批准。')
      }
      const active = document.merges.find(item => item.issueKey === intake.repoKey + '#' + intake.number && (item.status === 'approved' || item.status === 'merged'))
      const supersedes = input.supersedes ?? null
      if (active && supersedes !== active.id) throw new FinalMergeStoreError('MERGE_ALREADY_ACTIVE', '工单 ' + active.issueKey + ' 已有活跃的合入登记 ' + active.id + '；改用取代或复用路径。')
      if (!active && supersedes !== null) throw new FinalMergeStoreError('MERGE_NOT_ACTIVE', '取代目标 ' + supersedes + ' 不是当前活跃登记。')
      const now = new Date().toISOString()
      const record = {
        id: 'final-merge-' + randomUUID(),
        spaceId,
        issueKey: intake.repoKey + '#' + intake.number,
        repoKey: intake.repoKey,
        number: intake.number,
        releaseId,
        approval: {
          candidateCommit: candidate.commit,
          targetBranch: target.branch,
          approvedBy,
          approvedAt: now,
          instruction: String(instruction).slice(0, 1000),
          source: normalizedSource,
        },
        target: { branch: target.branch, head: target.head, verifiedAt: target.verifiedAt },
        status: 'approved',
        merge: null,
        close: null,
        closeAttempt: null,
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
        const stale = next.merges.find(item => item.id === active.id)
        stale.status = 'superseded'
        stale.supersededBy = record.id
        stale.updatedAt = now
      }
      next.merges.push(record)
      commit(next)
      return structuredClone(record)
    },
    /** Record one merge/close receipt. Only a matching confirmed receipt advances the ledger. */
    recordReceipt(id, receipt) {
      const existing = byId(id)
      if (existing.status !== 'approved' && existing.status !== 'merged') {
        throw new FinalMergeStoreError('MERGE_NOT_ACTIVE', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能记录合入回执。')
      }
      const normalized = normalizeReceipt(receipt)
      const now = normalized.receivedAt
      const next = structuredClone(document)
      const target = next.merges.find(item => item.id === id)
      target.receipts.push(normalized)
      const sealedBase = existing.pendingWrite?.phase === 'merge' ? existing.pendingWrite.base : null
      if (normalized.state === 'confirmed' && normalized.phase === 'merge' && normalized.head !== null
        && existing.status === 'approved'
        && (normalized.head !== existing.target.head || (sealedBase !== null && normalized.head !== sealedBase))) {
        target.status = 'merged'
        target.merge = {
          prNumber: normalized.prNumber ?? -1,
          prUrl: normalized.prUrl ?? '',
          headBefore: sealedBase ?? existing.target.head,
          headAfter: normalized.head,
          mergedAt: now,
        }
        target.holdReason = null
        target.pendingWrite = null
      } else if (normalized.state === 'confirmed' && normalized.phase === 'close' && existing.status === 'merged'
        && typeof normalized.eventId === 'string' && normalized.eventId !== '') {
        target.status = 'closed'
        target.close = { at: now, eventId: normalized.eventId }
        target.holdReason = null
        target.pendingWrite = null
      } else {
        target.holdReason = { code: 'RECEIPT_UNCONFIRMED', detail: '合入/关单回执未确认（state=' + normalized.state + ', phase=' + normalized.phase + '），保持待核实。', at: now }
      }
      target.updatedAt = now
      commit(next)
      return structuredClone(next.merges.find(item => item.id === id))
    },
    /** Keep the ledger pending while the target moved onto a conflicting or uncertain state. */
    hold(id, { code, detail }) {
      const existing = byId(id)
      if (existing.status !== 'approved' && existing.status !== 'merged') throw new FinalMergeStoreError('MERGE_NOT_ACTIVE', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能改为待处理。')
      if (!isNonEmptyString(code)) throw new FinalMergeStoreError('HOLD_CODE_REQUIRED', '缺少待处理原因代码。')
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.merges.find(item => item.id === id)
      target.holdReason = { code, detail: String(detail ?? '').slice(0, 1000), at: now }
      target.updatedAt = now
      commit(next)
      return structuredClone(next.merges.find(item => item.id === id))
    },
    /** Re-verify the recorded target after the caller re-checked the real remote. */
    updateTarget(id, { head, verifiedAt }) {
      const existing = byId(id)
      if (existing.status !== 'approved') throw new FinalMergeStoreError('MERGE_NOT_APPROVED', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能重核目标。')
      if (!isCommit(head) || !isNonEmptyString(verifiedAt)) throw new FinalMergeStoreError('TARGET_REQUIRED', '缺少已核对的目标分支头。')
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.merges.find(item => item.id === id)
      target.target = { branch: existing.target.branch, head, verifiedAt }
      target.updatedAt = now
      commit(next)
      return structuredClone(next.merges.find(item => item.id === id))
    },
    /**
     * Durable pre-write seal: pin the exact candidate, base and PR BEFORE any
     * remote write so a crash inside the unknown window reloads into a read-only
     * recovery path. A seal is only cleared by a confirmed receipt or by an
     * explicit clear after a credibly rejected write (e.g. 409 conflict).
     */
    markPendingWrite(id, { phase, candidateCommit, base, prNumber, watermark = null }) {
      const existing = byId(id)
      if (existing.status !== 'approved' && existing.status !== 'merged') throw new FinalMergeStoreError('MERGE_NOT_ACTIVE', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能记录写封条。')
      if (!WRITE_PHASE.has(phase)) throw new FinalMergeStoreError('INVALID_WRITE_PHASE', '未知写相位：' + phase)
      if (!isCommit(candidateCommit) || !isCommit(base) || !Number.isSafeInteger(prNumber) || prNumber <= 0) {
        throw new FinalMergeStoreError('PENDING_WRITE_REQUIRED', '写封条必须钉住精确候选、原始基准与 PR 编号。')
      }
      if (phase === 'merge' && existing.approval.candidateCommit !== candidateCommit) {
        throw new FinalMergeStoreError('PENDING_CANDIDATE_MISMATCH', '写封条候选与批准候选不一致。')
      }
      if (phase === 'close' && watermark !== null && typeof watermark !== 'string') throw new FinalMergeStoreError('CLOSE_WATERMARK_REQUIRED', '首次关单写前必须记录预写事件水位（只读事件流最新稳定事件 id；空事件流锚点为 null）。')
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.merges.find(item => item.id === id)
      target.pendingWrite = { phase, candidateCommit, base, prNumber, at: now, watermark }
      target.updatedAt = now
      commit(next)
      return structuredClone(next.merges.find(item => item.id === id))
    },
    /**
     * Persist the exact successful close response of THIS operation (repo issue
     * number, closed_at, closed_by) as the attribution anchor: read-only state is
     * only confirmed as Hive's own close when a stable read-only event matches
     * this attempt. Only recordable inside our close write seal.
     */
    recordCloseAttempt(id, { number, state, closedAt }) {
      const existing = byId(id)
      if (existing.status !== 'merged') throw new FinalMergeStoreError('MERGE_NOT_MERGED', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能在非已合入状态记录关单回执。')
      if (existing.pendingWrite?.phase !== 'close') throw new FinalMergeStoreError('CLOSE_SEAL_REQUIRED', '没有本次关单写封条时不能把外部关闭记作本次操作的归因。')
      if (number !== existing.number || state !== 'closed' || typeof closedAt !== 'string' || Number.isNaN(Date.parse(closedAt))) {
        throw new FinalMergeStoreError('INVALID_CLOSE_RECEIPT', '关单成功回执缺少准确仓号/closed 状态/服务端关闭时间。')
      }
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.merges.find(item => item.id === id)
      target.closeAttempt = { number, state, closedAt, responseAt: now }
      target.updatedAt = now
      commit(next)
      return structuredClone(next.merges.find(item => item.id === id))
    },
    /** Clear the seal after a credibly rejected write (e.g. explicit 409); uncertain failures keep the seal. */
    clearPendingWrite(id) {
      const existing = byId(id)
      if (existing.status !== 'approved' && existing.status !== 'merged') throw new FinalMergeStoreError('MERGE_NOT_ACTIVE', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能清除写封条。')
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.merges.find(item => item.id === id)
      target.pendingWrite = null
      target.updatedAt = now
      commit(next)
      return structuredClone(next.merges.find(item => item.id === id))
    },
  }
}
