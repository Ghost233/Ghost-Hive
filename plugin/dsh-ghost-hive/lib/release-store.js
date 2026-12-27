import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export class ReleaseStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ReleaseStoreError'
    this.code = code
  }
}

/**
 * Q114/T32a (#181): a single-repository issue with an independent code change
 * may go straight from its isolated execution branch to ONE final PR (sibling
 * open issues in the same repository are allowed). The
 * record below is a delivery ledger, never a merge authorization. A created PR
 * keeps its number for the whole lane: a new verified candidate updates the
 * same PR (candidate history is kept), never opening a second PR.
 */
const RELEASE_STATUS = new Set(['pending', 'created', 'superseded'])
const RECEIPT_STATE = new Set(['confirmed', 'pending', 'unmatched'])
const RECEIPT_PHASE = new Set(['auth', 'push', 'create'])

function invalid(reason) {
  throw new Error('dsh-ghost-hive: invalid release store (' + reason + ')')
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function isCommit(value) {
  return typeof value === 'string' && /^[0-9a-f]{7,64}$/i.test(value)
}

function validateReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') invalid('receipt shape')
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
  if (!document || document.version !== 1 || !Array.isArray(document.releases)) invalid('unsupported format')
  const ids = new Set()
  const activeByIssue = new Map()
  for (const record of document.releases) {
    if (!record || !isNonEmptyString(record.id) || ids.has(record.id)) invalid('missing or duplicate id')
    ids.add(record.id)
    if (!isNonEmptyString(record.spaceId)) invalid('missing space id')
    if (!isNonEmptyString(record.issueKey)) invalid('missing issue key')
    if (!isNonEmptyString(record.repoKey) || !Number.isSafeInteger(record.number) || record.number <= 0) invalid('invalid issue identity')
    if (record.issueKey !== record.repoKey + '#' + record.number) invalid('issue key mismatch')
    if (!isNonEmptyString(record.executionId)) invalid('missing execution id')
    if (!isNonEmptyString(record.reviewId)) invalid('missing review id')
    if (!isNonEmptyString(record.worktreePath) || !isNonEmptyString(record.branch) || !isCommit(record.baseCommit)) invalid('missing candidate scene')
    if (!record.candidate || !isCommit(record.candidate.commit) || !isNonEmptyString(record.candidate.submittedAt)) invalid('candidate')
    if (!record.target || !isNonEmptyString(record.target.branch) || !isCommit(record.target.head) || !isNonEmptyString(record.target.verifiedAt)) invalid('target')
    if (!isNonEmptyString(record.deliveryKey)) invalid('delivery key')
    if (!RELEASE_STATUS.has(record.status)) invalid('status')
    if (record.mergeAuthorized !== false) invalid('merge authority must never be granted by delivery')
    if (record.pullRequest !== null) {
      const pr = record.pullRequest
      if (!Number.isSafeInteger(pr.number) || pr.number <= 0 || !isNonEmptyString(pr.url)) invalid('pull request')
      if (!isCommit(pr.head) || !isCommit(pr.base) || !isNonEmptyString(pr.createdAt)) invalid('pull request scene')
      if (record.status !== 'created') invalid('pull request on non-created record')
    }
    if (record.status === 'created' && record.pullRequest === null) invalid('created without pull request')
    if (!Array.isArray(record.receipts)) invalid('receipts')
    record.receipts.forEach(validateReceipt)
    if (record.status === 'created') {
      // The PR stays unique for the lane: the last receipt must be a confirmed
      // read-back of THIS candidate on THIS pr number/url, and the recorded PR
      // head must equal the current candidate (same-PR updates keep history).
      const last = record.receipts.at(-1)
      if (!last || last.state !== 'confirmed') invalid('created without confirmed receipt')
      if (last.prNumber !== record.pullRequest.number || last.prUrl !== record.pullRequest.url) invalid('created receipt pr mismatch')
      if (last.head !== record.candidate.commit) invalid('created receipt candidate mismatch')
      if (record.pullRequest.head !== record.candidate.commit) invalid('pull request head mismatch')
    }
    if (!Array.isArray(record.candidateHistory)) invalid('candidate history')
    let cursor = null
    for (const entry of record.candidateHistory) {
      if (!entry || !isCommit(entry.from) || !isCommit(entry.to) || !isNonEmptyString(entry.at)) invalid('candidate history entry')
      if (entry.from === entry.to) invalid('candidate history no-op')
      if (cursor !== null && entry.from !== cursor) invalid('candidate history chain')
      cursor = entry.to
    }
    if (record.candidateHistory.length > 0 && cursor !== record.candidate.commit) invalid('candidate history head')
    if (record.status === 'pending' && record.receipts.length > 0) {
      const last = record.receipts.at(-1)
      if (last.state === 'confirmed' && last.prNumber !== null && last.prUrl !== null && last.head === record.candidate.commit) {
        invalid('pending with matching confirmed receipt')
      }
    }
    if (record.holdReason !== null) {
      const hold = record.holdReason
      if (!isNonEmptyString(hold.code) || !isNonEmptyString(hold.at)) invalid('hold reason')
      if (typeof hold.detail !== 'string') invalid('hold detail')
      if (record.status !== 'pending' && record.status !== 'superseded') invalid('hold on non-pending record')
    }
    if (record.lastWritePhase !== null && record.lastWritePhase !== 'create') invalid('last write phase')
    if (record.lastWritePhase === 'create' && record.status !== 'pending') invalid('write seal on non-pending record')
    if (record.pendingUpdate !== null) {
      const pendingUpdate = record.pendingUpdate
      if (record.status !== 'created') invalid('pending update on non-created record')
      if (!pendingUpdate || !isCommit(pendingUpdate.candidateCommit) || !isNonEmptyString(pendingUpdate.at)) invalid('pending update')
      if (pendingUpdate.candidateCommit === record.candidate.commit) invalid('pending update no-op')
    }
    if (!Array.isArray(record.riskNotes) || record.riskNotes.some(item => typeof item !== 'string')) invalid('risk notes')
    if (record.supersededBy !== null && !isNonEmptyString(record.supersededBy)) invalid('supersededBy')
    if (record.status === 'superseded' && record.supersededBy === null) invalid('superseded without successor')
    if (record.status !== 'superseded' && record.supersededBy !== null) invalid('supersededBy on active record')
    if (record.status === 'pending' || record.status === 'created') {
      if (activeByIssue.has(record.issueKey)) invalid('multiple active releases for one issue')
      activeByIssue.set(record.issueKey, record.id)
    }
  }
  for (const record of document.releases) {
    if (record.supersededBy !== null && !ids.has(record.supersededBy)) invalid('supersededBy unknown record')
  }
  return document
}

export function openReleaseStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, releases: [] }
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
    const record = document.releases.find(item => item.id === id)
    if (!record) throw new ReleaseStoreError('RELEASE_NOT_FOUND', '最终 PR 登记不存在：' + id)
    return record
  }

  function normalizeReceipt(receipt) {
    if (!receipt || !RECEIPT_STATE.has(receipt.state)) throw new ReleaseStoreError('INVALID_RECEIPT', '未知的递交回执状态：' + (receipt && receipt.state))
    return {
      state: receipt.state,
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
      return structuredClone(document.releases)
    },
    getById(id) {
      const record = document.releases.find(item => item.id === id)
      return record ? structuredClone(record) : undefined
    },
    getActiveByIssue(repoKey, number) {
      const issueKey = repoKey + '#' + number
      const record = document.releases.find(item => item.issueKey === issueKey && (item.status === 'pending' || item.status === 'created'))
      return record ? structuredClone(record) : undefined
    },
    /** Register the single final-PR ledger entry for one verified candidate. */
    begin(input) {
      const { spaceId, intake, executionId, reviewId, worktreePath, branch, baseCommit, candidate, target, riskNotes = [] } = input
      if (!isNonEmptyString(executionId)) throw new ReleaseStoreError('EXECUTION_REQUIRED', '缺少执行登记，不能建立最终 PR。')
      if (!isNonEmptyString(reviewId)) throw new ReleaseStoreError('REVIEW_REQUIRED', '缺少独立审查登记，不能建立最终 PR。')
      if (!intake || !isNonEmptyString(intake.repoKey) || !Number.isSafeInteger(intake.number) || intake.number <= 0) {
        throw new ReleaseStoreError('ISSUE_REQUIRED', '缺少明确工单归属，不能进入直提。')
      }
      if (!candidate || !isCommit(candidate.commit) || !isNonEmptyString(candidate.submittedAt)) throw new ReleaseStoreError('CANDIDATE_REQUIRED', '缺少已放行的候选提交。')
      if (!target || !isNonEmptyString(target.branch) || !isCommit(target.head) || !isNonEmptyString(target.verifiedAt)) throw new ReleaseStoreError('TARGET_REQUIRED', '缺少已核对的目标分支头。')
      const active = document.releases.find(item => item.issueKey === intake.repoKey + '#' + intake.number && (item.status === 'pending' || item.status === 'created'))
      const supersedes = input.supersedes ?? null
      if (active && supersedes !== active.id) throw new ReleaseStoreError('RELEASE_ALREADY_ACTIVE', '工单 ' + active.issueKey + ' 已有活跃的最终 PR 登记 ' + active.id + '；改用取代或复用路径。')
      if (!active && supersedes !== null) throw new ReleaseStoreError('RELEASE_NOT_ACTIVE', '取代目标 ' + supersedes + ' 不是当前活跃登记。')
      const now = new Date().toISOString()
      const record = {
        id: 'release-' + randomUUID(),
        spaceId,
        issueKey: intake.repoKey + '#' + intake.number,
        repoKey: intake.repoKey,
        number: intake.number,
        executionId,
        reviewId,
        worktreePath,
        branch,
        baseCommit,
        candidate: { commit: candidate.commit, submittedAt: candidate.submittedAt },
        candidateHistory: [],
        target: { branch: target.branch, head: target.head, verifiedAt: target.verifiedAt },
        deliveryKey: 'final-pr:' + intake.repoKey + '#' + intake.number + ':' + candidate.commit,
        status: 'pending',
        pullRequest: null,
        receipts: [],
        lastWritePhase: null,
        pendingUpdate: null,
        holdReason: null,
        riskNotes: [...riskNotes],
        mergeAuthorized: false,
        supersededBy: null,
        createdAt: now,
        updatedAt: now,
      }
      const next = structuredClone(document)
      if (active) {
        const stale = next.releases.find(item => item.id === active.id)
        stale.status = 'superseded'
        stale.supersededBy = record.id
        stale.updatedAt = now
      }
      next.releases.push(record)
      commit(next)
      return structuredClone(record)
    },
    /** Record one delivery receipt. Only a matching confirmed receipt creates the PR. */
    recordReceipt(id, receipt) {
      const existing = byId(id)
      if (existing.status !== 'pending') throw new ReleaseStoreError('RELEASE_NOT_PENDING', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能记录新的递交回执。')
      const normalized = normalizeReceipt(receipt)
      const now = normalized.receivedAt
      const next = structuredClone(document)
      const target = next.releases.find(item => item.id === id)
      target.receipts.push(normalized)
      if (normalized.state === 'confirmed'
        && normalized.prNumber !== null
        && normalized.prUrl !== null
        && normalized.head === existing.candidate.commit) {
        target.status = 'created'
        target.pullRequest = { number: normalized.prNumber, url: normalized.prUrl, head: existing.candidate.commit, base: existing.target.head, createdAt: now }
        target.holdReason = null
        target.lastWritePhase = null
      } else {
        target.holdReason = { code: 'RECEIPT_UNCONFIRMED', detail: '递交回执未确认或与本登记不匹配（state=' + normalized.state + '），保持待处理。', at: now }
      }
      target.updatedAt = now
      commit(next)
      return structuredClone(next.releases.find(item => item.id === id))
    },
    /** Keep the ledger pending while the target moved onto a conflicting or retreated state. */
    hold(id, { code, detail }) {
      const existing = byId(id)
      if (existing.status !== 'pending') throw new ReleaseStoreError('RELEASE_NOT_PENDING', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能改为待处理。')
      if (!isNonEmptyString(code)) throw new ReleaseStoreError('HOLD_CODE_REQUIRED', '缺少待处理原因代码。')
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.releases.find(item => item.id === id)
      target.holdReason = { code, detail: String(detail ?? '').slice(0, 1000), at: now }
      target.updatedAt = now
      commit(next)
      return structuredClone(next.releases.find(item => item.id === id))
    },
    /** Re-verify the recorded target after the caller re-checked the real remote. */
    updateTarget(id, { head, verifiedAt }) {
      const existing = byId(id)
      if (existing.status !== 'pending') throw new ReleaseStoreError('RELEASE_NOT_PENDING', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能重核目标。')
      if (!isCommit(head) || !isNonEmptyString(verifiedAt)) throw new ReleaseStoreError('TARGET_REQUIRED', '缺少已核对的目标分支头。')
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.releases.find(item => item.id === id)
      target.target = { branch: existing.target.branch, head, verifiedAt }
      target.updatedAt = now
      commit(next)
      return structuredClone(next.releases.find(item => item.id === id))
    },
    /**
     * Move one verified candidate onto the SAME confirmed PR (the head branch
     * was re-pushed and read back). Never opens a second PR; the previous
     * candidate stays in candidateHistory.
     */
    updateCandidateSamePr(id, { candidateCommit, base, detail = null }) {
      const existing = byId(id)
      if (existing.status !== 'created') throw new ReleaseStoreError('RELEASE_NOT_CREATED', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能同 PR 更新。')
      if (!isCommit(candidateCommit)) throw new ReleaseStoreError('CANDIDATE_REQUIRED', '缺少新的候选提交。')
      if (candidateCommit === existing.candidate.commit) throw new ReleaseStoreError('CANDIDATE_UNCHANGED', '候选提交未变化。')
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.releases.find(item => item.id === id)
      target.candidateHistory.push({ from: existing.candidate.commit, to: candidateCommit, at: now })
      target.candidate = { commit: candidateCommit, submittedAt: now }
      target.pullRequest.head = candidateCommit
      target.pendingUpdate = null
      target.receipts.push({
        state: 'confirmed',
        phase: null,
        prNumber: existing.pullRequest.number,
        prUrl: existing.pullRequest.url,
        head: candidateCommit,
        base: isCommit(base) ? base : existing.target.head,
        detail: typeof detail === 'string' ? detail.slice(0, 1000) : '同 PR 更新已读回核对。',
        receivedAt: now,
      })
      target.updatedAt = now
      commit(next)
      return structuredClone(next.releases.find(item => item.id === id))
    },
    /**
     * Durable write-phase seal: mark 'create' BEFORE any remote write so a
     * crash inside the unknown window is visible after reload. A push-phase
     * failure credibly stopped before create (clear the seal: a later write
     * stays allowed); a create-phase failure keeps the seal (read-only only).
     */
    markWritePhase(id, phase) {
      const existing = byId(id)
      if (existing.status !== 'pending') throw new ReleaseStoreError('RELEASE_NOT_PENDING', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能记录写相位。')
      if (phase !== null && phase !== 'create') throw new ReleaseStoreError('INVALID_WRITE_PHASE', '未知写相位：' + phase)
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.releases.find(item => item.id === id)
      target.lastWritePhase = phase
      target.updatedAt = now
      commit(next)
      return structuredClone(next.releases.find(item => item.id === id))
    },
    /** Record the specific candidate a same-PR update push is about to attempt. */
    markPendingUpdate(id, candidateCommit) {
      const existing = byId(id)
      if (existing.status !== 'created') throw new ReleaseStoreError('RELEASE_NOT_CREATED', '登记 ' + id + ' 当前状态为 ' + existing.status + '，不能记录同 PR 更新。')
      if (!isCommit(candidateCommit)) throw new ReleaseStoreError('CANDIDATE_REQUIRED', '缺少待更新的候选提交。')
      if (candidateCommit === existing.candidate.commit) throw new ReleaseStoreError('CANDIDATE_UNCHANGED', '候选提交未变化。')
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.releases.find(item => item.id === id)
      target.pendingUpdate = { candidateCommit, at: now }
      target.updatedAt = now
      commit(next)
      return structuredClone(next.releases.find(item => item.id === id))
    },
  }
}
