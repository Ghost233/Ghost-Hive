// Owner in-repo parallel arrangement and manager roll-up (#161).
// Pure policy: no GitHub calls, no model output and no tool argument can grant authority.
// Real intake prerequisites remain authoritative; owner sequencing and executor advice are explicit, adjustable local scheduling.
import { randomUUID } from 'node:crypto'
import { parseIssueReference } from '../github-issue.js'
import { isSummaryIntake } from './convert.js'
import { isNoWorktreeMode, SHARED_DELIVERY_ALLOWED_KEYS, SHARED_DELIVERY_KEY_RE } from '../worktree.js'
import { canonicalRepoKey, extractPlanSummary } from './repo-issues.js'

export const COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/

export const OWNER_ARRANGEMENT_SCHEMA_VERSION = 1
export const DEFAULT_REWORK_BACKLOG_THRESHOLD = 2
export const EXECUTOR_ADVICE_KINDS = Object.freeze(['defer', 'resume', 'hold', 'priority', 'after', 'rework', 'note'])
export const SHARED_PART_MODES = Object.freeze(['parallel', 'contract-parallel', 'single-writer', 'wait-step'])
const COORDINATION_FORBIDDEN_FIELDS = new Set(['worktreePath', 'branch', 'path', 'baseCommit', 'repoPath', 'sessionId', 'ownerSessionId', 'spaceId'])
const TERMINAL_REWORK_STATUSES = new Set(['repaired', 'delivered', 'new-issue-recorded', 'completed', 'closed', 'done', 'resolved', 'cancelled', 'canceled', 'skipped'])

export class ArrangementError extends Error {
  constructor(code, message, details = null) {
    super(message)
    this.name = 'ArrangementError'
    this.code = code
    if (details && typeof details === 'object') Object.assign(this, details)
  }
}

function nonEmpty(value) { return typeof value === 'string' && value.trim() !== '' }
function finite(value, fallback = 0) { return typeof value === 'number' && Number.isFinite(value) ? value : fallback }
function uniqueStrings(values) { return [...new Set((Array.isArray(values) ? values : []).filter(nonEmpty).map(v => v.trim()))] }
function normalizeKey(ref) {
  const raw = typeof ref === 'string' ? ref.trim() : (ref && typeof ref.key === 'string' ? ref.key.trim() : '')
  if (/^github\.com\/[^/#]+\/[^/#]+#\d+$/.test(raw)) return raw
  if (!raw) return raw
  try { return parseIssueReference(raw).key } catch { /* preserve invalid input for fail-closed validation */ }
  return raw
}
function parseKey(key) {
  const match = /^([^#]+)#(\d+)$/.exec(String(key ?? '').trim())
  if (!match) return null
  return { repoKey: match[1], number: Number(match[2]), key: match[1] + '#' + match[2] }
}
function repoKeyOfRecord(record) {
  if (!record || typeof record !== 'object') return null
  if (nonEmpty(record.repoKey)) return record.repoKey
  for (const field of ['downstreamKey', 'originKey', 'mainKey', 'rootKey', 'issueKey']) {
    const parsed = parseKey(record[field])
    if (parsed) return parsed.repoKey
  }
  return null
}

function normalizeAdviceAfter(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw new ArrangementError('ADVICE_PAYLOAD_INVALID', '顺序建议需要非空 after 工单引用数组。')
  const keys = raw.map(value => {
    if (!nonEmpty(value)) throw new ArrangementError('ADVICE_PAYLOAD_INVALID', '顺序建议包含无效工单引用。')
    const key = normalizeKey(value)
    const parsed = parseKey(key)
    if (!parsed || !/^[^/#]+\/[^/#]+\/[^/#]+$/.test(parsed.repoKey) || !Number.isSafeInteger(parsed.number) || parsed.number < 1) throw new ArrangementError('ADVICE_PAYLOAD_INVALID', `顺序建议包含无效工单引用：${value}`)
    return parsed.key
  })
  if (new Set(keys).size !== keys.length) throw new ArrangementError('ADVICE_PAYLOAD_INVALID', '顺序建议 after 不应包含重复工单引用。')
  return keys
}

export function normalizeSharedPartKey(part) {
  if (!nonEmpty(part)) return ''
  return part.trim().replace(/^\.\//, '').replace(/\/{2,}/g, '/')
}

function normalizeCoordinationRef(raw, { repoKey = null, repoKeys = null, field = 'writer' } = {}) {
  if (!nonEmpty(raw)) throw new ArrangementError('COORDINATION_INVALID', `coordination.${field} 必须是同仓完整工单引用 owner/repo#N。`)
  const normalized = normalizeKey(raw)
  const parsed = parseKey(normalized)
  if (!parsed || !Number.isSafeInteger(parsed.number) || parsed.number < 1) {
    throw new ArrangementError('COORDINATION_INVALID', `coordination.${field} 引用无效：${String(raw)}`)
  }
  const canonicalTargetRepo = canonicalRepoKey(parsed.repoKey)
  const allowed = repoKeysSetOf({ repoKey, repoKeys })
  if (allowed.size > 0 && canonicalTargetRepo && !allowed.has(canonicalTargetRepo)) {
    throw new ArrangementError('OWNER_ARRANGE_CROSS_REPO_FORBIDDEN', `coordination.${field} 只能引用同一仓库工单。`)
  }
  return `${canonicalTargetRepo ?? parsed.repoKey}#${parsed.number}`
}

export function normalizeCoordinationEntry(raw, { repoKey = null, ticketKey = null, now = new Date().toISOString(), actorSessionId = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ArrangementError('COORDINATION_INVALID', 'coordination 每项必须是对象。')
  }
  for (const field of Object.keys(raw)) {
    if (COORDINATION_FORBIDDEN_FIELDS.has(field)) {
      throw new ArrangementError('COORDINATION_FORBIDDEN_FIELD', `coordination 不允许指定字段 ${field}（禁止模型指定路径、分支或身份字段）。`)
    }
  }
  const part = normalizeSharedPartKey(raw.part)
  if (!part || part.length > 160) {
    throw new ArrangementError('COORDINATION_INVALID', 'coordination.part 必须是非空共享部分标识（1–160 字符）。')
  }
  const mode = typeof raw.mode === 'string' ? raw.mode.trim() : ''
  if (!SHARED_PART_MODES.includes(mode)) {
    throw new ArrangementError('COORDINATION_INVALID', `不支持的共享部分协调方式：${String(raw.mode ?? '')}`)
  }
  const selfParsed = parseKey(ticketKey)
  const selfKey = selfParsed ? `${canonicalRepoKey(selfParsed.repoKey) ?? selfParsed.repoKey}#${selfParsed.number}` : null
  const writer = raw.writer !== undefined && raw.writer !== null && String(raw.writer).trim() !== ''
    ? normalizeCoordinationRef(raw.writer, { repoKey, field: 'writer' })
    : (mode === 'single-writer' ? (() => { throw new ArrangementError('COORDINATION_INVALID', `single-writer 协调（${part}）必须显式指定 writer 工单引用。`) })() : null)
  const waitFor = raw.waitFor !== undefined && raw.waitFor !== null && String(raw.waitFor).trim() !== ''
    ? normalizeCoordinationRef(raw.waitFor, { repoKey, field: 'waitFor' })
    : (mode === 'wait-step' ? (() => { throw new ArrangementError('COORDINATION_INVALID', `wait-step 协调（${part}）必须显式指定 waitFor 工单引用。`) })() : null)
  if (mode === 'wait-step' && selfKey && waitFor === selfKey) {
    throw new ArrangementError('COORDINATION_INVALID', `wait-step（${part}）的 waitFor 不能指向工单自身。`)
  }
  const handoffFrom = raw.handoffFrom !== undefined && raw.handoffFrom !== null && String(raw.handoffFrom).trim() !== ''
    ? normalizeCoordinationRef(raw.handoffFrom, { repoKey, field: 'handoffFrom' })
    : null
  const handoffCommitRaw = raw.handoffCommit !== undefined && raw.handoffCommit !== null ? String(raw.handoffCommit).trim() : ''
  if (handoffCommitRaw !== '' && !COMMIT_SHA_RE.test(handoffCommitRaw)) {
    throw new ArrangementError('COORDINATION_INVALID', `coordination.handoffCommit 必须是完整 40–64 位小写十六进制提交 SHA：${handoffCommitRaw}`)
  }
  const handoffCommit = handoffCommitRaw !== '' ? handoffCommitRaw : null
  const doNotModify = uniqueStrings(raw.doNotModify)
  const entry = {
    part,
    mode,
    ...(writer ? { writer } : {}),
    ...(waitFor ? { waitFor } : {}),
    ...(nonEmpty(raw.waitStep) ? { waitStep: raw.waitStep.trim() } : {}),
    ...(nonEmpty(raw.independentWork) ? { independentWork: raw.independentWork.trim() } : {}),
    ...(doNotModify.length > 0 ? { doNotModify } : {}),
    ...(nonEmpty(raw.resumeWhen) ? { resumeWhen: raw.resumeWhen.trim() } : {}),
    ...(nonEmpty(raw.contract) ? { contract: raw.contract.trim() } : {}),
    ...(nonEmpty(raw.reason) ? { reason: raw.reason.trim() } : {}),
    ...(handoffFrom ? { handoffFrom } : {}),
    ...(handoffCommit ? { handoffCommit } : {}),
    verified: raw.verified !== false,
    updatedAt: nonEmpty(raw.updatedAt) ? raw.updatedAt : now,
    ...(nonEmpty(actorSessionId ?? raw.decidedBy) ? { decidedBy: actorSessionId ?? raw.decidedBy } : {}),
  }
  return entry
}

export function normalizeTicketCoordination(raw, ctx = {}) {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) {
    throw new ArrangementError('COORDINATION_INVALID', 'coordination 必须是协调项数组。')
  }
  const entries = []
  const seenParts = new Set()
  for (const item of raw) {
    const entry = normalizeCoordinationEntry(item, ctx)
    if (seenParts.has(entry.part)) {
      throw new ArrangementError('COORDINATION_PART_DUPLICATE', `同一工单重复声明共享部分协调：${entry.part}`)
    }
    seenParts.add(entry.part)
    entries.push(entry)
  }
  return entries
}

export function isActiveCoordinatedTicket(ticket) {
  return Boolean(ticket && ticket.executable !== false && ticket.summary !== true && ticket.role !== 'summary' && ticket.included !== false && ticket.cancelled !== true)
}

function repoKeysSetOf({ repoKey = null, repoKeys = null } = {}) {
  const set = new Set()
  const primary = canonicalRepoKey(repoKey)
  if (primary) set.add(primary)
  for (const candidate of Array.isArray(repoKeys) ? repoKeys : []) {
    const normalized = canonicalRepoKey(candidate)
    if (normalized) set.add(normalized)
  }
  return set
}

function canonicalTicketKeyOf(ticket) {
  const parsed = parseKey(ticket?.key)
  if (!parsed) return ticket?.key ?? null
  return `${canonicalRepoKey(parsed.repoKey) ?? parsed.repoKey}#${parsed.number}`
}

function aliasIdentityOfKey(key, allowed) {
  const parsed = parseKey(key)
  if (!parsed) return String(key ?? '')
  const repo = canonicalRepoKey(parsed.repoKey) ?? parsed.repoKey
  if (allowed && allowed.size > 0 && allowed.has(repo)) return `__repo__#${parsed.number}`
  return `${repo}#${parsed.number}`
}

export function sameIssueKeyInRepo(left, right, repoKeys = null) {
  const allowed = repoKeys instanceof Set ? repoKeys : repoKeysSetOf({ repoKeys })
  const a = parseKey(left)
  const b = parseKey(right)
  if (!a || !b) return String(left ?? '') === String(right ?? '')
  const repoA = canonicalRepoKey(a.repoKey) ?? a.repoKey
  const repoB = canonicalRepoKey(b.repoKey) ?? b.repoKey
  if (repoA === repoB && a.number === b.number) return true
  return a.number === b.number && allowed.size > 0 && allowed.has(repoA) && allowed.has(repoB)
}

function collectActiveSingleWriterMap(arrangements, { repoKey = null, repoKeys = null } = {}) {
  const allowed = repoKeysSetOf({ repoKey, repoKeys })
  const byPart = new Map()
  for (const arrangement of Array.isArray(arrangements) ? arrangements : []) {
    if (!arrangement || typeof arrangement !== 'object') continue
    if (allowed.size > 0 && !allowed.has(canonicalRepoKey(arrangement.repoKey))) continue
    for (const ticket of Array.isArray(arrangement.tickets) ? arrangement.tickets : []) {
      if (!isActiveCoordinatedTicket(ticket)) continue
      const ticketKey = canonicalTicketKeyOf(ticket)
      for (const entry of Array.isArray(ticket.coordination) ? ticket.coordination : []) {
        if (!entry || entry.mode !== 'single-writer' || !entry.writer) continue
        const part = normalizeSharedPartKey(entry.part)
        const writerKey = normalizeCoordinationRef(entry.writer, { repoKey: arrangement.repoKey, repoKeys: [...allowed], field: 'writer' })
        const writerIdentity = aliasIdentityOfKey(writerKey, allowed)
        if (!byPart.has(part)) byPart.set(part, [])
        byPart.get(part).push({
          part,
          writerKey,
          writerIdentity,
          ticketKey,
          ticketIdentity: aliasIdentityOfKey(ticketKey, allowed),
          rootKey: arrangement.rootKey,
          arrangementId: arrangement.id,
          revision: arrangement.revision,
          spaceId: arrangement.spaceId,
          handoffFrom: entry.handoffFrom ?? null,
          handoffFromIdentity: entry.handoffFrom ? aliasIdentityOfKey(entry.handoffFrom, allowed) : null,
          handoffCommit: entry.handoffCommit ?? null,
          contract: entry.contract ?? null,
          entry,
        })
      }
    }
  }
  return byPart
}

function distinctWriters(claims) {
  const byId = new Map()
  for (const claim of claims) {
    if (!byId.has(claim.writerIdentity)) byId.set(claim.writerIdentity, claim.writerKey)
  }
  return byId
}

/** Validate repo-wide (same-root, cross-root, and alias) single-writer invariants and detect handoffs/releases. */
export function validateRepoCoordination({ candidateArrangement, allArrangements = [], repoKeys = null } = {}) {
  if (!candidateArrangement) return { handoffs: [], releases: [] }
  const allowed = repoKeysSetOf({ repoKey: candidateArrangement.repoKey, repoKeys })
  const listAll = Array.isArray(allArrangements) ? allArrangements : []
  const existingSelf = listAll.filter(item => item && item.rootKey === candidateArrangement.rootKey)
  const existingOthers = listAll.filter(item => item && item.rootKey !== candidateArrangement.rootKey)
  const previousMap = collectActiveSingleWriterMap(listAll, { repoKey: candidateArrangement.repoKey, repoKeys: [...allowed] })
  const previousSelfMap = collectActiveSingleWriterMap(existingSelf, { repoKey: candidateArrangement.repoKey, repoKeys: [...allowed] })
  const candidateMap = collectActiveSingleWriterMap([candidateArrangement], { repoKey: candidateArrangement.repoKey, repoKeys: [...allowed] })
  const otherMap = collectActiveSingleWriterMap(existingOthers, { repoKey: candidateArrangement.repoKey, repoKeys: [...allowed] })

  const handoffs = []
  const releases = []
  const seenHandoffKeys = new Set()
  const seenReleaseKeys = new Set()

  for (const [part, candidateClaims] of candidateMap.entries()) {
    const candidateByWriter = distinctWriters(candidateClaims)
    const candidateWriters = [...candidateByWriter.values()]
    if (candidateByWriter.size > 1) {
      throw new ArrangementError(
        'SHARED_PART_WRITER_CONFLICT',
        `共享部分 ${part} 在本安排内存在多个指定修改方：${candidateWriters.join('、')}；请改为单一修改方、约定接口后并行或仅等待重叠步骤。`,
        { part, writers: candidateWriters, rootKeys: [candidateArrangement.rootKey] },
      )
    }
    const requestedWriterId = [...candidateByWriter.keys()][0]
    const requestedWriter = candidateWriters[0]
    const otherClaims = otherMap.get(part) ?? []
    const otherByWriter = distinctWriters(otherClaims)
    const otherWriters = [...otherByWriter.values()]
    const priorAllClaims = previousMap.get(part) ?? []
    const priorByWriter = distinctWriters(priorAllClaims)
    const priorWriters = [...priorByWriter.values()]
    const handoffClaim = candidateClaims.find(claim => nonEmpty(claim.handoffFrom)) ?? null
    const normalizedHandoffFrom = handoffClaim ? handoffClaim.handoffFrom : null
    const normalizedHandoffFromId = handoffClaim ? handoffClaim.handoffFromIdentity : null

    if (otherByWriter.size > 0 && !otherByWriter.has(requestedWriterId)) {
      if (otherByWriter.size === 1 && normalizedHandoffFromId && otherByWriter.has(normalizedHandoffFromId)) {
        const fromWriter = otherByWriter.get(normalizedHandoffFromId)
        const key = `${part}::${normalizedHandoffFromId}->${requestedWriterId}`
        if (!seenHandoffKeys.has(key)) {
          seenHandoffKeys.add(key)
          handoffs.push({
            part,
            fromWriter,
            toWriter: requestedWriter,
            ...(handoffClaim?.handoffCommit ? { handoffCommit: handoffClaim.handoffCommit } : {}),
            ...(handoffClaim?.contract ? { contract: handoffClaim.contract } : {}),
            affectedOtherRoots: [...new Set(otherClaims.map(claim => claim.rootKey))],
            affectedTicketKeys: [...new Set(otherClaims.map(claim => claim.ticketKey))],
          })
        }
        continue
      }
      if (normalizedHandoffFromId && !otherByWriter.has(normalizedHandoffFromId)) {
        throw new ArrangementError(
          'SHARED_PART_HANDOFF_MISMATCH',
          `共享部分 ${part} 声明从 ${normalizedHandoffFrom} 交接，但当前实际修改方为 ${otherWriters.join('、')}。`,
          { part, holder: otherWriters[0], handoffFrom: normalizedHandoffFrom, requestedWriter },
        )
      }
      throw new ArrangementError(
        'SHARED_PART_WRITER_CONFLICT',
        `共享部分 ${part} 当前由 ${otherWriters.join('、')} 负责修改（${[...new Set(otherClaims.map(c => c.rootKey))].join('、')}）；${requestedWriter} 不能同时设为修改方。请引用原单结论继续独立步骤，或在原执行者停改并核对差异后显式交接（handoffFrom）。`,
        {
          part,
          holder: otherWriters[0],
          holders: otherWriters,
          requestedWriter,
          rootKeys: [...new Set(otherClaims.map(c => c.rootKey))],
        },
      )
    }

    // Same-root writer switch with explicit handoffFrom requires quiescence/diff verification too.
    if (otherByWriter.size === 0 && priorByWriter.size === 1 && !priorByWriter.has(requestedWriterId)) {
      const priorWriterId = [...priorByWriter.keys()][0]
      const priorWriter = priorWriters[0]
      if (normalizedHandoffFromId === priorWriterId) {
        const key = `${part}::${priorWriterId}->${requestedWriterId}`
        if (!seenHandoffKeys.has(key)) {
          seenHandoffKeys.add(key)
          handoffs.push({
            part,
            fromWriter: priorWriter,
            toWriter: requestedWriter,
            ...(handoffClaim?.handoffCommit ? { handoffCommit: handoffClaim.handoffCommit } : {}),
            ...(handoffClaim?.contract ? { contract: handoffClaim.contract } : {}),
            affectedOtherRoots: [],
            affectedTicketKeys: [...new Set(priorAllClaims.map(claim => claim.ticketKey))],
          })
        }
      } else {
        throw new ArrangementError(
          'SHARED_PART_WRITER_CONFLICT',
          `共享部分 ${part} 原先由 ${priorWriter} 负责修改；变更修改方必须先确认原执行者停改并核对差异，再显式传 handoffFrom。`,
          { part, holder: priorWriter, requestedWriter, rootKeys: [candidateArrangement.rootKey] },
        )
      }
    }
  }

  // Detect writer withdrawal / clearing / downgrade / ticket exclusion that would silently drop single-writer protection.
  for (const [part, priorSelfClaims] of previousSelfMap.entries()) {
    if (candidateMap.has(part)) continue
    const otherClaims = otherMap.get(part) ?? []
    const ownsWriter = priorSelfClaims.some(claim => claim.ticketIdentity === claim.writerIdentity)
    if (!ownsWriter && otherClaims.length > 0) continue
    const priorByWriter = distinctWriters(priorSelfClaims)
    for (const [writerId, writerKey] of priorByWriter.entries()) {
      const key = `${part}::${writerId}`
      if (seenReleaseKeys.has(key)) continue
      seenReleaseKeys.add(key)
      releases.push({
        part,
        fromWriter: writerKey,
        affectedOtherRoots: [...new Set(otherClaims.map(claim => claim.rootKey))],
        affectedTicketKeys: [...new Set(priorSelfClaims.map(claim => claim.ticketKey))],
      })
    }
  }

  const decisionEvents = collectRepoDecisionEvents(listAll, allowed)
  const verifiedHistory = new Set(decisionEvents.filter(e => e.type === 'handoff').map(e => `${e.part}::${e.commit}`))
  const currentHandoffCommits = new Set(
    handoffs
      .filter(h => COMMIT_SHA_RE.test(h.handoffCommit ?? ''))
      .map(h => `${normalizeSharedPartKey(h.part)}::${h.handoffCommit}`),
  )
  const priorSelfEntriesByTicket = new Map()
  for (const priorArr of existingSelf) {
    for (const priorTicket of Array.isArray(priorArr?.tickets) ? priorArr.tickets : []) {
      const priorId = aliasIdentityOfKey(canonicalTicketKeyOf(priorTicket), allowed)
      const set = priorSelfEntriesByTicket.get(priorId) ?? new Set()
      for (const priorEntry of Array.isArray(priorTicket?.coordination) ? priorTicket.coordination : []) {
        if (priorEntry?.handoffCommit && priorEntry?.mode === 'single-writer') {
          set.add(`${normalizeSharedPartKey(priorEntry.part)}::${priorEntry.handoffCommit}`)
        }
      }
      priorSelfEntriesByTicket.set(priorId, set)
    }
  }
  for (const ticket of Array.isArray(candidateArrangement.tickets) ? candidateArrangement.tickets : []) {
    if (!isActiveCoordinatedTicket(ticket)) continue
    const ticketId = aliasIdentityOfKey(canonicalTicketKeyOf(ticket), allowed)
    const priorSet = priorSelfEntriesByTicket.get(ticketId) ?? null
    for (const entry of Array.isArray(ticket.coordination) ? ticket.coordination : []) {
      if (!entry?.handoffCommit) continue
      const k = `${normalizeSharedPartKey(entry.part)}::${entry.handoffCommit}`
      const verifiedByCurrentHandoff = entry.mode === 'single-writer' && currentHandoffCommits.has(k)
      const preservedVerifiedCommit = entry.mode === 'single-writer' && Boolean(priorSet?.has(k)) && verifiedHistory.has(k)
      if (verifiedByCurrentHandoff || preservedVerifiedCommit) continue
      throw new ArrangementError(
        'SHARED_PART_HANDOFF_COMMIT_UNVERIFIED',
        `共享部分 ${entry.part} 声明的交接提交 ${entry.handoffCommit} 未经 Git 交接核验，不能作为交接证据。`,
        { part: entry.part, ticketKey: ticket.key, handoffCommit: entry.handoffCommit },
      )
    }
  }

  return { handoffs, releases }
}

/** Detect any active dual single-writer conflicts already present in the arrangement store (including repo aliases). */
export function findConflictingSharedPartWriters(allArrangements = [], { repoKey = null, repoKeys = null, ticketKey = null } = {}) {
  const allowed = repoKeysSetOf({ repoKey, repoKeys })
  const map = collectActiveSingleWriterMap(allArrangements, { repoKey, repoKeys: [...allowed] })
  const conflicts = []
  for (const [part, claims] of map.entries()) {
    const byWriter = distinctWriters(claims)
    if (byWriter.size <= 1) continue
    if (ticketKey) {
      const involved = claims.some(claim => sameIssueKeyInRepo(claim.ticketKey, ticketKey, allowed) || sameIssueKeyInRepo(claim.writerKey, ticketKey, allowed))
      if (!involved) continue
    }
    conflicts.push({
      part,
      writers: [...byWriter.values()],
      tickets: [...new Set(claims.map(claim => claim.ticketKey))],
      rootKeys: [...new Set(claims.map(claim => claim.rootKey))],
    })
  }
  return conflicts
}

/** Return the first active partial-sync hold overlapping the given repo alias set and ticket/parts. */
export function findMatchingCoordinationSyncHold(holds = [], { repoKey = null, repoKeys = null, ticketKey = null, parts = null } = {}) {
  const allowed = repoKeysSetOf({ repoKey, repoKeys })
  const partSet = Array.isArray(parts) && parts.length > 0 ? new Set(parts.map(normalizeSharedPartKey)) : null
  for (const hold of Array.isArray(holds) ? holds : []) {
    if (!hold || typeof hold !== 'object') continue
    const holdRepos = repoKeysSetOf({ repoKey: hold.repoKey, repoKeys: hold.repoKeys })
    const repoOverlap = allowed.size === 0 || [...allowed].some(key => holdRepos.has(key))
    if (!repoOverlap) continue
    const ticketMatch = ticketKey
      ? (Array.isArray(hold.tickets) && hold.tickets.some(item => sameIssueKeyInRepo(item, ticketKey, new Set([...allowed, ...holdRepos]))))
      : false
    const partMatch = partSet
      ? (Array.isArray(hold.parts) && hold.parts.some(item => partSet.has(normalizeSharedPartKey(item))))
      : false
    if (ticketMatch || partMatch) return hold
  }
  return null
}

function addActiveIssuePaths(tokens, issue) {
  for (const p of issue?.scope?.declared ?? []) {
    const norm = normalizeSharedPartKey(p)
    if (norm) tokens.add(norm)
  }
  for (const entry of issue?.changes?.uncommitted ?? []) {
    const norm = normalizeSharedPartKey(entry?.path)
    if (norm) tokens.add(norm)
  }
  for (const p of issue?.changes?.committedFiles ?? []) {
    const norm = normalizeSharedPartKey(p)
    if (norm) tokens.add(norm)
  }
  for (const p of issue?.changes?.candidateFiles ?? []) {
    const norm = normalizeSharedPartKey(p)
    if (norm) tokens.add(norm)
  }
}

function tokensOfTargetTicket(ticket, activeByKey) {
  const tokens = new Set()
  addActiveIssuePaths(tokens, activeByKey.get(canonicalTicketKeyOf(ticket)))
  for (const coord of Array.isArray(ticket?.coordination) ? ticket.coordination : []) {
    const norm = normalizeSharedPartKey(coord?.part)
    if (norm) tokens.add(norm)
  }
  return tokens
}

function tokensOfPeerIssue(peer, arrangedTicket) {
  const tokens = new Set()
  addActiveIssuePaths(tokens, peer)
  const coords = arrangedTicket?.coordination ?? peer?.arrangement?.coordination ?? []
  for (const coord of Array.isArray(coords) ? coords : []) {
    const norm = normalizeSharedPartKey(coord?.part)
    if (norm) tokens.add(norm)
  }
  return tokens
}

function fileMatchesPart(file, part) {
  const normFile = normalizeSharedPartKey(file)
  const normPart = normalizeSharedPartKey(part)
  if (!normFile || !normPart) return false
  if (normFile === normPart) return true
  const cleanFile = normFile.replace(/\/+$/, '')
  const cleanPart = normPart.replace(/\/+$/, '')
  if (!cleanFile || !cleanPart) return false
  if (cleanFile === cleanPart) return true
  return cleanFile.startsWith(cleanPart + '/')
}

/**
 * Pure check for actual changed files (committed/candidate/uncommitted) against:
 * - active coordination sync holds,
 * - conflicting single-writer claims,
 * - plan doNotModify markers and peer single-writer ownership,
 * - undeclared overlaps with other active same-repo tickets' actual diffs or declared scopes.
 * Independent files outside peer overlap never pause integration.
 */
export function checkTicketDiffOverlap({
  ticketKey,
  changedFiles = [],
  planRecord = null,
  activeIssues = [],
  allArrangements = [],
  syncHolds = [],
  repoKey = null,
  repoKeys = null,
} = {}) {
  const allowed = repoKeysSetOf({ repoKey, repoKeys })
  const canonicalSelf = canonicalTicketKeyOf({ key: ticketKey })
  const selfIdentity = aliasIdentityOfKey(canonicalSelf, allowed)
  const files = uniqueStrings((Array.isArray(changedFiles) ? changedFiles : []).map(normalizeSharedPartKey))

  const syncHold = findMatchingCoordinationSyncHold(syncHolds, { repoKey, repoKeys: [...allowed], ticketKey: canonicalSelf, parts: files })
  if (syncHold) {
    return {
      blocked: true,
      code: 'COORDINATION_SYNC_INCOMPLETE',
      reason: `共享部分（${(syncHold.parts ?? []).join('、') || '未知'}）多单计划同步未完成（失败：${syncHold.failedTicket ?? '未知'}），重查完成前暂停集成。`,
      syncHold,
      writerConflicts: [],
      doNotModifyViolations: [],
      undeclaredOverlaps: [],
      outOfDeclaredScope: [],
      overlappingFiles: files,
      peers: [...new Set(syncHold.tickets ?? [])],
      preserved: true,
    }
  }

  const writerConflicts = findConflictingSharedPartWriters(allArrangements, { repoKey, repoKeys: [...allowed], ticketKey: canonicalSelf })
  if (writerConflicts.length > 0) {
    const first = writerConflicts[0]
    return {
      blocked: true,
      code: 'SHARED_PART_WRITER_CONFLICT',
      reason: `共享部分 ${first.part} 存在冲突的多个修改方（${first.writers.join('、')}），保留双方成果并暂停集成，等待负责人确认处理方。`,
      syncHold: null,
      writerConflicts,
      doNotModifyViolations: [],
      undeclaredOverlaps: [],
      outOfDeclaredScope: [],
      overlappingFiles: files.filter(file => fileMatchesPart(file, first.part)),
      peers: [...new Set(first.tickets ?? [])].filter(key => !sameIssueKeyInRepo(key, canonicalSelf, allowed)),
      preserved: true,
    }
  }

  const arrangedById = new Map()
  for (const arrangement of Array.isArray(allArrangements) ? allArrangements : []) {
    if (allowed.size > 0 && !allowed.has(canonicalRepoKey(arrangement?.repoKey))) continue
    for (const ticket of Array.isArray(arrangement?.tickets) ? arrangement.tickets : []) {
      if (!isActiveCoordinatedTicket(ticket)) continue
      arrangedById.set(aliasIdentityOfKey(canonicalTicketKeyOf(ticket), allowed), ticket)
    }
  }
  const selfTicket = arrangedById.get(selfIdentity) ?? null
  const selfCoords = Array.isArray(selfTicket?.coordination) ? selfTicket.coordination : []
  const planSummary = planRecord ? extractPlanSummary(planRecord, canonicalSelf) : null
  const declaredScope = Array.isArray(planSummary?.declaredScope) ? planSummary.declaredScope.map(normalizeSharedPartKey).filter(Boolean) : []
  const planDoNotModify = Array.isArray(planSummary?.doNotModify) ? planSummary.doNotModify.map(normalizeSharedPartKey).filter(Boolean) : []

  const doNotModifyViolations = []
  const seenDoNot = new Set()
  const pushDoNot = (file, part, source, owner = null) => {
    const k = `${file}::${part}::${source}::${owner ?? ''}`
    if (seenDoNot.has(k)) return
    seenDoNot.add(k)
    doNotModifyViolations.push({ file, part, source, ...(owner ? { owner } : {}) })
  }

  for (const file of files) {
    for (const forbidden of planDoNotModify) {
      if (fileMatchesPart(file, forbidden)) pushDoNot(file, forbidden, 'plan-do-not-modify')
    }
    for (const entry of selfCoords) {
      for (const forbidden of entry?.doNotModify ?? []) {
        if (fileMatchesPart(file, forbidden)) pushDoNot(file, normalizeSharedPartKey(forbidden), 'coordination-do-not-modify', entry.writer ?? entry.waitFor ?? null)
      }
      if (entry?.mode === 'single-writer' && entry.writer && !sameIssueKeyInRepo(entry.writer, canonicalSelf, allowed) && fileMatchesPart(file, entry.part)) {
        pushDoNot(file, normalizeSharedPartKey(entry.part), 'single-writer-owned-by-peer', entry.writer)
      }
      if (entry?.mode === 'wait-step' && entry.waitFor && fileMatchesPart(file, entry.part)) {
        pushDoNot(file, normalizeSharedPartKey(entry.part), 'wait-step-pending-peer', entry.waitFor)
      }
    }
  }

  const singleWriterMap = collectActiveSingleWriterMap(allArrangements, { repoKey, repoKeys: [...allowed] })
  for (const [part, claims] of singleWriterMap.entries()) {
    const otherWriters = [...distinctWriters(claims).values()].filter(w => !sameIssueKeyInRepo(w, canonicalSelf, allowed))
    if (otherWriters.length === 0) continue
    for (const file of files) {
      if (fileMatchesPart(file, part)) pushDoNot(file, part, 'repo-single-writer-owned-by-peer', otherWriters[0])
    }
  }

  const undeclaredOverlaps = []
  const seenUndeclared = new Set()
  for (const peer of Array.isArray(activeIssues) ? activeIssues : []) {
    const peerParsed = parseKey(peer?.issueKey)
    if (!peerParsed) continue
    const peerId = aliasIdentityOfKey(`${canonicalRepoKey(peerParsed.repoKey) ?? peerParsed.repoKey}#${peerParsed.number}`, allowed)
    if (peerId === selfIdentity) continue
    const peerTicket = arrangedById.get(peerId) ?? null
    const peerTokens = tokensOfPeerIssue(peer, peerTicket)
    for (const file of files) {
      const matchedToken = [...peerTokens].find(token => fileMatchesPart(file, token) || fileMatchesPart(token, file))
      if (!matchedToken) continue
      const covering = selfCoords.find(coord => coord?.verified !== false && (fileMatchesPart(file, coord.part) || fileMatchesPart(matchedToken, coord.part)))
      const allowedByCoord = Boolean(covering && (
        covering.mode === 'parallel'
        || covering.mode === 'contract-parallel'
        || (covering.mode === 'single-writer' && covering.writer && sameIssueKeyInRepo(covering.writer, canonicalSelf, allowed))
      ))
      if (allowedByCoord) continue
      const k = `${file}::${peer.issueKey}`
      if (seenUndeclared.has(k)) continue
      seenUndeclared.add(k)
      undeclaredOverlaps.push({
        file,
        peerIssueKey: peer.issueKey,
        peerPart: matchedToken,
        peerOwnership: peer.ownership?.kind ?? 'unknown',
      })
    }
  }

  const outOfDeclaredScope = declaredScope.length > 0
    ? files.filter(file => !declaredScope.some(scopePart => fileMatchesPart(file, scopePart)))
    : []

  const overlappingFiles = [...new Set([
    ...doNotModifyViolations.map(v => v.file),
    ...undeclaredOverlaps.map(v => v.file),
  ])].sort()
  const peers = [...new Set([
    ...doNotModifyViolations.map(v => v.owner).filter(Boolean),
    ...undeclaredOverlaps.map(v => v.peerIssueKey).filter(Boolean),
  ])].sort()
  const blocked = doNotModifyViolations.length > 0 || undeclaredOverlaps.length > 0
  const reasonParts = []
  if (doNotModifyViolations.length > 0) {
    reasonParts.push(`改动触及暂不改/他人负责的共享部分：${[...new Set(doNotModifyViolations.map(v => v.file))].join(', ')}`)
  }
  if (undeclaredOverlaps.length > 0) {
    reasonParts.push(`发现未申报的实际差异重叠：${[...new Set(undeclaredOverlaps.map(v => `${v.file} <-> ${v.peerIssueKey}`))].join('; ')}`)
  }
  return {
    blocked,
    code: blocked ? 'SHARED_PART_OVERLAP_PAUSED' : null,
    reason: blocked ? `${reasonParts.join('；')}。已保留双方成果并暂停相关步骤集成，请先在 Issue 说明原因并由负责人确认处理方。` : null,
    syncHold: null,
    writerConflicts: [],
    doNotModifyViolations,
    undeclaredOverlaps,
    outOfDeclaredScope,
    overlappingFiles,
    peers,
    preserved: true,
  }
}

function collectTicketRelationRefs(ticket, intake, allowed) {
  const refs = new Set()
  const addRef = value => {
    if (!nonEmpty(value)) return
    const normalized = normalizeKey(value)
    const parsed = parseKey(normalized)
    if (!parsed) return
    refs.add(aliasIdentityOfKey(`${canonicalRepoKey(parsed.repoKey) ?? parsed.repoKey}#${parsed.number}`, allowed))
  }
  for (const dep of Array.isArray(ticket?.after) ? ticket.after : []) addRef(dep)
  for (const dep of Array.isArray(ticket?.prerequisites) ? ticket.prerequisites : []) addRef(dep)
  for (const dep of Array.isArray(intake?.dependencies) ? intake.dependencies : []) addRef(dep)
  if (ticket?.sharedDelivery?.fromIssue) addRef(ticket.sharedDelivery.fromIssue)
  return refs
}

function collectCoordinationPartMap(ticket, allowed) {
  const byPart = new Map()
  for (const entry of Array.isArray(ticket?.coordination) ? ticket.coordination : []) {
    const part = normalizeSharedPartKey(entry?.part)
    if (!part) continue
    const refs = new Set()
    for (const field of ['writer', 'waitFor', 'handoffFrom']) {
      if (!nonEmpty(entry[field])) continue
      const parsed = parseKey(normalizeKey(entry[field]))
      if (parsed) refs.add(aliasIdentityOfKey(`${canonicalRepoKey(parsed.repoKey) ?? parsed.repoKey}#${parsed.number}`, allowed))
    }
    byPart.set(part, { entry, refs })
  }
  return byPart
}

/**
 * Identify earlier merged tickets in the same iteration that require a cross-requirement
 * trial merge with the current ticket — covering both file overlaps and persisted
 * coordination relations across disjoint files (shared part, writer/waitFor/handoffFrom,
 * handoff decisions, owner `after` sequence, plan prerequisites, sharedDelivery, or a
 * coordination part matching the peer's affected files). Independent tickets return [].
 */
export function findRelatedMergedTickets({
  ticketKey,
  changedFiles = [],
  mergedBefore = [],
  allArrangements = [],
  repoKey = null,
  repoKeys = null,
  intake = null,
  intakeStore = null,
} = {}) {
  const allowed = repoKeysSetOf({ repoKey, repoKeys })
  const canonicalSelf = canonicalTicketKeyOf({ key: ticketKey })
  const selfIdentity = aliasIdentityOfKey(canonicalSelf, allowed)
  const selfFiles = uniqueStrings((Array.isArray(changedFiles) ? changedFiles : []).map(normalizeSharedPartKey))
  const selfFileSet = new Set(selfFiles)

  const arrangedById = new Map()
  const handoffLinks = new Map()
  const addHandoffLink = (leftId, rightId, part) => {
    if (!leftId || !rightId || leftId === rightId) return
    const key = leftId === selfIdentity ? rightId : (rightId === selfIdentity ? leftId : null)
    if (!key) return
    if (!handoffLinks.has(key)) handoffLinks.set(key, new Set())
    handoffLinks.get(key).add(part ? `handoff:${part}` : 'handoff')
  }

  for (const arrangement of Array.isArray(allArrangements) ? allArrangements : []) {
    if (allowed.size > 0 && !allowed.has(canonicalRepoKey(arrangement?.repoKey))) continue
    for (const ticket of Array.isArray(arrangement?.tickets) ? arrangement.tickets : []) {
      if (!isActiveCoordinatedTicket(ticket)) continue
      arrangedById.set(aliasIdentityOfKey(canonicalTicketKeyOf(ticket), allowed), ticket)
    }
    for (const decision of Array.isArray(arrangement?.decisions) ? arrangement.decisions : []) {
      if (decision?.type !== 'shared-part-handoff' || !Array.isArray(decision.handoffs)) continue
      for (const handoff of decision.handoffs) {
        if (!handoff) continue
        const part = normalizeSharedPartKey(handoff.part)
        const fromId = nonEmpty(handoff.fromWriter) ? aliasIdentityOfKey(normalizeKey(handoff.fromWriter), allowed) : null
        const toId = nonEmpty(handoff.toWriter) ? aliasIdentityOfKey(normalizeKey(handoff.toWriter), allowed) : null
        addHandoffLink(fromId, toId, part)
        for (const affectedKey of Array.isArray(handoff.affectedTicketKeys) ? handoff.affectedTicketKeys : []) {
          const affectedId = aliasIdentityOfKey(normalizeKey(affectedKey), allowed)
          addHandoffLink(fromId, affectedId, part)
          addHandoffLink(toId, affectedId, part)
        }
      }
    }
  }

  const selfTicket = arrangedById.get(selfIdentity) ?? null
  const selfCoordParts = collectCoordinationPartMap(selfTicket, allowed)
  const selfRelationRefs = collectTicketRelationRefs(selfTicket, intake, allowed)

  // Keep only the latest merged record per issue identity so superseded repair merges are not re-verified.
  const latestByIdentity = new Map()
  for (const previous of Array.isArray(mergedBefore) ? mergedBefore : []) {
    if (!previous || typeof previous !== 'object') continue
    const prevKey = nonEmpty(previous.issueKey) ? previous.issueKey : (previous.repoKey && Number.isSafeInteger(previous.number) ? `${previous.repoKey}#${previous.number}` : null)
    if (!prevKey) continue
    const prevId = aliasIdentityOfKey(normalizeKey(prevKey), allowed)
    if (!prevId || prevId === selfIdentity) continue
    latestByIdentity.set(prevId, { merge: previous, prevKey, prevId })
  }

  const related = []
  for (const { merge, prevKey, prevId } of latestByIdentity.values()) {
    const prevFiles = uniqueStrings((Array.isArray(merge.checks?.affectedFiles) ? merge.checks.affectedFiles : []).map(normalizeSharedPartKey))
    const overlap = prevFiles.filter(file => selfFileSet.has(file))
    const reasons = []
    const addReason = reason => { if (!reasons.includes(reason)) reasons.push(reason) }

    if (overlap.length > 0) addReason('file-overlap')

    const prevTicket = arrangedById.get(prevId) ?? null
    const prevIntake = typeof intakeStore?.getTakeover === 'function'
      ? intakeStore.getTakeover({ repoKey: merge.repoKey, number: merge.number })
      : null
    const prevCoordParts = collectCoordinationPartMap(prevTicket, allowed)
    const prevRelationRefs = collectTicketRelationRefs(prevTicket, prevIntake, allowed)

    for (const [part, info] of selfCoordParts.entries()) {
      if (prevCoordParts.has(part)) addReason(`shared-part:${part}`)
      if (info.refs.has(prevId)) addReason(`coordination-ref:${part}`)
      if (prevFiles.some(file => fileMatchesPart(file, part))) addReason(`affected-part:${part}`)
    }
    for (const [part, info] of prevCoordParts.entries()) {
      if (info.refs.has(selfIdentity)) addReason(`coordination-ref:${part}`)
      if (selfFiles.some(file => fileMatchesPart(file, part))) addReason(`affected-part:${part}`)
    }
    for (const handoffReason of handoffLinks.get(prevId) ?? []) addReason(handoffReason)

    if (selfRelationRefs.has(prevId) || prevRelationRefs.has(selfIdentity)) {
      const selfAfter = (Array.isArray(selfTicket?.after) ? selfTicket.after : []).some(dep => aliasIdentityOfKey(normalizeKey(dep), allowed) === prevId)
      const prevAfter = (Array.isArray(prevTicket?.after) ? prevTicket.after : []).some(dep => aliasIdentityOfKey(normalizeKey(dep), allowed) === selfIdentity)
      if (selfAfter || prevAfter) addReason('owner-sequence')

      const selfShared = selfTicket?.sharedDelivery?.fromIssue && aliasIdentityOfKey(normalizeKey(selfTicket.sharedDelivery.fromIssue), allowed) === prevId
      const prevShared = prevTicket?.sharedDelivery?.fromIssue && aliasIdentityOfKey(normalizeKey(prevTicket.sharedDelivery.fromIssue), allowed) === selfIdentity
      if (selfShared || prevShared) addReason('shared-delivery')

      if (!selfAfter && !prevAfter && !selfShared && !prevShared) addReason('prerequisite')
    }

    if (reasons.length > 0) {
      related.push({
        merge,
        issueKey: prevKey,
        overlap,
        reasons,
      })
    }
  }
  return related
}

function collectRepoDecisionEvents(allArrangements, allowed) {
  const events = []
  const list = Array.isArray(allArrangements) ? allArrangements : []
  for (let arrIdx = 0; arrIdx < list.length; arrIdx += 1) {
    const arrangement = list[arrIdx]
    if (!arrangement || typeof arrangement !== 'object') continue
    if (allowed.size > 0 && !allowed.has(canonicalRepoKey(arrangement.repoKey))) continue
    const decisions = Array.isArray(arrangement.decisions) ? arrangement.decisions : []
    for (let decIdx = 0; decIdx < decisions.length; decIdx += 1) {
      const decision = decisions[decIdx]
      if (!decision || typeof decision !== 'object') continue
      if (decision.type === 'shared-part-handoff' && Array.isArray(decision.handoffs)) {
        for (const handoff of decision.handoffs) {
          if (!handoff || handoff.settled !== true) continue
          const part = normalizeSharedPartKey(handoff.part)
          if (!part) continue
          const commit = COMMIT_SHA_RE.test(handoff.handoffCommit ?? '')
            ? handoff.handoffCommit
            : (COMMIT_SHA_RE.test(handoff.head ?? '') ? handoff.head : null)
          if (!commit) continue
          const at = nonEmpty(handoff.verifiedAt) ? handoff.verifiedAt : (nonEmpty(decision.at) ? decision.at : '')
          const fromId = handoff.fromWriter ? aliasIdentityOfKey(normalizeKey(handoff.fromWriter), allowed) : null
          const toId = handoff.toWriter ? aliasIdentityOfKey(normalizeKey(handoff.toWriter), allowed) : null
          if (!toId) continue
          events.push({
            type: 'handoff',
            arrIdx,
            decIdx,
            at,
            part,
            fromWriter: handoff.fromWriter ?? null,
            fromId,
            toWriter: handoff.toWriter,
            toId,
            commit,
            contract: handoff.contract ?? null,
            eventKey: `${part}::${fromId ?? ''}::${toId}::${commit}::${at}`,
          })
        }
      } else if (decision.type === 'shared-part-release' && Array.isArray(decision.releases)) {
        for (const rel of decision.releases) {
          if (!rel || rel.settled !== true) continue
          const part = normalizeSharedPartKey(rel.part)
          if (!part) continue
          const fromId = rel.fromWriter ? aliasIdentityOfKey(normalizeKey(rel.fromWriter), allowed) : null
          if (!fromId) continue
          const at = nonEmpty(rel.verifiedAt) ? rel.verifiedAt : (nonEmpty(decision.at) ? decision.at : '')
          events.push({
            type: 'release',
            arrIdx,
            decIdx,
            at,
            part,
            fromId,
          })
        }
      }
    }
  }
  return events
}

function isEventAfter(candidate, target, allEventsByKey) {
  if (candidate.at && target.at && candidate.at > target.at) return true
  if (candidate.arrIdx === target.arrIdx && candidate.decIdx > target.decIdx) return true
  const copies = allEventsByKey.get(target.eventKey) ?? []
  return copies.some(copy => copy.arrIdx === candidate.arrIdx && candidate.decIdx > copy.decIdx)
}

/** Collect required verified, unreleased handoff commits that a receiving ticket's actual Git baseline must contain. */
export function requiredHandoffCommitsForTicket({ ticketKey, allArrangements = [], repoKey = null, repoKeys = null } = {}) {
  const allowed = repoKeysSetOf({ repoKey, repoKeys })
  const canonicalSelf = canonicalTicketKeyOf({ key: ticketKey })
  const selfId = aliasIdentityOfKey(canonicalSelf, allowed)
  const events = collectRepoDecisionEvents(allArrangements, allowed)
  const handoffsByKey = new Map()
  for (const event of events) {
    if (event.type !== 'handoff') continue
    const list = handoffsByKey.get(event.eventKey) ?? []
    list.push(event)
    handoffsByKey.set(event.eventKey, list)
  }
  const requirements = []
  const seen = new Set()
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event.type !== 'handoff' || event.toId !== selfId) continue
    const superseded = events.some(other => {
      if (other.part !== event.part) return false
      const clearsSelf = (other.type === 'release' && other.fromId === selfId)
        || (other.type === 'handoff' && other.fromId === selfId)
        || (other.type === 'handoff' && other.toId === selfId && other.eventKey !== event.eventKey)
      return clearsSelf && isEventAfter(other, event, handoffsByKey)
    })
    if (superseded) continue
    const key = `${event.part}::${event.commit}`
    if (seen.has(key)) continue
    seen.add(key)
    requirements.push({
      part: event.part,
      fromWriter: event.fromWriter,
      commit: event.commit,
      contract: event.contract,
      source: 'verified-handoff-decision',
    })
  }
  return requirements
}

/** Pure overlap assessment comparing declared scopes, uncommitted changes, and coordination parts across same-root and cross-root tickets. */
export function assessSharedPartCoordination({ targetTickets = [], activeIssues = [], allArrangements = [], repoKey = null, repoKeys = null } = {}) {
  const allowed = repoKeysSetOf({ repoKey, repoKeys })
  const activeByKey = new Map()
  for (const item of Array.isArray(activeIssues) ? activeIssues : []) {
    const parsed = parseKey(item?.issueKey)
    if (!parsed) continue
    activeByKey.set(aliasIdentityOfKey(`${canonicalRepoKey(parsed.repoKey) ?? parsed.repoKey}#${parsed.number}`, allowed), item)
  }
  const arrangedByKey = new Map()
  for (const arrangement of Array.isArray(allArrangements) ? allArrangements : []) {
    if (allowed.size > 0 && !allowed.has(canonicalRepoKey(arrangement?.repoKey))) continue
    for (const ticket of Array.isArray(arrangement?.tickets) ? arrangement.tickets : []) {
      if (!isActiveCoordinatedTicket(ticket)) continue
      arrangedByKey.set(aliasIdentityOfKey(canonicalTicketKeyOf(ticket), allowed), ticket)
    }
  }
  const items = []
  const seenPairs = new Set()
  for (const target of Array.isArray(targetTickets) ? targetTickets : []) {
    if (!isActiveCoordinatedTicket(target)) continue
    const targetKey = canonicalTicketKeyOf(target)
    const targetId = aliasIdentityOfKey(targetKey, allowed)
    const targetTokens = tokensOfTargetTicket({ ...target, key: targetId }, activeByKey)
    const targetCoordList = Array.isArray(target.coordination) ? target.coordination : []

    for (const [peerId, peer] of activeByKey.entries()) {
      if (peerId === targetId) continue
      const peerKey = peer.issueKey
      const pairKey = `${targetKey}<->${peerKey}`
      if (seenPairs.has(pairKey)) continue
      const peerTicket = arrangedByKey.get(peerId) ?? null
      const peerTokens = tokensOfPeerIssue(peer, peerTicket)
      const overlapSet = new Set()
      for (const targetToken of targetTokens) {
        for (const peerToken of peerTokens) {
          if (fileMatchesPart(targetToken, peerToken) || fileMatchesPart(peerToken, targetToken)) {
            overlapSet.add(fileMatchesPart(peerToken, targetToken) ? peerToken : targetToken)
          }
        }
      }
      const overlappingParts = [...overlapSet].sort()
      const unknownPeer = peer?.verification?.needsVerification === true
      if (overlappingParts.length === 0 && !unknownPeer) continue
      seenPairs.add(pairKey)
      const uncovered = overlappingParts.filter(part => !targetCoordList.some(tc => tc?.verified !== false && fileMatchesPart(part, tc.part)))
      const coordinated = overlappingParts.length > 0 && uncovered.length === 0
      const matchedDecisions = []
      const seenDecisionParts = new Set()
      for (const part of overlappingParts) {
        const covering = targetCoordList.find(tc => tc?.verified !== false && fileMatchesPart(part, tc.part))
          ?? targetCoordList.find(tc => fileMatchesPart(part, tc.part))
        if (!covering) continue
        const key = normalizeSharedPartKey(covering.part)
        if (seenDecisionParts.has(key)) continue
        seenDecisionParts.add(key)
        matchedDecisions.push(covering)
      }
      items.push({
        ticketKey: targetKey,
        peerIssueKey: peer.issueKey,
        peerOwnership: peer.ownership?.kind ?? 'unknown',
        peerParentKey: peer.ownership?.parentKey ?? null,
        status: coordinated ? 'coordinated' : 'needs-verification',
        overlappingParts,
        uncoveredParts: uncovered,
        peerUnknown: unknownPeer,
        autoWholeTicketDependency: false,
        suggestedModes: coordinated ? [] : [...SHARED_PART_MODES],
        decisions: matchedDecisions.map(c => ({
          part: c.part,
          mode: c.mode,
          ...(c.writer ? { writer: c.writer } : {}),
          ...(c.waitFor ? { waitFor: c.waitFor } : {}),
          ...(c.waitStep ? { waitStep: c.waitStep } : {}),
          ...(c.doNotModify?.length ? { doNotModify: c.doNotModify } : {}),
          ...(c.resumeWhen ? { resumeWhen: c.resumeWhen } : {}),
        })),
        note: coordinated
          ? '已登记共享部分分工，未自动写成整单依赖。'
          : (overlappingParts.length > 0
            ? '检测到疑似重叠（同文件不同逻辑可并行，不同文件也可能共用同一规则），请负责人核实并明确协调方式；不自动写成整单依赖。'
            : '对方计划或工作树状态未知，须核实后再推定无冲突。'),
      })
    }
  }
  return {
    items,
    summary: {
      total: items.length,
      coordinatedCount: items.filter(item => item.status === 'coordinated').length,
      needsVerificationCount: items.filter(item => item.status === 'needs-verification').length,
      unknownPeerCount: items.filter(item => item.peerUnknown).length,
      autoWholeTicketDependency: false,
    },
  }
}

export function normalizeSharedDeliveryOption(raw, { repoKey = null, ticketKey = null } = {}) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ArrangementError('SHARED_DELIVERY_INVALID', 'sharedDelivery 参数必须是对象。')
  }
  for (const field of Object.keys(raw)) {
    if (!SHARED_DELIVERY_ALLOWED_KEYS.has(field)) {
      throw new ArrangementError('SHARED_DELIVERY_FORBIDDEN_FIELD', `sharedDelivery 不允许指定字段 ${field}（禁止模型指定路径、分支或底层标识）。`)
    }
  }
  const mode = raw.mode ?? 'serial'
  if (!['serial', 'parallel', 'independent'].includes(mode)) {
    throw new ArrangementError('SHARED_DELIVERY_INVALID', `不支持的共享交付模式：${String(mode)}`)
  }
  let key = null
  if (raw.key !== undefined && raw.key !== null) {
    if (typeof raw.key !== 'string' || !SHARED_DELIVERY_KEY_RE.test(raw.key)) {
      throw new ArrangementError('SHARED_DELIVERY_INVALID', 'sharedDelivery.key 必须是安全标识（字母数字开头，仅含字母数字与 ._:-，长度 1–80）。')
    }
    key = raw.key
  }
  let fromIssue = null
  if (raw.fromIssue !== undefined && raw.fromIssue !== null) {
    if (typeof raw.fromIssue === 'number') {
      if (!Number.isSafeInteger(raw.fromIssue) || raw.fromIssue <= 0) {
        throw new ArrangementError('SHARED_DELIVERY_INVALID', 'sharedDelivery.fromIssue 必须是正整数工单号。')
      }
      fromIssue = raw.fromIssue
    } else if (typeof raw.fromIssue === 'string' && raw.fromIssue.trim() !== '') {
      const parsed = parseIssueReference(raw.fromIssue.trim().replace(/^github\.com\//, ''))
      if (repoKey && parsed.repoKey !== repoKey) {
        throw new ArrangementError('OWNER_ARRANGE_CROSS_REPO_FORBIDDEN', 'sharedDelivery.fromIssue 只能引用同一仓库工单。')
      }
      fromIssue = parsed.number
    } else {
      throw new ArrangementError('SHARED_DELIVERY_INVALID', 'sharedDelivery.fromIssue 必须是正整数工单号或同仓完整引用。')
    }
    const self = parseKey(ticketKey)
    if (self && self.number === fromIssue) {
      throw new ArrangementError('SHARED_DELIVERY_INVALID', 'sharedDelivery.fromIssue 不能指向工单自身。')
    }
  }
  if (mode === 'serial' && !key && fromIssue === null) {
    throw new ArrangementError('SHARED_DELIVERY_INVALID', '串行共享工作树必须指定 key 或 fromIssue。')
  }
  return { mode, ...(key ? { key } : {}), ...(fromIssue !== null ? { fromIssue } : {}) }
}

/** Count unfinished rework items in the same space+repo; terminal records and other repos never throttle. */
export function countOpenRework(records, { spaceId = null, repoKey = null } = {}) {
  const list = Array.isArray(records) ? records : []
  return list.filter(record => {
    if (!record || typeof record !== 'object') return false
    if (record.open === false || record.closed === true || record.resolvedAt || record.completedAt) return false
    const status = String(record.status ?? 'open').toLowerCase()
    if (TERMINAL_REWORK_STATUSES.has(status)) return false
    if (spaceId && record.spaceId && record.spaceId !== spaceId) return false
    const recordRepo = repoKeyOfRecord(record)
    if (repoKey && recordRepo && recordRepo !== repoKey) return false
    if (repoKey && !recordRepo && record.repoKey === undefined) return false
    return true
  }).length
}

function normalizePolicy(policy = {}, previous = null) {
  const source = { ...(previous ?? {}), ...(policy ?? {}) }
  const thresholdRaw = source.reworkBacklogThreshold ?? source.threshold
  const threshold = Number.isFinite(thresholdRaw) && thresholdRaw >= 0 ? Math.floor(thresholdRaw) : DEFAULT_REWORK_BACKLOG_THRESHOLD
  return {
    reworkBacklogThreshold: threshold,
    throttleNewOnBacklog: source.throttleNewOnBacklog !== false,
  }
}

export function normalizeArrangementTicket(input, { rootKey = null, repoKey = null, sequence = 0, now = new Date().toISOString() } = {}) {
  const key = normalizeKey(input?.key ?? input?.reference)
  const parsed = parseKey(key)
  if (!parsed) throw new ArrangementError('ARRANGEMENT_TICKET_INVALID', '安排项必须带完整工单引用 owner/repo#N。')
  const ticketRepo = input?.repoKey ?? parsed.repoKey
  if (repoKey && ticketRepo !== repoKey) throw new ArrangementError('OWNER_ARRANGE_CROSS_REPO_FORBIDDEN', '仓内安排只能包含原仓库的工单，不得改变跨仓契约。')
  const isSummary = input?.summary === true || input?.role === 'summary'
  const prerequisites = uniqueStrings(input?.prerequisites ?? input?.dependencies)
  const details = (Array.isArray(input?.prerequisiteDetails) ? input.prerequisiteDetails : Array.isArray(input?.dependencyDetails) ? input.dependencyDetails : []).filter(item => item && nonEmpty(item.key)).map(item => ({
    key: item.key, status: item.status ?? 'unknown', reason: item.reason ?? null, ...(item.evidence !== undefined ? { evidence: structuredClone(item.evidence) } : {}),
  }))
  const kind = input?.kind === 'rework' || input?.rework === true ? 'rework' : 'child'
  const rawAfter = input?.after ?? input?.dependsOn
  if (rawAfter !== undefined && rawAfter !== null && !Array.isArray(rawAfter)) throw new ArrangementError('ARRANGEMENT_TICKET_INVALID', '安排顺序 after 必须是工单引用数组。')
  const after = (rawAfter ?? []).map(value => {
    if (!nonEmpty(value)) throw new ArrangementError('ARRANGEMENT_TICKET_INVALID', '安排顺序包含无效工单引用。')
    const normalized = normalizeKey(value)
    const parsedAfter = parseKey(normalized)
    if (!parsedAfter || !/^[^/#]+\/[^/#]+\/[^/#]+$/.test(parsedAfter.repoKey) || !Number.isSafeInteger(parsedAfter.number) || parsedAfter.number < 1) throw new ArrangementError('ARRANGEMENT_TICKET_INVALID', `安排顺序包含无效工单引用：${value}`)
    return parsedAfter.key
  })
  const noWorktree = isNoWorktreeMode(input)
  const sharedDelivery = normalizeSharedDeliveryOption(input?.sharedDelivery, { repoKey: ticketRepo, ticketKey: parsed.key })
  if (sharedDelivery && noWorktree) {
    throw new ArrangementError('SHARED_WORKTREE_NOWORKTREE_CONFLICT', `${parsed.key} 处于 noWorktree 模式，与共享工作树互斥。`)
  }
  const coordination = normalizeTicketCoordination(input?.coordination, { repoKey: ticketRepo, ticketKey: parsed.key, now })
  return {
    key: parsed.key,
    repoKey: ticketRepo,
    number: parsed.number,
    title: typeof input?.title === 'string' ? input.title : null,
    role: isSummary ? 'summary' : (input?.role === 'root' ? 'root' : 'child'),
    summary: isSummary,
    executable: !isSummary,
    included: input?.included !== false && input?.excluded !== true,
    cancelled: input?.cancelled === true,
    relation: input?.relation ?? (key === rootKey ? 'root' : 'child'),
    parentKey: input?.parentKey ?? rootKey,
    summaryKey: input?.summaryKey ?? rootKey,
    prerequisites,
    dependenciesMissing: uniqueStrings(input?.dependenciesMissing),
    prerequisiteDetails: details,
    after: uniqueStrings(after),
    priority: finite(input?.priority, 0),
    sequence: Number.isSafeInteger(input?.sequence) ? input.sequence : sequence,
    hold: input?.hold === true,
    holdReason: input?.hold === true ? (input?.holdReason ?? input?.note ?? '负责人暂缓') : null,
    kind,
    readyToStart: input?.readyToStart ?? input?.readiness?.readyToStart ?? (input?.blocked === true ? false : null),
    readinessBlockers: uniqueStrings(input?.readinessBlockers ?? input?.readiness?.blockers),
    executableScope: input?.executableScope ?? null,
    ...(noWorktree ? { noWorktree: true } : {}),
    ...(sharedDelivery ? { sharedDelivery } : {}),
    ...(coordination !== undefined ? { coordination } : {}),
    plannedAt: input?.plannedAt ?? now,
    updatedAt: input?.updatedAt ?? now,
    note: input?.note ?? null,
  }
}

export function createOwnerArrangement({ spaceId, repoKey, rootKey, rootTitle = null, ownerId = null, ownerSessionId = null, managerSessionId = null, tickets = [], policy = {}, now = new Date().toISOString(), id = null } = {}) {
  if (!nonEmpty(spaceId) || !nonEmpty(repoKey) || !nonEmpty(rootKey)) throw new ArrangementError('ARRANGEMENT_INVALID', '安排需要空间、仓库与原工单。')
  const rootParsed = parseKey(rootKey)
  if (!rootParsed || rootParsed.repoKey !== repoKey) throw new ArrangementError('OWNER_ARRANGE_CROSS_REPO_FORBIDDEN', '汇总原单必须属于原仓库。')
  const input = Array.isArray(tickets) ? tickets : []
  const hasRoot = input.some(ticket => normalizeKey(ticket?.key ?? ticket?.reference) === rootKey)
  const rootTicket = hasRoot ? [] : [{ key: rootKey, repoKey, number: rootParsed.number, title: rootTitle, role: 'summary', summary: true, executable: false, relation: 'root', parentKey: null }]
  const normalized = [...rootTicket, ...input].map((ticket, index) => normalizeArrangementTicket({ ...ticket, summaryKey: rootKey, ...(normalizeKey(ticket?.key ?? ticket?.reference) === rootKey ? { role: 'summary', summary: true, executable: false, parentKey: null, relation: 'root' } : {}) }, { rootKey, repoKey, sequence: index, now }))
  const seen = new Set()
  for (const ticket of normalized) {
    if (seen.has(ticket.key)) throw new ArrangementError('ARRANGEMENT_TICKET_DUPLICATE', `安排项重复：${ticket.key}`)
    seen.add(ticket.key)
  }
  const children = normalized.filter(ticket => ticket.key !== rootKey)
  if (children.length === 0) throw new ArrangementError('OWNER_ARRANGE_CHILDREN_REQUIRED', '至少需要一项独立下级任务；正式子单先按授权拆分或接管。')
  const rootItem = normalized.find(ticket => ticket.key === rootKey)
  rootItem.executable = false; rootItem.summary = true; rootItem.role = 'summary'; rootItem.included = true; rootItem.cancelled = false; rootItem.hold = false; rootItem.after = []
  validateAfterGraph(normalized)
  validateSharedDeliveryLinks(normalized)
  return {
    id: id ?? 'arrangement-' + randomUUID(), schemaVersion: OWNER_ARRANGEMENT_SCHEMA_VERSION,
    spaceId, repoKey, rootKey, rootTitle: rootTitle ?? rootItem.title ?? null,
    ownerId, ownerSessionId, managerSessionId,
    revision: 1, createdAt: now, updatedAt: now,
    policy: normalizePolicy(policy), tickets: normalized.map((ticket, index) => ({ ...ticket, sequence: index })),
    advice: [], decisions: [], receipts: [],
  }
}

function validateAfterGraph(tickets) {
  const byKey = new Map(tickets.map(ticket => [ticket.key, ticket]))
  for (const ticket of tickets) {
    for (const after of ticket.after ?? []) {
      if (!byKey.has(after)) throw new ArrangementError('ARRANGEMENT_AFTER_UNKNOWN', `安排顺序引用了不在本安排内的工单：${after}`)
      if (after === ticket.key) throw new ArrangementError('ARRANGEMENT_AFTER_CYCLE', `安排顺序出现循环：${ticket.key}`)
      const target = byKey.get(after)
      if (target.executable !== true || target.summary === true || target.role === 'summary' || target.included !== true || target.cancelled === true) {
        throw new ArrangementError('ARRANGEMENT_AFTER_UNEXECUTABLE', `安排顺序不能指向汇总单或不可执行工单：${after}`)
      }
    }
  }
  const visiting = new Set(), done = new Set()
  const visit = key => {
    if (done.has(key)) return
    if (visiting.has(key)) throw new ArrangementError('ARRANGEMENT_AFTER_CYCLE', `安排顺序出现循环，涉及 ${key}`)
    visiting.add(key)
    for (const predecessor of byKey.get(key)?.after ?? []) visit(predecessor)
    visiting.delete(key); done.add(key)
  }
  for (const ticket of tickets) visit(ticket.key)
}

function validateSharedDeliveryLinks(tickets) {
  const byNumber = new Map(tickets.map(ticket => [ticket.number, ticket]))
  for (const ticket of tickets) {
    if (!ticket.sharedDelivery) continue
    if (ticket.noWorktree === true) {
      throw new ArrangementError('SHARED_WORKTREE_NOWORKTREE_CONFLICT', `${ticket.key} 处于 noWorktree 模式，与共享工作树互斥。`)
    }
    if (ticket.sharedDelivery.fromIssue !== undefined && ticket.sharedDelivery.fromIssue !== null) {
      const target = byNumber.get(ticket.sharedDelivery.fromIssue)
      if (!target) continue
      if (target.key === ticket.key) throw new ArrangementError('SHARED_DELIVERY_INVALID', 'sharedDelivery.fromIssue 不能指向工单自身。')
      if (target.executable !== true || target.summary === true || target.role === 'summary' || target.cancelled === true) {
        throw new ArrangementError('SHARED_DELIVERY_INVALID', `sharedDelivery.fromIssue 不能指向汇总单或已取消工单：${target.key}`)
      }
      if (target.noWorktree === true) {
        throw new ArrangementError('SHARED_WORKTREE_NOWORKTREE_CONFLICT', `${target.key} 处于 noWorktree 模式，不能作为共享工作树来源。`)
      }
      if (ticket.sharedDelivery.mode === 'serial' && target.sharedDelivery?.mode === 'independent') {
        throw new ArrangementError('SHARED_WORKTREE_INDEPENDENT_DELIVERY', `${target.key} 标记为独立交付，不能作为串行共享工作树来源。`)
      }
    }
  }
}

export function updateOwnerArrangement({ arrangement, actorSessionId = null, note = null, adjustments = [], policy = null, now = new Date().toISOString() } = {}) {
  if (!arrangement || !Array.isArray(arrangement.tickets)) throw new ArrangementError('ARRANGEMENT_NOT_FOUND', '没有可调整的负责人安排。')
  const next = structuredClone(arrangement)
  const byKey = new Map(next.tickets.map(ticket => [ticket.key, ticket]))
  const changes = []
  for (const adjustment of Array.isArray(adjustments) ? adjustments : []) {
    const ref = normalizeKey(adjustment?.reference ?? adjustment?.key)
    const ticket = byKey.get(ref)
    if (!ticket) throw new ArrangementError('ARRANGEMENT_TICKET_NOT_FOUND', `${ref || '未知工单'} 不在本次负责人安排内，不能调整。`)
    if (ticket.key === next.rootKey) throw new ArrangementError('SUMMARY_NOT_EXECUTABLE', '主管分配的原单承担汇总，不进入执行安排；请调整其下级任务。')
    const coordComparable = list => Array.isArray(list) && list.length > 0
      ? [...list].sort((a, b) => a.part.localeCompare(b.part)).map(({ updatedAt: _u, decidedBy: _d, ...rest }) => rest)
      : null
    const before = { after: [...ticket.after], priority: ticket.priority, hold: ticket.hold, kind: ticket.kind, included: ticket.included, cancelled: ticket.cancelled === true, sharedDelivery: ticket.sharedDelivery ?? null, coordination: coordComparable(ticket.coordination), noWorktree: ticket.noWorktree === true, note: ticket.note }
    if (adjustment.after !== undefined) ticket.after = uniqueStrings(adjustment.after).map(normalizeKey)
    if (adjustment.priority !== undefined) {
      if (!Number.isFinite(adjustment.priority)) throw new ArrangementError('ARRANGEMENT_PRIORITY_INVALID', '人工优先级必须是有限数字。')
      ticket.priority = adjustment.priority
    }
    if (adjustment.hold !== undefined) { ticket.hold = adjustment.hold === true; ticket.holdReason = ticket.hold ? (adjustment.holdReason ?? adjustment.note ?? '负责人暂缓') : null }
    if (adjustment.kind !== undefined) { if (!['child', 'rework'].includes(adjustment.kind)) throw new ArrangementError('ARRANGEMENT_KIND_INVALID', '任务类别只能是普通或返修。'); ticket.kind = adjustment.kind }
    if (adjustment.cancelled !== undefined) ticket.cancelled = adjustment.cancelled === true
    if (adjustment.excluded !== undefined || adjustment.included !== undefined) {
      const include = adjustment.excluded === true ? false : adjustment.included !== false
      ticket.included = include
      if (!include) ticket.excludeReason = adjustment.note ?? adjustment.excludeReason ?? '负责人暂不安排'
      else ticket.excludeReason = null
    } else if (adjustment.exclude === true) { ticket.included = false; ticket.excludeReason = adjustment.note ?? '负责人暂不安排' }
    if (adjustment.note !== undefined) ticket.note = adjustment.note
    if (adjustment.noWorktree !== undefined) {
      if (adjustment.noWorktree === true) ticket.noWorktree = true
      else delete ticket.noWorktree
    }
    if (adjustment.sharedDelivery !== undefined) {
      const normalizedShared = normalizeSharedDeliveryOption(adjustment.sharedDelivery, { repoKey: ticket.repoKey, ticketKey: ticket.key })
      if (normalizedShared) ticket.sharedDelivery = normalizedShared
      else delete ticket.sharedDelivery
    }
    if (adjustment.coordination !== undefined) {
      const normalizedCoord = normalizeTicketCoordination(adjustment.coordination, { repoKey: ticket.repoKey, ticketKey: ticket.key, now, actorSessionId })
      if (normalizedCoord && normalizedCoord.length > 0) ticket.coordination = normalizedCoord
      else delete ticket.coordination
    }
    if (ticket.sharedDelivery && ticket.noWorktree === true) {
      throw new ArrangementError('SHARED_WORKTREE_NOWORKTREE_CONFLICT', `${ticket.key} 处于 noWorktree 模式，与共享工作树互斥。`)
    }
    ticket.updatedAt = now
    const after = { after: ticket.after, priority: ticket.priority, hold: ticket.hold, kind: ticket.kind, included: ticket.included, cancelled: ticket.cancelled === true, sharedDelivery: ticket.sharedDelivery ?? null, coordination: coordComparable(ticket.coordination), noWorktree: ticket.noWorktree === true, note: ticket.note }
    if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ ticketKey: ticket.key, before, after })
  }
  if (policy !== null && policy !== undefined) {
    const beforePolicy = next.policy
    next.policy = normalizePolicy(policy, next.policy)
    if (JSON.stringify(beforePolicy) !== JSON.stringify(next.policy)) changes.push({ policy: { before: beforePolicy, after: next.policy } })
  }
  validateAfterGraph(next.tickets)
  validateSharedDeliveryLinks(next.tickets)
  if (changes.length === 0) return { ...arrangement, changed: false }
  next.revision = (Number.isSafeInteger(arrangement.revision) ? arrangement.revision : 1) + 1
  next.updatedAt = now
  next.decisions = [...(next.decisions ?? []), { id: 'decision-' + randomUUID(), type: 'owner-adjustment', actorSessionId, note, changes, at: now }]
  return { ...next, changed: true }
}

export function recordExecutorAdvice({ arrangement, ticketKey, authorSessionId, kind, note = null, payload = {}, now = new Date().toISOString(), id = null } = {}) {
  if (!arrangement || !Array.isArray(arrangement.advice)) throw new ArrangementError('ARRANGEMENT_NOT_FOUND', '没有可建议的负责人安排。')
  if (!EXECUTOR_ADVICE_KINDS.includes(kind)) throw new ArrangementError('ADVICE_KIND_INVALID', `未知建议类别：${kind}`)
  if (!nonEmpty(authorSessionId)) throw new ArrangementError('EXECUTOR_SESSION_REQUIRED', '建议必须来自已登记的执行会话。')
  const ticket = arrangement.tickets.find(item => item.key === ticketKey)
  if (!ticket || ticket.key === arrangement.rootKey) throw new ArrangementError('ARRANGEMENT_TICKET_NOT_FOUND', '只能对本安排内的执行子单提出建议。')
  const safePayload = structuredClone(payload && typeof payload === 'object' ? payload : {})
  if (kind === 'priority' && !Number.isFinite(safePayload.priority)) throw new ArrangementError('ADVICE_PAYLOAD_INVALID', '优先级建议需要有限的 priority。')
  if (kind === 'after') {
    const after = normalizeAdviceAfter(safePayload.after)
    const probe = structuredClone(arrangement)
    const proposed = probe.tickets.find(item => item.key === ticketKey)
    proposed.after = after
    validateAfterGraph(probe.tickets)
    safePayload.after = after
  }
  const next = structuredClone(arrangement)
  const advice = { id: id ?? 'advice-' + randomUUID(), ticketKey, authorSessionId, kind, note, payload: safePayload, status: 'pending', createdAt: now, updatedAt: now, resolvedAt: null, resolvedBy: null, resolution: null, resolutionNote: null }
  next.advice.push(advice); next.updatedAt = now
  return { ...next, adviceEntry: structuredClone(advice) }
}

export function applyExecutorAdvice({ arrangement, adviceId, decision, actorSessionId, note = null, now = new Date().toISOString() } = {}) {
  if (!arrangement || !Array.isArray(arrangement.advice)) throw new ArrangementError('ARRANGEMENT_NOT_FOUND', '没有可复核的负责人安排。')
  if (!['accept', 'reject'].includes(decision)) throw new ArrangementError('ADVICE_DECISION_INVALID', '只支持采纳或拒绝执行者建议。')
  if (!nonEmpty(actorSessionId)) throw new ArrangementError('OWNER_SESSION_REQUIRED', '建议复核必须来自已登记负责人。')
  const existing = arrangement.advice.find(item => item.id === adviceId)
  if (!existing) throw new ArrangementError('ADVICE_NOT_FOUND', '找不到该执行者建议。')
  if (existing.status !== 'pending') throw new ArrangementError('ADVICE_ALREADY_RESOLVED', `该建议已处理（${existing.status}），不重复应用。`)
  const next = structuredClone(arrangement)
  const advice = next.advice.find(item => item.id === adviceId)
  const ticket = next.tickets.find(item => item.key === advice.ticketKey)
  if (!ticket) throw new ArrangementError('ARRANGEMENT_TICKET_NOT_FOUND', '建议对应的任务已不在安排内。')
  const applied = []
  if (decision === 'accept') {
    if (advice.kind === 'defer' || advice.kind === 'hold') { ticket.hold = true; ticket.holdReason = advice.note ?? '执行者建议暂缓，经负责人采纳'; applied.push('hold') }
    if (advice.kind === 'resume') { ticket.hold = false; ticket.holdReason = null; applied.push('resume') }
    if (advice.kind === 'priority') {
      const priority = advice.payload?.priority
      if (!Number.isFinite(priority)) throw new ArrangementError('ADVICE_PAYLOAD_INVALID', '优先级建议需要有限的 priority。')
      ticket.priority = priority; applied.push('priority')
    }
    if (advice.kind === 'after') {
      const after = normalizeAdviceAfter(advice.payload?.after)
      ticket.after = after; applied.push('after')
    }
    if (advice.kind === 'rework') { ticket.kind = 'rework'; applied.push('rework') }
    if (advice.kind === 'note') { applied.push('note') }
    validateAfterGraph(next.tickets)
  }
  advice.status = decision === 'accept' ? 'accepted' : 'rejected'
  advice.resolvedAt = now; advice.resolvedBy = actorSessionId; advice.resolution = decision; advice.resolutionNote = note; advice.applied = applied
  ticket.updatedAt = now
  // Only a real applied scheduling change bumps the arrangement revision.
  next.updatedAt = now
  next.decisions = [...(next.decisions ?? []), { id: 'decision-' + randomUUID(), type: 'executor-advice', adviceId, actorSessionId, decision, applied, note, at: now }]
  return { ...next, adviceEntry: structuredClone(advice), changed: decision === 'accept' && applied.some(item => item !== 'note') }
}

function planLookup(intakeStore) {
  if (!intakeStore) return null
  let records = []
  try { if (typeof intakeStore.listTakeovers === 'function') records = intakeStore.listTakeovers() ?? [] } catch { records = [] }
  const items = new Map()
  for (const record of records) for (const item of record?.plan?.items ?? []) if (item?.key) items.set(item.key, { item, record })
  return items
}
function dependencyUnresolved(ticket, item) {
  const prerequisites = uniqueStrings(item ? item.dependencies : ticket.prerequisites)
  const missing = uniqueStrings(item ? item.dependenciesMissing : ticket.dependenciesMissing)
  const details = Array.isArray(item?.dependencyDetails) ? item.dependencyDetails : (ticket.prerequisiteDetails ?? [])
  const detailByKey = new Map(details.filter(detail => detail?.key).map(detail => [detail.key, detail]))
  const waiting = []
  for (const key of prerequisites) {
    const detail = detailByKey.get(key)
    // A real prerequisite is satisfied only by verified ready evidence; absent detail is unknown, never success.
    if (detail?.status !== 'ready') waiting.push({ key, kind: 'prerequisite', status: detail?.status ?? 'unknown', reason: detail?.reason ?? '真实前置尚未核实满足（取消、误关或原因不明不视为成功）' })
  }
  for (const key of missing) {
    const detail = detailByKey.get(key)
    waiting.push({ key, kind: 'missing-prerequisite', status: detail?.status ?? 'unknown', reason: detail?.reason ?? '前置依赖未完整读取或无法核实，仅相关单等待' })
  }
  return waiting
}
function executionResultOf(execution) {
  if (!execution) return { state: 'none', usable: false, result: null }
  const deliveries = Array.isArray(execution.deliveries) ? execution.deliveries : []
  const activeDelivery = deliveries.find(delivery => !delivery?.superseded && ['accepted', 'unknown'].includes(delivery?.status) && delivery.endSeq == null)
  const heldSeat = Array.isArray(execution.seats) && execution.seats.at(-1)?.status === 'held'
  if (activeDelivery || heldSeat) return { state: 'running', usable: false, result: null, execution }
  const usableDelivery = deliveries.filter(delivery => delivery && !delivery.superseded && delivery.status === 'observed' && Number.isSafeInteger(delivery.endSeq) && delivery.endKind === 'completed').at(-1)
  if (usableDelivery) {
    const reply = usableDelivery.delivery ?? usableDelivery.result ?? null
    const summary = nonEmpty(usableDelivery.summary) ? usableDelivery.summary
      : nonEmpty(usableDelivery.resultSummary) ? usableDelivery.resultSummary
      : (typeof reply === 'string' ? reply : nonEmpty(reply?.summary) ? reply.summary : nonEmpty(execution.resultSummary) ? execution.resultSummary : null)
    return { state: 'result-ready', usable: true, result: {
      deliveryId: usableDelivery.id ?? null, sessionId: usableDelivery.sessionId ?? execution.sessionId ?? null,
      status: usableDelivery.status, endKind: usableDelivery.endKind, endSeq: usableDelivery.endSeq, completedAt: usableDelivery.observedAt ?? usableDelivery.completedAt ?? null,
      summary, response: reply && typeof reply === 'object' ? structuredClone(reply) : null,
      commit: usableDelivery.commit ?? reply?.commit ?? execution.headCommit ?? execution.candidateCommit ?? execution.candidate?.commit ?? null,
      worktreePath: execution.worktreePath ?? null, branch: execution.branch ?? null,
    }, execution }
  }
  if (deliveries.length > 0 || (Array.isArray(execution.seats) && execution.seats.length > 0)) return { state: 'result-incomplete', usable: false, result: null, execution }
  return { state: 'starting', usable: false, result: null, execution }
}

export function evaluateOwnerArrangement({ arrangement, intakeStore = null, executionStore = null, reworkStore = null, now = new Date().toISOString(), reworkBacklogThreshold = null, backlogOverride = null } = {}) {
  if (!arrangement || !Array.isArray(arrangement.tickets)) throw new ArrangementError('ARRANGEMENT_NOT_FOUND', '没有可评估的负责人安排。')
  const policy = normalizePolicy(arrangement.policy)
  const lookup = planLookup(intakeStore)
  const reworks = typeof reworkStore?.list === 'function' ? reworkStore.list() : Array.isArray(reworkStore) ? reworkStore : []
  const backlogCount = Number.isSafeInteger(backlogOverride) && backlogOverride >= 0 ? backlogOverride : countOpenRework(reworks, { spaceId: arrangement.spaceId, repoKey: arrangement.repoKey })
  const threshold = Number.isSafeInteger(reworkBacklogThreshold) && reworkBacklogThreshold >= 0 ? reworkBacklogThreshold : policy.reworkBacklogThreshold
  const throttled = policy.throttleNewOnBacklog && threshold > 0 && backlogCount >= threshold
  const ticketByKey = new Map(arrangement.tickets.map(ticket => [ticket.key, ticket]))
  const evalByKey = new Map()
  const inProgress = new Set()
  const resolve = key => {
    if (evalByKey.has(key)) return evalByKey.get(key)
    if (inProgress.has(key)) { const cycle = { ...(ticketByKey.get(key) ?? { key }), state: 'blocked', allowed: false, code: 'CYCLE_IN_OWNER_SEQUENCE', reason: '负责人安排顺序出现循环，等待修正。' }; evalByKey.set(key, cycle); return cycle }
    inProgress.add(key)
    const ticket = ticketByKey.get(key)
    if (!ticket) { inProgress.delete(key); return null }
    const current = lookup?.get(key)?.item ?? null
    const base = { ...ticket, execution: null, result: null, waitingFor: [], updatedFromIntake: Boolean(current) }
    const evaluate = () => {
      if (!ticket.included) return { state: 'excluded', allowed: false, code: 'OWNER_EXCLUDED', reason: ticket.excludeReason ?? '负责人已将本单排除在当前安排之外，仍保留原工单归属。' }
      if (ticket.cancelled || current?.cancelled === true || (lookup && current && current.included === false && current.role !== 'gap')) return { state: 'cancelled', allowed: false, code: 'TICKET_CANCELLED', reason: current?.reason ?? '工单已从当前执行范围取消，不派发。' }
      if (ticket.key === arrangement.rootKey || ticket.summary || ticket.role === 'summary' || isSummaryIntake(current)) return { state: 'summary-rollup-only', allowed: false, code: 'SUMMARY_NOT_EXECUTABLE', reason: '汇总工单只接收并展示下级结果，不建立执行会话或工作树，不重复执行。' }
      if (lookup && !current) return { state: 'blocked', allowed: false, code: 'ARRANGEMENT_ITEM_OUT_OF_SCOPE', reason: '该单已不在原安排的当前接管范围内；保留独立归属，需负责人重新核实。' }
      const execution = typeof executionStore?.getByIssue === 'function' ? executionStore.getByIssue(ticket.repoKey, ticket.number) : null
      const executionResult = executionResultOf(execution)
      if (execution) {
        const projection = { execution: { id: execution.id ?? null, sessionId: execution.sessionId ?? null, status: execution.status ?? null, worktreePath: execution.worktreePath ?? null, rework: execution.rework === true || execution.mode === 'rework' }, result: executionResult.result }
        if (executionResult.state === 'result-ready') return { ...projection, state: 'result-ready', allowed: false, code: 'ALREADY_DELIVERED', reason: '已有可用的原生完成结果，不重复派发；结果供主管汇总。' }
        if (executionResult.state === 'running') return { ...projection, state: 'running', allowed: false, code: 'IN_FLIGHT', reason: '执行仍在运行或占用席位，不重复派发。' }
        if (executionResult.state === 'starting') return { ...projection, state: 'running', allowed: false, code: 'IN_FLIGHT', reason: '已有执行现场，等待原生证据，不重复派发。' }
        return { ...projection, state: 'result-incomplete', allowed: false, code: 'EXECUTION_INCOMPLETE', reason: '已有执行记录但没有可用的完成结果（可能等待、被拒、中止或人工停止）；不自动重派。' }
      }
      if (ticket.hold) return { state: 'owner-held', allowed: false, code: 'OWNER_HELD', reason: ticket.holdReason ?? '负责人暂缓派发；原生结果和其他单不受影响。' }
      const waiting = dependencyUnresolved(ticket, current)
      if (current) {
        const scope = current.executableScope
        const readyStart = current.readiness?.readyToStart
        if (waiting.length === 0 && (scope === 'takeover-blocked' || readyStart === false)) {
          const blockers = Array.isArray(current.readiness?.blockers) && current.readiness.blockers.length ? current.readiness.blockers : (Array.isArray(current.missing) ? current.missing : [])
          return { state: 'not-ready', allowed: false, code: 'START_CONDITIONS_NOT_MET', reason: '基础开工条件未满足：' + (blockers.join('；') || '等待授权或仓库条件') }
        }
      } else if (ticket.readyToStart === false || ticket.executableScope === 'takeover-blocked') {
        return { state: 'not-ready', allowed: false, code: 'START_CONDITIONS_NOT_MET', reason: '基础开工条件未满足：' + (ticket.readinessBlockers.join('；') || '等待授权或仓库条件') }
      }
      if (waiting.length > 0) return { state: 'waiting-prerequisite', allowed: false, code: 'PREREQUISITE_NOT_SATISFIED', reason: waiting.map(item => `${item.key}：${item.reason}`).join('；'), waitingFor: waiting }
      const waitingAfter = []
      for (const predecessor of ticket.after ?? []) {
        const state = resolve(predecessor)
        if (state?.state !== 'result-ready') waitingAfter.push({ key: predecessor, kind: 'owner-sequence', status: state?.state ?? 'unknown', reason: `准备接手 ${predecessor}，但尚未取得该前置的可用完成结果（当前：${state?.state ?? '不在安排内'}）` })
      }
      if (waitingAfter.length > 0) return { state: 'waiting-prerequisite', allowed: false, code: 'WAITING_OWNER_SEQUENCE', reason: waitingAfter.map(item => item.reason).join('；'), waitingFor: waitingAfter }
      return { state: 'dispatchable', allowed: true, code: 'READY', reason: '独立条件已满足，可与其他就绪单并行派发。' }
    }
    let outcome = evaluate()
    if (outcome.state === 'dispatchable' && throttled && ticket.kind !== 'rework') outcome = { state: 'throttled-new', allowed: false, code: 'REWORK_BACKLOG', reason: `仓内已有 ${backlogCount} 项未完成返修（阈值 ${threshold}），暂缓派发新单；在跑任务、返修和合规续做不受影响。` }
    const evaluated = { ...base, ...outcome }
    inProgress.delete(key); evalByKey.set(key, evaluated); return evaluated
  }
  const tickets = arrangement.tickets.map(ticket => resolve(ticket.key))
  const dispatchable = tickets.filter(ticket => ticket.allowed).sort((a, b) => (b.priority - a.priority) || (a.sequence - b.sequence)).map(ticket => ticket.key)
  return {
    ...arrangement,
    evaluatedAt: now, tickets, dispatchable,
    backlog: { count: backlogCount, threshold, throttled, enabled: policy.throttleNewOnBacklog },
    counts: {
      total: tickets.length, dispatchable: dispatchable.length,
      waiting: tickets.filter(t => t.state === 'waiting-prerequisite' || t.state === 'throttled-new' || t.state === 'not-ready' || t.state === 'owner-held').length,
      running: tickets.filter(t => t.state === 'running').length,
      resultReady: tickets.filter(t => t.state === 'result-ready').length,
      summary: tickets.filter(t => t.state === 'summary-rollup-only').length,
    },
  }
}

/** Scheduler seam: only narrow hard holds. Existing scheduler gates resume/authorization/capacity unchanged. */
export function arrangementHoldOfEntry(evaluation, entry, execution = null) {
  if (!evaluation || !entry?.key) return null
  const ticket = (evaluation.tickets ?? []).find(item => item.key === entry.key)
  if (!ticket) return null
  const hold = (reason, code = ticket.code, detail = ticket.reason) => ({ reason, code, detail, ...(ticket.waitingFor?.length ? { waitingFor: ticket.waitingFor } : {}) })
  if (ticket.state === 'summary-rollup-only') return { reason: 'summary-rollup-only', code: ticket.code, detail: ticket.reason }
  if (ticket.state === 'excluded') return { reason: 'owner-excluded', code: ticket.code, detail: ticket.reason }
  if (ticket.state === 'owner-held') return { reason: 'owner-held', code: ticket.code, detail: ticket.reason }
  if (ticket.state === 'throttled-new') return { reason: 'rework-backlog', code: ticket.code, detail: ticket.reason }
  if (ticket.state === 'waiting-prerequisite' && !execution) return { reason: 'arrangement-prerequisite', code: ticket.code, detail: ticket.reason, waitingFor: ticket.waitingFor }
  if (ticket.state === 'cancelled') return hold('ticket-cancelled')
  if (ticket.state === 'blocked') return hold('arrangement-blocked')
  if (ticket.state === 'not-ready') return hold('arrangement-not-ready')
  // Existing native rounds are owned by the scheduler's own resume/held-seat gates.
  if (['running', 'result-ready', 'result-incomplete'].includes(ticket.state)) return execution ? null : hold('arrangement-unverified', 'ARRANGEMENT_STATE_UNVERIFIED', '负责人安排缺少与状态对应的真实执行记录，暂不派发（失败关闭）。')
  if (ticket.state === 'dispatchable' && ticket.allowed === true) return null
  // Unknown or structurally inconsistent states fail closed instead of falling through to native dispatch.
  return hold('arrangement-unverified', 'ARRANGEMENT_STATE_UNVERIFIED', '负责人安排状态无法核实，暂不派发（失败关闭）。')
}

function labelOf(state) {
  return ({
    dispatchable: '待派发', running: '执行中', 'result-ready': '已有实际结果', 'result-incomplete': '结果不完整/待核实',
    'waiting-prerequisite': '等待前置', 'throttled-new': '积压返修缓派新单', 'owner-held': '负责人暂缓',
    'not-ready': '基础条件未满足', blocked: '待核实阻塞', cancelled: '已取消', excluded: '未纳入安排',
    'summary-rollup-only': '仅汇总不执行', unarranged: '新发现未安排',
  })[state] ?? state
}

/** Manager/owner read-only roll-up from persisted child evidence. Summary itself can never be a result. */
export function buildOwnerSummaryReport({ arrangement, evaluation = null, intakeStore = null, executionStore = null, reworkStore = null, now = new Date().toISOString(), resultOf = null } = {}) {
  const evaluated = evaluation ?? evaluateOwnerArrangement({ arrangement, intakeStore, executionStore, reworkStore, now })
  const children = []
  for (const ticket of evaluated.tickets) {
    if (ticket.key === arrangement.rootKey) continue
    let result = ticket.result ?? null
    if (result && typeof resultOf === 'function') { try { result = resultOf(ticket, result) ?? result } catch { /* read-only resolver must not hide stored evidence */ } }
    children.push({
      key: ticket.key, title: ticket.title, repoKey: ticket.repoKey, number: ticket.number, role: ticket.role, summary: ticket.summary,
      executable: ticket.executable, included: ticket.included, kind: ticket.kind, parentKey: ticket.parentKey, priority: ticket.priority, sequence: ticket.sequence,
      after: [...ticket.after], state: ticket.state, stateLabel: labelOf(ticket.state),
      gate: { allowed: ticket.allowed, code: ticket.code, reason: ticket.reason }, waitingFor: ticket.waitingFor ?? [],
      execution: ticket.execution ?? null, result: ticket.state === 'result-ready' ? result : null,
      ...(ticket.sharedDelivery ? { sharedDelivery: ticket.sharedDelivery } : {}),
      ...(Array.isArray(ticket.coordination) && ticket.coordination.length > 0 ? { coordination: structuredClone(ticket.coordination) } : {}),
      ...(ticket.noWorktree === true ? { noWorktree: true } : {}),
      advice: (evaluated.advice ?? []).filter(item => item.ticketKey === ticket.key).map(item => ({ id: item.id, kind: item.kind, status: item.status, note: item.note, authorSessionId: item.authorSessionId })),
    })
  }
  // Existing plan children not yet included in the arrangement are visible gaps, never silently omitted.
  const lookup = planLookup(intakeStore)
  const arranged = new Set(evaluated.tickets.map(ticket => ticket.key))
  if (lookup) {
    for (const [key, { item }] of lookup) {
      if (arranged.has(key) || key === arrangement.rootKey || arrangement.repoKey !== item.repoKey) continue
      if (item.iterationKey && item.iterationKey !== arrangement.rootKey) continue
      if (!item.iterationKey && item.parentKey && item.parentKey !== arrangement.rootKey) continue
      if (!item.included || item.cancelled || item.role === 'gap' || item.role === 'evidence' || item.role === 'root') continue
      children.push({ key, title: item.title ?? null, repoKey: item.repoKey ?? null, number: item.number ?? null, role: item.summary ? 'summary' : 'child', summary: item.summary === true,
        executable: item.summary !== true, included: false, kind: 'child', parentKey: item.parentKey ?? arrangement.rootKey, priority: 0, sequence: children.length, after: [],
        state: 'unarranged', stateLabel: labelOf('unarranged'), gate: { allowed: false, code: 'UNARRANGED_CHILD', reason: '已在原单范围内但未纳入当前负责人安排，需核实是否追加安排。' }, waitingFor: [], execution: null, result: null, advice: [] })
    }
  }
  const counts = {
    total: children.length,
    resultReady: children.filter(c => c.state === 'result-ready').length,
    running: children.filter(c => c.state === 'running').length,
    dispatchable: children.filter(c => c.state === 'dispatchable').length,
    waiting: children.filter(c => c.state === 'waiting-prerequisite').length,
    throttled: children.filter(c => c.state === 'throttled-new').length,
    blocked: children.filter(c => ['blocked', 'not-ready', 'result-incomplete', 'owner-held', 'excluded'].includes(c.state)).length,
    summaryOnly: children.filter(c => c.state === 'summary-rollup-only').length,
    cancelled: children.filter(c => c.state === 'cancelled').length,
    unarranged: children.filter(c => c.state === 'unarranged').length,
    pending: children.filter(c => c.state !== 'result-ready' && c.state !== 'cancelled').length,
  }
  const summaryKey = arrangement.rootKey
  const rootExecution = typeof executionStore?.getByIssue === 'function' ? executionStore.getByIssue(arrangement.repoKey, parseKey(summaryKey)?.number) : null
  const complete = children.length > 0 && counts.pending === 0 && counts.cancelled === 0
  return {
    arrangementId: arrangement.id, revision: arrangement.revision, spaceId: arrangement.spaceId, repoKey: arrangement.repoKey,
    assignedKey: summaryKey, rootKey: summaryKey, title: arrangement.rootTitle ?? null,
    summary: true, role: 'summary', executable: false, executionAllowed: false, executionCode: 'SUMMARY_NOT_EXECUTABLE',
    ownerId: arrangement.ownerId ?? null, ownerSessionId: arrangement.ownerSessionId ?? null, managerSessionId: arrangement.managerSessionId ?? null,
    summaryExecutionIgnored: Boolean(rootExecution), summaryExecutionId: rootExecution?.id ?? null,
    evaluatedAt: evaluated.evaluatedAt, backlog: evaluated.backlog, counts, complete,
    children, pendingKeys: children.filter(c => c.state !== 'result-ready' && c.state !== 'cancelled').map(c => c.key),
    missingKeys: children.filter(c => ['unarranged', 'blocked', 'result-incomplete', 'not-ready'].includes(c.state)).map(c => c.key),
    policy: arrangement.policy,
  }
}
