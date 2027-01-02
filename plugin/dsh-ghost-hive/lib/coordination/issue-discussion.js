// #332 Issue discussion & pointer-only coordination reminders.
// Reuses existing routing (resolveRoleTarget), plan parsing (parsePlanMarker/parseIssuePlan),
// scope extraction (extractPlanSummary/findSameRepoActiveIssues), GitHub comment helpers
// (readIssueWithViewer/readGitHubForRecord/readIssueSnapshot/postIssueComment/targetCommentUrl),
// sanitization (sanitizeRecordText), and non-waking native delivery (attemptNoticeDelivery).
// Never copies comment bodies or business instructions into reminders, never auto-reassigns on
// ordinary/echo/unauthorized/malformed comments, and treats unwritten verbal conclusions as ineffective.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { parseWorkReference } from '../github-issue.js'
import { canonicalTicket, resolveRoleTarget, ticketRef } from '../routing/address.js'
import { parsePlanMarker, parseIssuePlan, hasAnyPlanMarker, hasReliablePlanBaseline, planSyncWorkKey } from '../work-record/plan.js'
import { normalizeBody } from '../work-record/format.js'
import { sanitizeRecordText } from '../work-record/sanitize.js'
import { readIssueWithViewer, readGitHubForRecord, readIssueSnapshot, postIssueComment, targetCommentUrl, WorkRecordGitHubError } from '../work-record/github.js'
import { extractPlanSummary, findSameRepoActiveIssues, renderSameRepoActiveIssues } from '../owner/repo-issues.js'
import { isSummaryIntake } from '../owner/convert.js'
import { attemptNoticeDelivery } from '../reminders.js'
import { HISTORY_RETENTION_MS, isHistoryExpired } from '../retention.js'
import { spaceLifecycleOf } from '../store.js'
import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { activeCoordinationSessionId, isCoordinationSessionUsable, isRetiredCoordinationSession, resolveRootForIntake, rootKeyOfRecord } from './main-issue-session.js'

export const ISSUE_COORDINATION_PREFIX = '[HIVE-ISSUE-COORDINATION] '
export const ISSUE_COORDINATION_SOURCE_KIND = 'hive-issue-coordination'
export const DISCUSSION_KINDS = new Set(['question', 'reply'])

const CONTINUATION_RE = /(?:何时接续|接续|续接|恢复条件|resume|continue after)\s*[：:]\s*([^·；;\n）)]+)/gi
const NEXT_STEP_RE = /(?:下一步|next step)\s*[：:]\s*([^·；;\n）)]+)/gi
const SHARED_DIVISION_RE = /(?:引用)?共享分工\s*[：:]\s*([^·；;\n]+)/g
const INTERFACE_RE = /(?:接口约定|接口|契约|contract|interface|api)\s*[：:]\s*([^·；;\n）)]+)/gi
const BASELINE_COMMIT_RE = /(?:基线提交|基线|基础提交|基准提交|base\s*commit|baseline(?:\s*commit)?|commit|sha)\s*[：:=]?\s*`?([0-9a-f]{7,40})`?/gi
const FREE_TEXT_SHA_RE = /(?<![0-9a-zA-Z])((?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,40})(?![0-9a-zA-Z])/gi
const DISCUSSION_MARKER_RE = /^<!--\s*ghost-hive-discussion\s+v1\s+issue=([^\s]+)\s+kind=(question|reply)\s+from=([^\s]+)\s+to=([^\s]+)(?:\s+replyTo=(\d+))?\s*-->$/
const ANY_DISCUSSION_MARKER_RE = /<!--\s*ghost-hive-discussion\b|&lt;!--\s*ghost-hive-discussion\b/i
const ANY_DISCUSSION_MARKER_GLOBAL_RE = new RegExp(ANY_DISCUSSION_MARKER_RE.source, 'gi')
const NON_RETRYABLE_STATUSES = new Set(['delivered', 'superseded', 'skipped', 'cancelled'])
const ACTIVE_EXEC_STATUSES = new Set(['active', 'dispatched', 'waiting-input', 'waiting-verification'])
const MAX_DISCUSSION_BODY = 8000

export class IssueDiscussionError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'IssueDiscussionError'
    this.code = code
  }
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text ?? '')).digest('hex')
}

function isoOf(ms) {
  return new Date(ms).toISOString()
}

function canonicalPath(value) {
  if (!nonEmpty(value)) return null
  try { return fs.realpathSync(value) } catch { return path.resolve(String(value)) }
}

function normalizeCommentId(value) {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  return /^\d+$/.test(text) ? text : null
}

function repoKeyOfIssueKey(canonical) {
  if (!nonEmpty(canonical)) return null
  const idx = canonical.lastIndexOf('#')
  return idx > 0 ? canonical.slice(0, idx) : null
}

function issueUrlOf(canonical, fallback = null) {
  if (nonEmpty(fallback)) return fallback.trim()
  const ref = ticketRef(canonical)
  if (!ref || !nonEmpty(ref.host)) return null
  return `https://${ref.host}/${ref.owner}/${ref.repo}/issues/${ref.number}`
}

function flattenPlanSteps(steps, out = []) {
  for (const step of Array.isArray(steps) ? steps : []) {
    if (!step || typeof step !== 'object') continue
    out.push(step)
    if (Array.isArray(step.children) && step.children.length > 0) flattenPlanSteps(step.children, out)
  }
  return out
}

function collectRegexMarkers(texts, regex, { lower = false } = {}) {
  const found = []
  const seen = new Set()
  for (const text of texts) {
    if (!nonEmpty(text)) continue
    regex.lastIndex = 0
    for (const match of text.matchAll(regex)) {
      const raw = match[1]?.trim()
      const value = raw ? (lower ? raw.toLowerCase() : raw) : ''
      if (value && !seen.has(value)) { seen.add(value); found.push(value) }
    }
  }
  return found.sort()
}

function stripHtmlComments(text) {
  let out = String(text ?? '')
  while (true) {
    const start = out.indexOf('<!--')
    if (start < 0) break
    const end = out.indexOf('-->', start + 4)
    if (end < 0) {
      out = out.slice(0, start)
      break
    }
    out = out.slice(0, start) + out.slice(end + 3)
  }
  return out
}

function extractDivisionParts(plan) {
  if (!plan || typeof plan !== 'object') return null
  const steps = flattenPlanSteps(plan.steps)
    .map(step => ({
      id: nonEmpty(step.id) ? step.id.trim() : '',
      owner: nonEmpty(step.owner) ? step.owner.trim() : null,
      responsibility: nonEmpty(step.responsibility) ? step.responsibility.trim() : null,
      link: nonEmpty(step.link) ? step.link.trim() : null,
      dependsOn: Array.isArray(step.dependsOn) ? [...new Set(step.dependsOn.map(v => String(v ?? '').trim()).filter(Boolean))].sort() : [],
      waiting: step.status === 'blocked',
      blocker: nonEmpty(step.blocker) ? step.blocker.trim() : null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  const syntheticRecord = {
    status: 'verified',
    baseline: {
      comment: { digest: '0'.repeat(64) },
      plan: {
        goal: plan.goal ?? null,
        note: plan.note ?? null,
        steps: Array.isArray(plan.steps) && plan.steps.length > 0 ? plan.steps : [{ id: '_empty', title: '', status: 'pending' }],
        markdown: plan.markdown ?? '',
      },
    },
  }
  const summary = extractPlanSummary(syntheticRecord, plan.issueKey ?? null)
  const declaredScope = Array.isArray(summary.declaredScope) ? [...summary.declaredScope].sort() : []
  const doNotModify = Array.isArray(summary.doNotModify) ? [...summary.doNotModify].sort() : []
  const texts = planTextsForMarkers(plan)
  const continuations = collectRegexMarkers(texts, CONTINUATION_RE)
  const nextSteps = collectRegexMarkers(texts, NEXT_STEP_RE)
  const sharedDivisions = collectRegexMarkers(texts, SHARED_DIVISION_RE)
  const interfaces = collectRegexMarkers(texts, INTERFACE_RE)
  const baselineCommits = [...new Set([
    ...collectRegexMarkers(texts, BASELINE_COMMIT_RE, { lower: true }),
    ...collectRegexMarkers(texts, FREE_TEXT_SHA_RE, { lower: true }),
  ])].sort()
  return { declaredScope, doNotModify, continuations, nextSteps, sharedDivisions, interfaces, baselineCommits, steps }
}

function planTextsForMarkers(plan) {
  return [plan?.note, plan?.goal, ...flattenPlanSteps(plan?.steps).flatMap(step => [step.title, step.reason, step.blocker])]
}

function continuationMarkersOf(plan) {
  return collectRegexMarkers(planTextsForMarkers(plan), CONTINUATION_RE)
}

/**
 * Deterministic fingerprint over coordination-relevant fields of a parsed Issue plan.
 * Compatible with #331 step titles:
 *   "共享分工：认证（…）· 范围：认证 · 暂不改：… · 何时接续：…"
 *   "引用共享分工：认证（…）· 下一步：… · 暂不改：… · 何时接续：…"
 * Ignores status progression (pending -> in_progress -> completed) and unrelated prose/typos.
 */
export function planDivisionFingerprint(plan) {
  const parts = extractDivisionParts(plan)
  return parts ? sha256(JSON.stringify(parts)) : null
}

export function hasPlanDivisionContent(plan) {
  const parts = extractDivisionParts(plan)
  if (!parts) return false
  if (
    parts.declaredScope.length > 0
    || parts.doNotModify.length > 0
    || parts.continuations.length > 0
    || parts.nextSteps.length > 0
    || parts.sharedDivisions.length > 0
    || parts.interfaces.length > 0
    || parts.baselineCommits.length > 0
  ) return true
  return parts.steps.some(step => Boolean(
    step.owner
    || step.responsibility === 'delegated'
    || step.responsibility === 'parent'
    || step.link
    || step.dependsOn.length > 0
    || step.waiting
    || step.blocker,
  ))
}

export function planDivisionChanged(previousPlan, nextPlan) {
  const nextFp = planDivisionFingerprint(nextPlan)
  if (!nextFp) return false
  const prevFp = previousPlan ? planDivisionFingerprint(previousPlan) : null
  if (prevFp === null) return hasPlanDivisionContent(nextPlan)
  return nextFp !== prevFp
}

function baselineCommentIdOf(planRecord, ref) {
  const comment = planRecord?.baseline?.comment
  if (!comment) return null
  const direct = normalizeCommentId(comment.rawId)
  if (direct) return direct
  const anchor = comment.url ? targetCommentUrl(comment.url, ref) : null
  return anchor ? String(anchor.commentId) : null
}

function sameLogin(a, b) {
  return nonEmpty(a) && nonEmpty(b) && a.trim().toLowerCase() === b.trim().toLowerCase()
}

function readPlanRecord(workRecordStore, spaceId, canonical) {
  if (!workRecordStore || !nonEmpty(canonical)) return null
  const workKey = nonEmpty(spaceId) ? planSyncWorkKey(spaceId, canonical) : null
  if (typeof workRecordStore.get === 'function' && workKey) {
    const exact = workRecordStore.get(canonical, workKey)
    if (exact) return exact
  }
  if (typeof workRecordStore.list === 'function') {
    const list = workRecordStore.list({ issueKey: canonical, ...(nonEmpty(spaceId) ? { spaceId } : {}) })
    return list.find(item => item?.kind === 'plan' && item.workKey === workKey)
      ?? list.find(item => item?.kind === 'plan' && (!spaceId || item.spaceId === spaceId) && hasReliablePlanBaseline(item))
      ?? null
  }
  return null
}

/**
 * Format the single trailing marker for a cross-issue discussion comment.
 * Markers bind the comment to its issue thread, peer sender/recipient tickets, and kind.
 */
export function formatDiscussionMarker({ issueKey, kind, fromTicket, toTicket, replyTo = null }) {
  if (!DISCUSSION_KINDS.has(kind)) throw new IssueDiscussionError('DISCUSSION_KIND_INVALID', '讨论类型只能是 question 或 reply。')
  const canonicalIssue = canonicalTicket(issueKey)
  const canonicalFrom = canonicalTicket(fromTicket)
  const canonicalTo = canonicalTicket(toTicket)
  if (!canonicalIssue || !canonicalFrom || !canonicalTo) {
    throw new IssueDiscussionError('DISCUSSION_TICKET_INVALID', '讨论标记需要完整的规范工单引用（host/owner/repo#N）。')
  }
  const replyId = normalizeCommentId(replyTo)
  return `<!-- ghost-hive-discussion v1 issue=${canonicalIssue} kind=${kind} from=${canonicalFrom} to=${canonicalTo}${replyId ? ` replyTo=${replyId}` : ''} -->`
}

/** Parse only the trailing line as a strict discussion marker; reject multi-marker or foreign bodies. */
export function parseDiscussionMarker(body, targetIssueKey = null) {
  const normalized = normalizeBody(body)
  if (!normalized) return null
  const matches = normalized.match(ANY_DISCUSSION_MARKER_GLOBAL_RE)
  const markerCount = matches ? matches.length : 0
  if (markerCount === 0) return null
  const cut = normalized.lastIndexOf('\n')
  const tail = cut >= 0 ? normalized.slice(cut + 1) : normalized
  const match = DISCUSSION_MARKER_RE.exec(tail)
  if (!match) return { valid: false, reason: 'malformed-marker', markerCount }
  if (markerCount !== 1) return { valid: false, reason: 'multiple-discussion-markers', markerCount }
  const issueKey = canonicalTicket(match[1])
  const fromTicket = canonicalTicket(match[3])
  const toTicket = canonicalTicket(match[4])
  if (!issueKey || !fromTicket || !toTicket) return { valid: false, reason: 'invalid-ticket-ref', markerCount }
  const expected = targetIssueKey ? canonicalTicket(targetIssueKey) : null
  if (expected && issueKey !== expected) return { valid: false, reason: 'cross-issue-marker', issueKey, fromTicket, toTicket }
  const threadRepo = repoKeyOfIssueKey(issueKey)
  if (repoKeyOfIssueKey(fromTicket) !== threadRepo || repoKeyOfIssueKey(toTicket) !== threadRepo) {
    return { valid: false, reason: 'cross-repo-marker', issueKey, fromTicket, toTicket }
  }
  return {
    valid: true,
    issueKey,
    kind: match[2],
    fromTicket,
    toTicket,
    replyTo: match[5] ?? null,
  }
}

/**
 * Classify a polled comment against the issue's unique plan comment baseline.
 * Distinguishes bot echo, authorized plan edit (with divisionChanged flag),
 * unauthorized external plan edit, malformed markers, missing author, and ordinary comments.
 */
export function evaluateCommentPlanStatus({ comment, ref, planRecord = null, priorSeen = null, expectedLogin = null, accountVerified = false } = {}) {
  const body = typeof comment?.body === 'string' ? comment.body : ''
  const digest = sha256(normalizeBody(body))
  const marker = parsePlanMarker(body, ref.key)
  const hasMarker = hasAnyPlanMarker(body)
  const baseId = hasReliablePlanBaseline(planRecord) ? baselineCommentIdOf(planRecord, ref) : null
  const isBaselineComment = baseId !== null && String(comment?.commentId ?? '') === String(baseId)

  if ((!marker && hasMarker) || (marker && !marker.valid)) {
    return {
      isPlan: true,
      planStatus: 'malformed',
      planComment: true,
      planMalformed: true,
      planAuthorized: false,
      planEcho: false,
      planChanged: false,
      divisionChanged: false,
      planDigest: digest,
      previousPlanDigest: priorSeen?.planDigest ?? null,
      divisionFingerprint: null,
      previousDivisionFingerprint: priorSeen?.divisionFingerprint ?? null,
      recordKey: planRecord?.workKey ?? null,
    }
  }

  if (!marker?.valid && !isBaselineComment) {
    return { isPlan: false, planStatus: 'ordinary', planComment: false }
  }

  const parsedPlan = marker?.valid ? parseIssuePlan(body, ref.key) : null
  const divisionFingerprint = parsedPlan ? planDivisionFingerprint(parsedPlan) : null
  const priorDigest = priorSeen?.planDigest ?? (hasReliablePlanBaseline(planRecord) ? planRecord.baseline.comment.digest : null)
  const priorDivisionFp = priorSeen?.divisionFingerprint ?? (hasReliablePlanBaseline(planRecord) ? planDivisionFingerprint(planRecord.baseline.plan) : null)

  if (!nonEmpty(comment?.author)) {
    return {
      isPlan: true,
      planStatus: 'unknown-author',
      planComment: true,
      planMalformed: false,
      planAuthorized: false,
      planEcho: false,
      planChanged: false,
      divisionChanged: false,
      planDigest: digest,
      previousPlanDigest: priorDigest,
      divisionFingerprint,
      previousDivisionFingerprint: priorDivisionFp,
      recordKey: planRecord?.workKey ?? null,
    }
  }

  const baselineAuthor = planRecord?.baseline?.comment?.author ?? null
  const planAuthorized = Boolean(
    accountVerified && (sameLogin(comment.author, expectedLogin) || sameLogin(comment.author, baselineAuthor)),
  )

  if (planAuthorized && hasReliablePlanBaseline(planRecord) && planRecord.baseline.comment.digest === digest) {
    return {
      isPlan: true,
      planStatus: 'echo',
      planComment: true,
      planMalformed: false,
      planAuthorized: true,
      planEcho: true,
      planChanged: false,
      divisionChanged: false,
      planDigest: digest,
      previousPlanDigest: priorDigest,
      divisionFingerprint,
      previousDivisionFingerprint: priorDivisionFp,
      recordKey: planRecord.workKey ?? null,
    }
  }

  const planChanged = priorDigest !== null ? digest !== priorDigest : true
  const divisionChanged = Boolean(
    planAuthorized
    && divisionFingerprint !== null
    && (
      (priorDivisionFp === null && hasPlanDivisionContent(parsedPlan))
      || (priorDivisionFp !== null && divisionFingerprint !== priorDivisionFp)
    ),
  )

  return {
    isPlan: true,
    planStatus: planAuthorized ? 'changed' : 'unauthorized',
    planComment: true,
    planMalformed: false,
    planAuthorized,
    planEcho: false,
    planChanged,
    divisionChanged,
    planDigest: digest,
    previousPlanDigest: priorDigest,
    divisionFingerprint,
    previousDivisionFingerprint: priorDivisionFp,
    recordKey: planRecord?.workKey ?? null,
  }
}

/**
 * Classify a polled non-plan comment as a structured cross-issue discussion question/reply.
 * Requires a strict valid marker, verified repository account author, and same-repo active target.
 * Ordinary, forged, cross-repo, missing-author, or inactive-target comments never wake executors.
 */
export function evaluateCommentDiscussionStatus({
  comment,
  ref,
  planRecord = null,
  expectedLogin = null,
  accountVerified = false,
  isSameRepoActiveTicket = null,
} = {}) {
  const body = typeof comment?.body === 'string' ? comment.body : ''
  const marker = parseDiscussionMarker(body, ref?.key)
  if (!marker) return { isDiscussion: false, discussionComment: false }
  const digest = sha256(normalizeBody(body))
  if (!marker.valid) {
    return {
      isDiscussion: true,
      discussionComment: true,
      discussionMalformed: true,
      discussionAuthorized: false,
      discussionTargetActive: false,
      discussionDigest: digest,
      reason: marker.reason,
    }
  }
  const baselineAuthor = planRecord?.baseline?.comment?.author ?? null
  const discussionAuthorized = Boolean(
    nonEmpty(comment?.author)
    && accountVerified
    && (sameLogin(comment.author, expectedLogin) || sameLogin(comment.author, baselineAuthor)),
  )
  const discussionTargetActive = typeof isSameRepoActiveTicket === 'function'
    ? Boolean(isSameRepoActiveTicket(marker.toTicket))
    : false
  return {
    isDiscussion: true,
    discussionComment: true,
    discussionMalformed: false,
    discussionKind: marker.kind,
    discussionFrom: marker.fromTicket,
    discussionTo: marker.toTicket,
    discussionReplyTo: marker.replyTo ?? null,
    discussionAuthorized,
    discussionTargetActive,
    discussionDigest: digest,
  }
}

/**
 * Resolve the single legal recipient for an Issue coordination reminder.
 * Reuses resolveRoleTarget: tries the active executor for the ticket first,
 * and falls back to the repository owner when there is no active executor.
 */
export function resolveCoordinationRecipient({
  store,
  executionStore = null,
  intakeStore = null,
  managerHandoverStore = null,
  ownerHandoverStore = null,
  workspaceRegistry = null,
  spaceId,
  issueKey,
  preferRole = 'executor',
  requireArchiveCheck = false,
} = {}) {
  const canonical = canonicalTicket(issueKey)
  if (!canonical) return { ok: false, code: 'ticket-invalid', reason: '工单引用无效，无法路由协调提醒', retryable: false }
  const repoKey = repoKeyOfIssueKey(canonical)

  if (preferRole === 'executor') {
    const execTarget = resolveRoleTarget({
      store, executionStore, intakeStore, managerHandoverStore, ownerHandoverStore, workspaceRegistry,
      spaceId, role: 'executor', ticket: canonical, requireArchiveCheck,
    })
    if (execTarget?.ok === true) return { ...execTarget, fallbackFrom: null }
    if (execTarget?.code !== 'executor-missing' && execTarget?.code !== 'executor-stopped') {
      return execTarget
    }
    const ownerTarget = resolveRoleTarget({
      store, executionStore, intakeStore, managerHandoverStore, ownerHandoverStore, workspaceRegistry,
      spaceId, role: 'owner', repoKey, requireArchiveCheck,
    })
    if (ownerTarget?.ok === true) return { ...ownerTarget, fallbackFrom: execTarget.code }
    return ownerTarget
  }

  return resolveRoleTarget({
    store, executionStore, intakeStore, managerHandoverStore, ownerHandoverStore, workspaceRegistry,
    spaceId, role: 'owner', repoKey, requireArchiveCheck,
  })
}

/** Build a pointer-only reminder payload containing locating metadata and zero business instructions. */
export function buildPointerReminderPayload(entry) {
  const canonical = canonicalTicket(entry.issueKey) ?? entry.issueKey
  const targetIssueKey = entry.targetIssueKey ? (canonicalTicket(entry.targetIssueKey) ?? entry.targetIssueKey) : canonical
  const isDiscussion = entry.reason === 'discussion-question' || entry.reason === 'discussion-reply'
  return {
    deliveryId: entry.id,
    spaceId: entry.spaceId ?? null,
    issueKey: canonical,
    issueUrl: issueUrlOf(canonical),
    targetIssueKey,
    commentId: entry.commentId ?? null,
    commentUrl: entry.commentUrl ?? null,
    eventId: entry.eventId ?? null,
    eventKind: entry.eventKind ?? null,
    reason: entry.reason ?? 'division-changed',
    planComment: !isDiscussion && entry.reason !== 'plan-comment-malformed',
    ...(entry.planDigest ? { planDigest: entry.planDigest } : {}),
    ...(entry.divisionFingerprint ? { divisionFingerprint: entry.divisionFingerprint } : {}),
    ...(isDiscussion ? {
      discussionKind: entry.reason === 'discussion-question' ? 'question' : 'reply',
      fromTicket: entry.fromTicket ?? null,
      toTicket: entry.toTicket ?? targetIssueKey,
      ...(entry.replyTo ? { replyTo: entry.replyTo } : {}),
    } : {}),
    targetRole: entry.targetRole ?? null,
    targetSessionId: entry.targetSessionId ?? null,
    fallbackFrom: entry.fallbackFrom ?? null,
    readOnlyCheck: true,
    yieldsWriteOwnership: false,
    note: isDiscussion
      ? '仅定位提醒，不包含或传递业务指令；请按原单评论链接只读重读相关提问或回复，无需私聊。普通评论不改变业务要求或授予权限。'
      : '仅定位提醒，不包含或传递业务指令；请按原单链接只读核对最新计划与分工。已读不等于同意让出修改权；普通评论不改变业务要求或授予权限。',
  }
}

export function renderPointerReminder(entry) {
  return ISSUE_COORDINATION_PREFIX + JSON.stringify(buildPointerReminderPayload(entry))
}

/** Explicit blocker payload when writing to an Issue comment fails due to missing permissions. */
export function formatCommentWriteBlock({ code = 'REPO_PERMISSION_DENIED', error = null, issueKey = null, issueUrl = null } = {}) {
  const labels = {
    'explicit-prohibition': '宿主策略明确禁止写入评论',
    REPO_PERMISSION_DENIED: '当前账号无评论写入权限（只读或更少权限）',
    ISSUE_LOCKED: '目标 Issue 已锁定且无维护权限',
    REPO_ARCHIVED: '仓库已归档处于只读状态',
    ISSUES_DISABLED: '仓库已停用 Issue',
  }
  const label = labels[code] ?? '评论写入受阻'
  return {
    blocked: true,
    effective: false,
    code,
    issueKey,
    issueUrl,
    error: error ? String(error).slice(0, 300) : null,
    reason: `阻塞：${label}，结论未写入原单；未写入的口头结论不生效，须恢复权限或由负责人跟进。`,
  }
}

/** Build concise dispatch boundary lines showing own plan scope, #330 active issues, and recheck state. */
export function buildIssueCoordinationBoundaryLines({ record = {}, intake = null, planRecord = null, sameRepoActive = null, relatedIssues = null, recheck = null } = {}) {
  const issueKey = nonEmpty(record?.issueKey) ? record.issueKey : (intake?.repoKey && Number.isSafeInteger(intake.number) ? `${intake.repoKey}#${intake.number}` : null)
  const lines = ['本单分工与边界（Issue 协作，不依赖私聊）：']
  const summary = planRecord ? extractPlanSummary(planRecord, issueKey) : null
  const planUrl = planRecord?.baseline?.comment?.url ?? null
  const planDigest = planRecord?.baseline?.comment?.digest ?? null
  if (summary && summary.state !== 'missing') {
    lines.push(`- 计划评论：${planUrl ?? '（地址待核实）'}${planDigest ? `（摘要 ${planDigest.slice(0, 12)}）` : ''}；状态：${summary.state}`)
    if (summary.declaredScope?.length) lines.push(`- 修改范围：${summary.declaredScope.join(', ')}`)
    else lines.push('- 修改范围：未在计划评论声明，开工前先核实，不得推定独占或无冲突。')
    if (summary.doNotModify?.length) lines.push(`- 暂不改：${summary.doNotModify.join(', ')}`)
    const continuations = continuationMarkersOf(planRecord?.baseline?.plan)
    if (continuations.length > 0 && (!summary.note || !continuations.every(c => summary.note.includes(c)))) {
      lines.push(`- 何时接续：${continuations.join('；')}`)
    }
    if (summary.note) lines.push(`- 接续与说明：${summary.note}`)
  } else {
    lines.push('- 计划评论：尚未核实唯一计划评论，开工前先只读核对原单计划与边界。')
  }
  if (recheck && (recheck.stale || recheck.missedCount > 0 || recheck.unreadDiscussions > 0)) {
    const parts = []
    if (recheck.stale) parts.push('本地已知计划摘要已过期')
    if (recheck.missedCount > 0) parts.push(`有 ${recheck.missedCount} 条漏送提醒待重查`)
    if (recheck.unreadDiscussions > 0) parts.push(`有 ${recheck.unreadDiscussions} 条相关讨论待重读`)
    lines.push(`- 开工前重核：${parts.join('、')}${recheck.latestCommentUrl ? `，请先只读查看 ${recheck.latestCommentUrl}` : ''}`)
  }
  if (sameRepoActive && Array.isArray(sameRepoActive.items) && sameRepoActive.items.length > 0) {
    lines.push(renderSameRepoActiveIssues(sameRepoActive))
  } else if (Array.isArray(relatedIssues) && relatedIssues.length > 0) {
    lines.push(`- 相关工单：${relatedIssues.join(', ')}`)
  }
  lines.push('- 协作纪律：按需先经 hive_tools({ group: "discussion" }) 加载讨论工具（hive_list_repo_active_issues / hive_read_issue_discussion / hive_post_issue_discussion），在相关 Issue 直接提问和回复（引用对方完整工单号并附可用提交与验证结果），不依赖私聊；普通评论不得改需求或授予权限；收到分工或回复定位提醒后先按链接只读重读，已读不等于同意让出修改权；无评论权限时明确报阻塞，未写入的口头结论不生效。')
  lines.push('- 分工升级：共享逻辑由仓库负责人统一协调，跨仓或跨需求取舍交空间主管；改需求、扩大授权或正式合入仍走既有用户决定与审批流程。')
  return lines
}

/**
 * Assemble live coordination context for real dispatch (execution.js).
 * Reuses real 2-arg workRecordStore.get(issueKey, workKey), #330 findSameRepoActiveIssues,
 * and issueCoordination.recheckBeforeAction without leaking private standalone bodies.
 */
export async function assembleDispatchCoordination({
  space = null,
  intake = null,
  record = null,
  intakeStore = null,
  arrangementStore = null,
  executionStore = null,
  worktreeStore = null,
  workRecordStore = null,
  reviewStore = null,
  issueCoordination = null,
  listSpaces = null,
  exec = undefined,
  expectedPlanDigest = null,
  now = new Date(),
} = {}) {
  const canonical = canonicalTicket(record?.issueKey ?? (intake?.repoKey && Number.isSafeInteger(intake.number) ? `${intake.repoKey}#${intake.number}` : null))
  const spaceId = space?.id ?? intake?.spaceId ?? record?.spaceId ?? null
  if (!canonical || !spaceId) return null
  const planRecord = readPlanRecord(workRecordStore, spaceId, canonical)
  const recheck = typeof issueCoordination?.recheckBeforeAction === 'function'
    ? issueCoordination.recheckBeforeAction({ spaceId, issueKey: canonical, expectedPlanDigest })
    : null
  let sameRepoActive = null
  const repoKey = intake?.repoKey ?? repoKeyOfIssueKey(canonical)
  const spaces = typeof listSpaces === 'function'
    ? (listSpaces({ includeArchived: true }) ?? [])
    : (space ? [space] : [])
  const resolvedSpace = space ?? spaces.find(item => item?.id === spaceId) ?? null
  if (repoKey && resolvedSpace && spaces.length > 0 && intakeStore) {
    const repo = allSpaceRepos(resolvedSpace).find(item => String(repositoryKey(item) ?? '').toLowerCase() === repoKey.toLowerCase()) ?? null
    try {
      sameRepoActive = await findSameRepoActiveIssues({
        repoKey,
        workspacePath: repo?.workspacePath ?? null,
        spaces,
        excludeIssueKeys: [canonical],
        intakeStore,
        arrangementStore,
        executionStore,
        worktreeStore,
        workRecordStore,
        reviewStore,
        ...(exec ? { exec } : {}),
        now,
      })
    } catch {
      sameRepoActive = null
    }
  }
  return { planRecord, sameRepoActive, recheck }
}

function validateLedger(doc) {
  if (!doc || doc.version !== 1 || typeof doc.deliveries !== 'object' || Array.isArray(doc.deliveries) || typeof doc.latestPlan !== 'object' || Array.isArray(doc.latestPlan)) {
    throw new Error('dsh-ghost-hive: unsupported issue coordination ledger format')
  }
  return doc
}

function eventOrderValue(event, index = 0) {
  const ms = typeof event?.at === 'string' ? Date.parse(event.at) : NaN
  return { ms: Number.isFinite(ms) ? ms : 0, index }
}

function classifyCoordinationEvent(event) {
  if (!event || typeof event !== 'object' || !nonEmpty(event.id) || !nonEmpty(event.issueKey)) return null
  if (event.kind === 'self-work-comment' || event.planEcho === true) return null
  if (event.kind === 'comment-removed' && event.planComment === true) {
    return { reason: 'plan-comment-removed', preferRole: 'owner', tracksPlan: false, targetIssueKey: event.issueKey }
  }
  if (event.planMalformed === true) {
    return { reason: 'plan-comment-malformed', preferRole: 'owner', tracksPlan: false, targetIssueKey: event.issueKey }
  }
  if (event.planComment === true && event.source === 'unknown') {
    return { reason: 'plan-comment-unknown-author', preferRole: 'owner', tracksPlan: false, targetIssueKey: event.issueKey }
  }
  if (event.planComment === true && event.planAuthorized === false) {
    return { reason: 'plan-comment-unauthorized', preferRole: 'owner', tracksPlan: false, targetIssueKey: event.issueKey }
  }
  if (event.planComment === true && event.planAuthorized === true && event.divisionChanged === true) {
    return { reason: 'division-changed', preferRole: 'executor', tracksPlan: true, targetIssueKey: event.issueKey }
  }
  if (
    event.discussionComment === true
    && event.discussionMalformed !== true
    && event.discussionAuthorized === true
    && event.discussionTargetActive === true
    && DISCUSSION_KINDS.has(event.discussionKind)
    && nonEmpty(event.discussionTo)
  ) {
    const threadRepo = repoKeyOfIssueKey(canonicalTicket(event.issueKey))?.toLowerCase()
    const targetCanonical = canonicalTicket(event.discussionTo)
    if (targetCanonical && threadRepo && repoKeyOfIssueKey(targetCanonical)?.toLowerCase() === threadRepo) {
      return {
        reason: event.discussionKind === 'question' ? 'discussion-question' : 'discussion-reply',
        preferRole: 'executor',
        tracksPlan: false,
        targetIssueKey: targetCanonical,
        fromTicket: canonicalTicket(event.discussionFrom) ?? null,
        toTicket: targetCanonical,
        replyTo: normalizeCommentId(event.discussionReplyTo),
      }
    }
  }
  return null
}

function spaceIdForEvent(event, store, intakeStore) {
  if (nonEmpty(event?.spaceId)) return event.spaceId.trim()
  const canonical = canonicalTicket(event?.issueKey)
  if (!canonical) return null
  const intakes = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
  const owners = new Set()
  for (const rec of Array.isArray(intakes) ? intakes : []) {
    const recKey = canonicalTicket(rec?.issueKey ?? (rec?.repoKey && rec?.number ? `${rec.repoKey}#${rec.number}` : null))
    if (recKey === canonical && nonEmpty(rec?.spaceId)) owners.add(rec.spaceId.trim())
  }
  if (owners.size === 1) return [...owners][0]
  if (owners.size > 1) return null
  const repoPart = repoKeyOfIssueKey(canonical)?.toLowerCase()
  const spaces = typeof store?.listSpaces === 'function' ? store.listSpaces({ includeArchived: true }) : []
  const matched = spaces.filter(s => s && allSpaceRepos(s).some(r => String(repositoryKey(r) ?? '').toLowerCase() === repoPart))
  return matched.length === 1 ? matched[0].id : null
}

function lookupActiveSpace(store, spaceId) {
  if (!nonEmpty(spaceId)) return null
  let space = null
  if (typeof store?.getSpace === 'function') space = store.getSpace(spaceId) ?? null
  else if (typeof store?.listSpaces === 'function') {
    space = (store.listSpaces({ includeArchived: true }) ?? []).find(item => item?.id === spaceId) ?? null
  }
  if (!space) return null
  return spaceLifecycleOf(space) === 'active' ? space : null
}

export function isSameRepoActiveTicketIn({ space, targetIssueKey, threadRepoKey, intakeStore, executionStore }) {
  const canonical = canonicalTicket(targetIssueKey)
  const expectedRepo = nonEmpty(threadRepoKey) ? threadRepoKey.trim().toLowerCase() : null
  if (!space || spaceLifecycleOf(space) !== 'active' || !canonical || !expectedRepo) return false
  if (repoKeyOfIssueKey(canonical)?.toLowerCase() !== expectedRepo) return false
  const ref = ticketRef(canonical)
  if (!ref) return false
  const intakes = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
  const intake = intakes.find(item => item?.spaceId === space.id
    && canonicalTicket(`${String(item.repoKey ?? '').toLowerCase()}#${item.number}`) === canonical) ?? null
  if (!intake) return false
  const summaryItem = Array.isArray(intake.plan?.items)
    && intake.plan.items.some(p => canonicalTicket(p?.key ?? (p?.repoKey && p?.number ? `${String(p.repoKey).toLowerCase()}#${p.number}` : null)) === canonical && p?.summary === true)
  if (intake.issueState === 'CLOSED' || intake.scope?.state === 'cancelled' || isSummaryIntake(intake) || summaryItem) return false
  if (intake.takeover && intake.takeover.state !== 'taken-over') return false
  if (typeof executionStore?.list === 'function') {
    const exec = executionStore.list().find(item => item?.spaceId === space.id
      && canonicalTicket(item.issueKey ?? `${String(item.repoKey ?? '').toLowerCase()}#${item.number}`) === canonical) ?? null
    if (exec && (exec.status === 'failed' || exec.status === 'cancelled')) return false
  }
  return true
}

function assertTicketWritable(intake, label, { requireStarted = false } = {}) {
  if (!intake) throw new IssueDiscussionError('ISSUE_NOT_MANAGED', `${label}尚未由当前 Hive 空间接管。`)
  if (intake.issueState === 'CLOSED' || intake.scope?.state === 'cancelled') {
    throw new IssueDiscussionError('ISSUE_INACTIVE', `${label}已关闭或范围已取消，不允许写入新的讨论评论。`)
  }
  if (intake.takeover && intake.takeover.state !== 'taken-over') {
    throw new IssueDiscussionError('ISSUE_INACTIVE', `${label}当前接管状态已变更，不允许写入新的讨论评论。`)
  }
  if (intake.hold?.active === true || typeof intake.queue?.hold === 'string' || intake.startIntent?.revoked === true) {
    throw new IssueDiscussionError('DISCUSSION_AUTHORIZATION_REVOKED', `${label}授权已被撤销、暂缓或 hold，不允许写入新的讨论评论。`)
  }
  if (requireStarted && intake.startIntent?.requested !== true) {
    throw new IssueDiscussionError('DISCUSSION_NOT_STARTED', `${label}仅接管、未获明确开工授权，不允许写入讨论评论。`)
  }
}

function isActiveHeldExecutor(execution) {
  if (!execution || !ACTIVE_EXEC_STATUSES.has(execution.status)) return false
  if (execution.manualGate?.active === true || execution.authorizationStop?.active === true) return false
  const seat = Array.isArray(execution.seats) ? execution.seats.at(-1) : null
  return !Array.isArray(execution.seats) || execution.seats.length === 0 || seat?.status === 'held'
}

function authorizeDiscussionCaller({ listSpaces, workspaceRegistry, intakeStore, executionStore, agent, ref, requireWrite }) {
  const header = agent?.session?.header ?? {}
  const sessionId = agent?.session?.id
  if (!nonEmpty(sessionId) || header.origin === 'subagent' || header.parentSession) {
    throw new IssueDiscussionError('DISCUSSION_SESSION_REQUIRED', '工单讨论只能由当前主会话或当前执行会话发起/读取，子代理不能代为操作。')
  }
  const intake = intakeStore?.getTakeover?.(ref)
  const spaces = typeof listSpaces === 'function' ? (listSpaces({ includeArchived: true }) ?? []) : []
  const space = spaces.find(item => item?.id === intake?.spaceId) ?? null
  if (!intake || !space) {
    throw new IssueDiscussionError('ISSUE_NOT_MANAGED', `工单 ${ref.owner}/${ref.repo}#${ref.number} 尚未由任何 Hive 空间接管。`)
  }
  if (requireWrite) {
    const lifecycle = spaceLifecycleOf(space)
    if (lifecycle !== 'active') {
      throw new IssueDiscussionError('SPACE_' + lifecycle.toUpperCase(), `空间「${space.name}」当前为 ${lifecycle}，不允许写入讨论评论。`)
    }
    assertTicketWritable(intake, '目标工单', { requireStarted: false })
  }
  const repo = allSpaceRepos(space).find(item => item?.remote
    && item.remote.host?.toLowerCase() === ref.host.toLowerCase()
    && item.remote.owner?.toLowerCase() === ref.owner.toLowerCase()
    && item.remote.repo?.toLowerCase() === ref.repo.toLowerCase()) ?? null
  if (!repo) throw new IssueDiscussionError('DISCUSSION_ROUTE_MISMATCH', '空间绑定中没有与目标工单匹配的 GitHub 仓库。')
  const account = repo.account
  if (!account || account.status !== 'verified' || !nonEmpty(account.login) || (account.host && account.host.toLowerCase() !== ref.host.toLowerCase())) {
    throw new IssueDiscussionError('DISCUSSION_ACCOUNT_MISMATCH', '仓库绑定账号未核实或与目标主机不符，拒绝读写讨论。')
  }

  const headerCwd = header.cwd
  const managerId = space.managerSessionId || intake.mainSessionId || null
  if (managerId === sessionId) {
    return { role: 'manager', space, intake, repo, sessionId, fromTicket: ref.key, route: { repoPath: repo.workspacePath, expectedLogin: account.login } }
  }
  if (repo.owner?.sessionId === sessionId) {
    return { role: 'owner', space, intake, repo, sessionId, fromTicket: ref.key, route: { repoPath: repo.workspacePath, expectedLogin: account.login } }
  }
  const allIntakes = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : [intake]
  const owningRoot = resolveRootForIntake(intake, allIntakes)
  if (owningRoot && isRetiredCoordinationSession(owningRoot, sessionId)) {
    throw new IssueDiscussionError('DISCUSSION_SESSION_RETIRED', `会话 ${sessionId} 已从主单 ${rootKeyOfRecord(owningRoot)} 更换停用，拒绝继续读写讨论。`)
  }
  if (owningRoot && activeCoordinationSessionId(owningRoot) === sessionId) {
    if (workspaceRegistry && !isCoordinationSessionUsable(space, sessionId, workspaceRegistry)) {
      throw new IssueDiscussionError('DISCUSSION_ROUTE_MISMATCH', `主单会话 ${sessionId} 已离开协调工作区或已归档，拒绝读写讨论。`)
    }
    return { role: 'main-issue-session', space, intake, repo, sessionId, fromTicket: ref.key, rootKey: rootKeyOfRecord(owningRoot), route: { repoPath: repo.workspacePath, expectedLogin: account.login } }
  }

  const refRepoLower = ref.repoKey.toLowerCase()
  const executions = typeof executionStore?.list === 'function' ? executionStore.list() : []
  const ownExec = executions.find(item => item?.spaceId === space.id
    && item.sessionId === sessionId
    && canonicalTicket(item.issueKey ?? `${String(item.repoKey ?? '').toLowerCase()}#${item.number}`) === ref.key) ?? null
  if (ownExec && requireWrite && (ownExec.authorizationStop?.active === true || ownExec.manualGate?.active === true) && ACTIVE_EXEC_STATUSES.has(ownExec.status)) {
    throw new IssueDiscussionError('DISCUSSION_EXECUTION_STOPPED', '当前执行处于授权收紧或人工停止门闩，不允许写入讨论评论。')
  }
  if (ownExec && (!requireWrite || isActiveHeldExecutor(ownExec))) {
    if (requireWrite) assertTicketWritable(intake, '目标工单', { requireStarted: true })
    const routePath = ownExec.worktreePath ?? repo.workspacePath
    if (nonEmpty(headerCwd) && canonicalPath(headerCwd) !== canonicalPath(routePath)) {
      throw new IssueDiscussionError('DISCUSSION_ROUTE_MISMATCH', '执行会话工作目录与登记工作树不一致。')
    }
    return { role: 'executor', space, intake, repo, sessionId, fromTicket: ref.key, execution: ownExec, route: { repoPath: routePath, expectedLogin: account.login } }
  }

  // Same-repo active peer executor (B commenting on or reading A).
  const peerStopped = requireWrite ? executions.find(item => item?.spaceId === space.id
    && item.sessionId === sessionId
    && String(item.repoKey ?? '').toLowerCase() === refRepoLower
    && item.number !== ref.number
    && ACTIVE_EXEC_STATUSES.has(item.status)
    && (item.authorizationStop?.active === true || item.manualGate?.active === true)) : null
  if (peerStopped) {
    throw new IssueDiscussionError('DISCUSSION_EXECUTION_STOPPED', '调用方执行处于授权收紧或人工停止门闩，不允许写入讨论评论。')
  }
  const peerExec = executions.find(item => item?.spaceId === space.id
    && item.sessionId === sessionId
    && String(item.repoKey ?? '').toLowerCase() === refRepoLower
    && item.number !== ref.number
    && isActiveHeldExecutor(item)) ?? null
  if (peerExec) {
    const peerCanonical = canonicalTicket(peerExec.issueKey ?? `${String(peerExec.repoKey ?? '').toLowerCase()}#${peerExec.number}`)
    if (peerCanonical && isSameRepoActiveTicketIn({ space, targetIssueKey: peerCanonical, threadRepoKey: refRepoLower, intakeStore, executionStore })) {
      if (requireWrite) {
        const intakes = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
        const peerIntake = intakes.find(item => item?.spaceId === space.id
          && canonicalTicket(`${String(item.repoKey ?? '').toLowerCase()}#${item.number}`) === peerCanonical) ?? null
        assertTicketWritable(peerIntake, '来源工单', { requireStarted: true })
        assertTicketWritable(intake, '目标工单', { requireStarted: true })
      }
      const routePath = peerExec.worktreePath ?? repo.workspacePath
      if (nonEmpty(headerCwd) && canonicalPath(headerCwd) !== canonicalPath(routePath)) {
        throw new IssueDiscussionError('DISCUSSION_ROUTE_MISMATCH', '对端执行会话工作目录与登记工作树不一致。')
      }
      return { role: 'peer-executor', space, intake, repo, sessionId, fromTicket: peerCanonical, execution: peerExec, route: { repoPath: routePath, expectedLogin: account.login } }
    }
  }

  throw new IssueDiscussionError('DISCUSSION_ACCESS_DENIED', `会话 ${sessionId} 不是 ${ref.owner}/${ref.repo}#${ref.number} 的主管、负责人、执行者或同仓在办关联执行者。`)
}

/** Read-only Issue discussion read for same-repo active peers, own executor, owner, or manager. */
export async function executeReadIssueDiscussion({
  reference,
  listSpaces,
  workspaceRegistry = null,
  intakeStore,
  executionStore = null,
  exec,
  env = process.env,
  ghPath = 'gh',
  originUrl = null,
  agent,
  signal = null,
} = {}) {
  const ref = parseWorkReference(reference)
  const auth = authorizeDiscussionCaller({ listSpaces, workspaceRegistry, intakeStore, executionStore, agent, ref, requireWrite: false })
  const loaded = await readIssueWithViewer({
    exec, env, ghPath, repoPath: auth.route.repoPath, expectedLogin: auth.route.expectedLogin, originUrl, ref, signal,
  })
  const comments = (loaded.issue.comments ?? []).map(comment => {
    const anchor = targetCommentUrl(comment.url, ref)
    const discussion = parseDiscussionMarker(comment.body, ref.key)
    const plan = parsePlanMarker(comment.body, ref.key)
    return {
      commentId: anchor ? String(anchor.commentId) : (comment.rawId != null ? String(comment.rawId) : null),
      url: anchor?.url ?? comment.url,
      author: comment.author ?? null,
      createdAt: comment.createdAt ?? null,
      body: comment.body,
      planComment: Boolean(plan?.valid),
      ...(discussion ? { discussion } : {}),
    }
  })
  return {
    issue: {
      reference: `${ref.owner}/${ref.repo}#${ref.number}`,
      issueKey: ref.key,
      url: loaded.issue.url,
      title: loaded.issue.title,
      state: loaded.issue.state,
      locked: loaded.issue.locked,
    },
    viewer: loaded.viewer,
    role: auth.role,
    fromTicket: auth.fromTicket,
    comments,
    effects: { grantsPermission: false, changesRequirements: false, yieldsWriteOwnership: false },
  }
}

/**
 * Post a sanitized cross-issue discussion question or reply directly to a same-repo active Issue.
 * Uses existing GitHub auth routing and returns formatCommentWriteBlock when permission is missing.
 */
export async function executePostIssueDiscussion({
  reference,
  kind = 'question',
  toTicket = null,
  replyTo = null,
  body,
  listSpaces,
  workspaceRegistry = null,
  intakeStore,
  executionStore = null,
  issueCoordination = null,
  policy = undefined,
  checkProhibition = null,
  exec,
  env = process.env,
  ghPath = 'gh',
  originUrl = null,
  agent,
  signal = null,
} = {}) {
  if (!DISCUSSION_KINDS.has(kind)) throw new IssueDiscussionError('DISCUSSION_KIND_INVALID', '讨论类型只能是 question 或 reply。')
  const rawBody = typeof body === 'string' ? body.trim() : ''
  if (!rawBody) throw new IssueDiscussionError('DISCUSSION_BODY_REQUIRED', '讨论评论正文不能为空。')
  if (rawBody.length > MAX_DISCUSSION_BODY) throw new IssueDiscussionError('DISCUSSION_BODY_TOO_LONG', `讨论评论正文不能超过 ${MAX_DISCUSSION_BODY} 字符。`)
  const ref = parseWorkReference(reference)
  const auth = authorizeDiscussionCaller({ listSpaces, workspaceRegistry, intakeStore, executionStore, agent, ref, requireWrite: true })

  const targetRefText = toTicket ?? (auth.role === 'peer-executor' ? ref.key : null)
  let canonicalTo = canonicalTicket(targetRefText)
  if (!canonicalTo && nonEmpty(targetRefText)) {
    try { canonicalTo = parseWorkReference(targetRefText).key } catch { canonicalTo = null }
  }
  if (!canonicalTo) {
    throw new IssueDiscussionError('DISCUSSION_TARGET_REQUIRED', '提问或回复必须明确指定目标工单完整引用（owner/repo#N 或 host/owner/repo#N）。')
  }
  if (repoKeyOfIssueKey(canonicalTo)?.toLowerCase() !== ref.repoKey.toLowerCase()) {
    throw new IssueDiscussionError('DISCUSSION_CROSS_REPO_FORBIDDEN', '跨仓讨论不支持直写他仓工单，请交空间主管协调。')
  }
  if (!isSameRepoActiveTicketIn({ space: auth.space, targetIssueKey: canonicalTo, threadRepoKey: ref.repoKey.toLowerCase(), intakeStore, executionStore })) {
    throw new IssueDiscussionError('DISCUSSION_TARGET_INACTIVE', `目标工单 ${canonicalTo} 不是同仓在办工单，拒绝发送讨论提醒。`)
  }
  if (auth.role === 'peer-executor' && canonicalTo !== ref.key) {
    throw new IssueDiscussionError('DISCUSSION_TARGET_MISMATCH', '关联执行者在目标工单下评论时，接收目标须为该目标工单。')
  }

  if (policy !== undefined && policy !== null) {
    if (typeof checkProhibition !== 'function') {
      throw new IssueDiscussionError('DISCUSSION_POLICY_CHECK_MISSING', '缺少宿主写入策略校验器，拒绝写入讨论评论。')
    }
    const prohibited = checkProhibition(policy, ref)
    if (prohibited) {
      const block = formatCommentWriteBlock({
        code: 'explicit-prohibition',
        error: prohibited.reason || '该工单/仓库/全局策略明确禁止写入讨论评论，未写入。',
        issueKey: ref.key,
        issueUrl: ref.url,
      })
      return { status: 'blocked', wrote: false, verified: false, blocked: true, effective: false, ref, gap: { code: block.code, message: block.reason, blocked: true, effective: false }, effects: { grantsPermission: false, changesRequirements: false, yieldsWriteOwnership: false } }
    }
  }

  const sanitized = sanitizeRecordText(rawBody)
  const marker = formatDiscussionMarker({
    issueKey: ref.key,
    kind,
    fromTicket: auth.fromTicket,
    toTicket: canonicalTo,
    replyTo,
  })
  const markdown = sanitized.text + '\n' + marker + '\n'
  const ghOptions = { exec, env, ghPath, repoPath: auth.route.repoPath, expectedLogin: auth.route.expectedLogin, originUrl, ref, signal }

  let preflight
  try {
    preflight = await readGitHubForRecord(ghOptions)
  } catch (error) {
    const code = error instanceof WorkRecordGitHubError ? error.code : 'github-unavailable'
    const block = formatCommentWriteBlock({ code, error: error?.message ?? String(error), issueKey: ref.key, issueUrl: ref.url })
    return { status: 'blocked', wrote: false, verified: false, blocked: true, effective: false, ref, gap: { code: block.code, message: block.reason, blocked: true, effective: false } }
  }

  let permCode = null
  if (!preflight.repo.permissions.pull) permCode = 'REPO_PERMISSION_DENIED'
  else if (preflight.repo.archived) permCode = 'REPO_ARCHIVED'
  else if (!preflight.repo.hasIssues) permCode = 'ISSUES_DISABLED'
  else if (preflight.issue.locked && !preflight.repo.permissions.push) permCode = 'ISSUE_LOCKED'
  if (permCode) {
    const block = formatCommentWriteBlock({ code: permCode, issueKey: ref.key, issueUrl: ref.url })
    return { status: 'blocked', wrote: false, verified: false, blocked: true, effective: false, ref, viewer: preflight.viewer, gap: { code: block.code, message: block.reason, blocked: true, effective: false } }
  }

  // Re-verify caller, source/target active status, lifecycle, authorization, and policy right before POST.
  const freshAuth = authorizeDiscussionCaller({ listSpaces, workspaceRegistry, intakeStore, executionStore, agent, ref, requireWrite: true })
  if (freshAuth.space.id !== auth.space.id || freshAuth.fromTicket !== auth.fromTicket) {
    throw new IssueDiscussionError('DISCUSSION_AUTHORIZATION_REVOKED', '写前复核发现会话归属或空间已变更，取消发送讨论评论。')
  }
  if (!isSameRepoActiveTicketIn({ space: freshAuth.space, targetIssueKey: canonicalTo, threadRepoKey: ref.repoKey.toLowerCase(), intakeStore, executionStore })) {
    throw new IssueDiscussionError('DISCUSSION_TARGET_INACTIVE', `写前复核发现目标工单 ${canonicalTo} 不再是同仓在办工单，取消发送讨论评论。`)
  }
  if (policy !== undefined && policy !== null) {
    if (typeof checkProhibition !== 'function') {
      throw new IssueDiscussionError('DISCUSSION_POLICY_CHECK_MISSING', '缺少宿主写入策略校验器，拒绝写入讨论评论。')
    }
    const prohibited = checkProhibition(policy, ref)
    if (prohibited) {
      const block = formatCommentWriteBlock({
        code: 'explicit-prohibition',
        error: prohibited.reason || '该工单/仓库/全局策略明确禁止写入讨论评论，未写入。',
        issueKey: ref.key,
        issueUrl: ref.url,
      })
      return { status: 'blocked', wrote: false, verified: false, blocked: true, effective: false, ref, gap: { code: block.code, message: block.reason, blocked: true, effective: false }, effects: { grantsPermission: false, changesRequirements: false, yieldsWriteOwnership: false } }
    }
  }

  let receipt
  try {
    receipt = await postIssueComment({ ...ghOptions, cleanEnv: preflight.env, markdown })
  } catch (error) {
    const msg = String(error?.message ?? error)
    const code = /403|forbidden|permission/i.test(msg) ? 'REPO_PERMISSION_DENIED' : (error?.code ?? 'write-failed')
    const block = formatCommentWriteBlock({ code, error: msg, issueKey: ref.key, issueUrl: ref.url })
    return { status: 'blocked', wrote: false, verified: false, blocked: true, effective: false, ref, viewer: preflight.viewer, gap: { code: block.code, message: block.reason, blocked: true, effective: false } }
  }

  const commentId = String(receipt.commentId)
  const digest = sha256(normalizeBody(markdown))
  let verified = false
  try {
    const readback = await readIssueSnapshot({ ...ghOptions, cleanEnv: preflight.env })
    const landed = readback.comments.find(c => targetCommentUrl(c.url, ref)?.commentId === receipt.commentId)
    verified = Boolean(landed && sha256(normalizeBody(landed.body)) === digest)
  } catch {
    verified = false
  }

  const coordinationChange = {
    spaceId: auth.space.id,
    issueKey: ref.key,
    commentId,
    commentUrl: receipt.url,
    kind,
    fromTicket: auth.fromTicket,
    toTicket: canonicalTo,
    replyTo: normalizeCommentId(replyTo),
    digest,
    wrote: true,
    verified,
  }
  if (verified && typeof issueCoordination?.notifyLocalDiscussionChange === 'function') {
    try { await issueCoordination.notifyLocalDiscussionChange(coordinationChange) } catch { /* notification failure never undoes posted comment */ }
  }
  return {
    status: verified ? 'posted' : 'unverified',
    wrote: true,
    verified,
    blocked: false,
    effective: verified,
    ref,
    viewer: preflight.viewer,
    comment: { commentId, url: receipt.url, digest, kind, fromTicket: auth.fromTicket, toTicket: canonicalTo, replyTo: normalizeCommentId(replyTo) },
    redacted: sanitized.redacted,
    coordinationChange,
    effects: { grantsPermission: false, changesRequirements: false, yieldsWriteOwnership: false },
  }
}

export function renderIssueDiscussionRead(result) {
  const issue = result?.issue ?? {}
  const comments = Array.isArray(result?.comments) ? result.comments : []
  const lines = [
    `工单讨论读回：${issue.reference ?? issue.issueKey ?? '未知工单'}${issue.url ? `（${issue.url}）` : ''}`,
    `共 ${comments.length} 条评论（只读；评论不授予权限、不改业务要求，已读不等于让出修改权）。`,
  ]
  for (const c of comments) {
    const tag = c.planComment ? '[计划评论]' : (c.discussion?.valid ? `[讨论 ${c.discussion.kind} ${c.discussion.fromTicket} → ${c.discussion.toTicket}${c.discussion.replyTo ? ` replyTo=#${c.discussion.replyTo}` : ''}]` : '[普通评论]')
    const excerpt = stripHtmlComments(c.body).trim().slice(0, 300)
    lines.push(`- ${tag} #${c.commentId ?? '?'}（${c.author ?? '未知作者'}）${c.url ? ` ${c.url}` : ''}${excerpt ? `\n  ${excerpt}` : ''}`)
  }
  return lines.join('\n')
}

export function renderIssueDiscussionResult(result) {
  if (result?.blocked || result?.status === 'blocked') {
    return `讨论评论未写入：${result?.gap?.message ?? '阻塞：未写入的口头结论不生效。'}`
  }
  const c = result?.comment ?? {}
  const statusLabel = result?.status === 'posted' ? '已写入并读回核实' : '已写入待核实'
  return [
    `讨论评论${statusLabel}：${c.kind ?? 'comment'} ${c.fromTicket ?? ''} → ${c.toTicket ?? ''}${c.replyTo ? `（回复 #${c.replyTo}）` : ''}`,
    c.url ? `定位链接：${c.url}` : null,
    '说明：普通或讨论评论不授予权限、不改需求、不让出修改权。',
  ].filter(Boolean).join('\n')
}

/**
 * Durable service that turns plan-division changes, plan anomalies, and authorized same-repo
 * discussion questions/replies into pointer-only reminders, deduplicating local writes against
 * polled echoes, skipping superseded old divisions, and supporting pre-action rechecks.
 */
export function createIssueCoordinationService({
  ctx = null,
  stateDir,
  pollStore = null,
  store = null,
  intakeStore = null,
  executionStore = null,
  workRecordStore = null,
  managerHandoverStore = null,
  ownerHandoverStore = null,
  logger = null,
  now = () => Date.now(),
  canDeliver = null,
} = {}) {
  if (!nonEmpty(stateDir)) throw new Error('dsh-ghost-hive: issue coordination service needs a state directory')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const filePath = path.join(stateDir, 'issue-coordination.json')
  let epoch = 0
  let document
  if (fs.existsSync(filePath)) document = validateLedger(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  else { document = { version: 1, deliveries: {}, latestPlan: {} }; persist() }

  function persist() {
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(document, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  const svc = name => (typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name])
  const clock = () => {
    const value = typeof now === 'function' ? now() : Date.now()
    const ms = typeof value === 'number' ? value : Date.parse(value)
    if (!Number.isFinite(ms)) throw new Error('dsh-ghost-hive: issue coordination clock returned an invalid time')
    return ms
  }
  const deliveryAllowed = () => {
    if (typeof canDeliver !== 'function') return true
    try { return canDeliver() !== false } catch { return false }
  }
  const activeSends = new Set()
  const scopeKey = (spaceId, canonical) => `${spaceId}|${canonical}`

  function messageMatchesDelivery(message, deliveryId) {
    if (!message || typeof message !== 'object' || !nonEmpty(deliveryId)) return false
    if (message.source?.kind !== ISSUE_COORDINATION_SOURCE_KIND) return false
    const content = Array.isArray(message.content) ? message.content : []
    return content.some(block => {
      if (block?.type !== 'text' || typeof block.text !== 'string' || !block.text.startsWith(ISSUE_COORDINATION_PREFIX)) return false
      try { return JSON.parse(block.text.slice(ISSUE_COORDINATION_PREFIX.length))?.deliveryId === deliveryId } catch { return false }
    })
  }

  function eventMatchesDelivery(record, deliveryId) {
    const event = record?.type === 'event' ? record.event : record
    if (!event || typeof event !== 'object') return false
    if (event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted)) {
      return event.data.inserted.some(message => messageMatchesDelivery(message, deliveryId))
    }
    if (event.type === 'user/message' || event.type === 'user/retry') {
      return messageMatchesDelivery(event.data?.message ?? event.data, deliveryId)
    }
    return false
  }

  function queueItemMatchesDelivery(item, deliveryId) {
    if (!item || typeof item !== 'object') return false
    return messageMatchesDelivery(item, deliveryId) || messageMatchesDelivery(item.message, deliveryId)
  }

  async function probeSendingDelivery(row) {
    if (!nonEmpty(row?.targetSessionId)) return { verdict: 'not-sent' }
    const sessionController = svc('sessionController')
    if (!sessionController || typeof sessionController.events !== 'function') {
      return { verdict: 'unreadable', reason: 'session-controller-unavailable' }
    }
    let page
    try {
      page = await sessionController.events(
        { address: { kind: 'session', sessionId: row.targetSessionId }, maxMessages: 500 },
        AbortSignal.timeout(10_000),
      )
    } catch (error) {
      const msg = String(error?.message ?? error)
      if (/not[- ]?found|missing|no such session/i.test(msg)) return { verdict: 'session-missing', reason: msg.slice(0, 200) }
      return { verdict: 'unreadable', reason: msg.slice(0, 200) }
    }
    if (!page || typeof page !== 'object' || !Array.isArray(page.records)) {
      return { verdict: 'unreadable', reason: 'event-log-unknown-shape' }
    }
    if (page.records.some(rec => eventMatchesDelivery(rec, row.id))) return { verdict: 'delivered' }
    if (page.truncated === true || page.hasMore === true) {
      return { verdict: 'unreadable', reason: 'event-log-truncated' }
    }
    if (page.hasMore !== false) {
      return { verdict: 'unreadable', reason: 'event-log-completeness-unknown' }
    }
    if (typeof sessionController.state !== 'function') {
      return { verdict: 'unreadable', reason: 'session-state-unavailable' }
    }
    let st
    try {
      st = await sessionController.state({ sessionId: row.targetSessionId }, AbortSignal.timeout(10_000))
    } catch (error) {
      return { verdict: 'unreadable', reason: String(error?.message ?? error).slice(0, 200) }
    }
    if (!st || typeof st !== 'object' || !Array.isArray(st.queue) || !Array.isArray(st.pendingInput)) {
      return { verdict: 'unreadable', reason: 'session-state-unknown-shape' }
    }
    const pending = [...st.queue, ...st.pendingInput, ...(Array.isArray(st.queuedMessages) ? st.queuedMessages : [])]
    if (pending.some(item => queueItemMatchesDelivery(item, row.id))) return { verdict: 'delivered' }
    if (page.records.length === 0) {
      return { verdict: 'unreadable', reason: 'event-log-empty' }
    }
    return { verdict: 'not-sent' }
  }

  async function reconcileSendingRows(runEpoch) {
    let dirty = false
    for (const rowId of Object.keys(document.deliveries)) {
      if (runEpoch !== epoch) return
      const row = document.deliveries[rowId]
      if (!row || row.noticeStatus !== 'sending' || activeSends.has(rowId)) continue
      const probe = await probeSendingDelivery(row)
      if (runEpoch !== epoch) return
      const current = document.deliveries[rowId]
      if (!current || current.noticeStatus !== 'sending' || activeSends.has(rowId)) continue
      const nowIso = isoOf(clock())
      if (probe.verdict === 'delivered') {
        document.deliveries[rowId] = { ...current, noticeStatus: 'delivered', noticeDeliveredAt: current.noticeDeliveredAt ?? nowIso, noticeError: null, updatedAt: nowIso }
        dirty = true
      } else if (probe.verdict === 'not-sent') {
        document.deliveries[rowId] = { ...current, noticeStatus: 'pending', noticeError: 'reconciled-sending-not-landed', updatedAt: nowIso }
        dirty = true
      } else {
        document.deliveries[rowId] = { ...current, noticeError: probe.reason ?? probe.verdict, updatedAt: nowIso }
        dirty = true
      }
    }
    if (dirty) persist()
  }

  function recordLatestPlan(spaceId, canonical, entry, index) {
    const k = scopeKey(spaceId, canonical)
    const prev = document.latestPlan[k]
    const nextOrder = eventOrderValue(entry, index)
    const prevOrder = prev ? { ms: prev.eventAtMs ?? 0, index: prev.pollIndex ?? -1 } : null
    if (!prevOrder || nextOrder.ms > prevOrder.ms || (nextOrder.ms === prevOrder.ms && nextOrder.index >= prevOrder.index)) {
      document.latestPlan[k] = {
        commentId: normalizeCommentId(entry.commentId),
        commentUrl: entry.url ?? entry.commentUrl ?? null,
        planDigest: entry.planDigest ?? null,
        divisionFingerprint: entry.divisionFingerprint ?? null,
        eventAtMs: nextOrder.ms,
        pollIndex: nextOrder.index,
      }
      return true
    }
    return false
  }

  function supersedeOlderRows(spaceId, canonical, latestDigest, nowIso) {
    if (!nonEmpty(latestDigest)) return false
    let changed = false
    for (const [id, row] of Object.entries(document.deliveries)) {
      if (row.spaceId !== spaceId || row.issueKey !== canonical || row.reason !== 'division-changed') continue
      if (NON_RETRYABLE_STATUSES.has(row.noticeStatus)) continue
      if (row.planDigest && row.planDigest !== latestDigest) {
        document.deliveries[id] = {
          ...row,
          noticeStatus: 'superseded',
          noticeError: `superseded by newer plan digest ${latestDigest.slice(0, 12)}`,
          updatedAt: nowIso,
        }
        changed = true
      }
    }
    return changed
  }

  function existingSemanticRow(rowSpec) {
    const commentId = normalizeCommentId(rowSpec.commentId)
    if (rowSpec.reason === 'division-changed' && nonEmpty(rowSpec.planDigest)) {
      return Object.values(document.deliveries).find(r =>
        r.spaceId === rowSpec.spaceId
        && r.issueKey === rowSpec.issueKey
        && r.reason === 'division-changed'
        && r.planDigest === rowSpec.planDigest
        && normalizeCommentId(r.commentId) === commentId,
      ) ?? null
    }
    if ((rowSpec.reason === 'discussion-question' || rowSpec.reason === 'discussion-reply') && commentId) {
      return Object.values(document.deliveries).find(r =>
        r.spaceId === rowSpec.spaceId
        && r.issueKey === rowSpec.issueKey
        && r.reason === rowSpec.reason
        && normalizeCommentId(r.commentId) === commentId
        && r.targetIssueKey === rowSpec.targetIssueKey
        && (r.digest ?? null) === (rowSpec.digest ?? null),
      ) ?? null
    }
    return null
  }

  async function deliverEntry(rowId, runEpoch) {
    const row = document.deliveries[rowId]
    if (!row || NON_RETRYABLE_STATUSES.has(row.noticeStatus) || row.noticeStatus === 'sending') return
    if (!deliveryAllowed()) return
    const latest = document.latestPlan[scopeKey(row.spaceId, row.issueKey)]
    if (row.reason === 'division-changed' && latest?.planDigest && row.planDigest && row.planDigest !== latest.planDigest) {
      document.deliveries[rowId] = { ...row, noticeStatus: 'superseded', noticeError: 'superseded by newer plan digest', updatedAt: isoOf(clock()) }
      persist()
      return
    }
    const routeIssueKey = row.targetIssueKey ?? row.issueKey
    const target = resolveCoordinationRecipient({
      store, executionStore, intakeStore, managerHandoverStore, ownerHandoverStore,
      workspaceRegistry: svc('workspaceRegistry'),
      spaceId: row.spaceId,
      issueKey: routeIssueKey,
      preferRole: row.preferRole ?? 'executor',
    })
    if (target?.ok !== true) {
      const status = ['paused', 'archived'].includes(target?.lifecycle) ? 'space-' + target.lifecycle : 'unavailable'
      document.deliveries[rowId] = { ...row, targetSessionId: null, noticeStatus: status, noticeError: target?.reason ?? 'no trusted recipient', updatedAt: isoOf(clock()) }
      persist()
      return
    }
    const nowIso = isoOf(clock())
    const sealed = {
      ...row,
      targetRole: target.role,
      targetSessionId: target.sessionId,
      fallbackFrom: target.fallbackFrom ?? null,
      noticeStatus: 'sending',
      noticeAttempts: (row.noticeAttempts ?? 0) + 1,
      noticeError: null,
      updatedAt: nowIso,
    }
    activeSends.add(rowId)
    try {
      document.deliveries[rowId] = sealed
      persist()
      if (runEpoch !== epoch) return

      const outcome = await attemptNoticeDelivery({
        sessionId: target.sessionId,
        envelope: renderPointerReminder(sealed),
        summary: `Hive 工单协同定位提醒：${sealed.issueKey}（${sealed.reason}）`,
        agents: svc('agents'),
        sessionController: svc('sessionController'),
        sourceKind: ISSUE_COORDINATION_SOURCE_KIND,
        canInject: () => {
          if (runEpoch !== epoch || !deliveryAllowed()) return false
          const cur = document.deliveries[rowId]
          if (!cur || cur.noticeStatus !== 'sending') return false
          const live = resolveCoordinationRecipient({
            store, executionStore, intakeStore, managerHandoverStore, ownerHandoverStore,
            workspaceRegistry: svc('workspaceRegistry'),
            spaceId: sealed.spaceId, issueKey: routeIssueKey, preferRole: sealed.preferRole ?? 'executor',
          })
          return live?.ok === true && live.sessionId === target.sessionId
        },
      })
      if (runEpoch !== epoch) return
      const current = document.deliveries[rowId]
      if (!current || current.noticeStatus !== 'sending') return
      const doneIso = isoOf(clock())
      document.deliveries[rowId] = {
        ...current,
        noticeStatus: outcome.status === 'cancelled-disabled' ? 'pending' : outcome.status,
        noticeError: outcome.error ?? null,
        noticeDeliveredAt: outcome.status === 'delivered' ? doneIso : (current.noticeDeliveredAt ?? null),
        updatedAt: doneIso,
      }
      persist()
    } finally {
      activeSends.delete(rowId)
    }
  }

  async function flushPending(runEpoch) {
    await reconcileSendingRows(runEpoch)
    if (!deliveryAllowed()) return
    for (const rowId of Object.keys(document.deliveries)) {
      if (runEpoch !== epoch) return
      const row = document.deliveries[rowId]
      if (!row || !['pending', 'unavailable', 'unsupported'].includes(row.noticeStatus)) continue
      if ((row.noticeAttempts ?? 0) >= 8) continue
      await deliverEntry(rowId, runEpoch)
    }
  }

  async function runConsume(events, runEpoch) {
    const nowMs = clock()
    const nowIso = isoOf(nowMs)
    const incoming = Array.isArray(events) ? events : (Array.isArray(events?.events) ? events.events : [])
    const polled = pollStore && typeof pollStore.listChanges === 'function' ? pollStore.listChanges({}) : []
    const combined = []
    const seenIds = new Set()
    for (const [idx, ev] of polled.entries()) {
      if (!ev || !nonEmpty(ev.id) || seenIds.has(ev.id)) continue
      seenIds.add(ev.id)
      combined.push({ event: ev, index: idx })
    }
    for (const ev of incoming) {
      if (!ev || !nonEmpty(ev.id) || seenIds.has(ev.id)) continue
      seenIds.add(ev.id)
      combined.push({ event: ev, index: combined.length })
    }

    let changed = false
    const eligible = []
    for (const item of combined) {
      const ev = item.event
      const eventAt = typeof ev.at === 'string' ? ev.at : nowIso
      if (isHistoryExpired(eventAt, nowMs, HISTORY_RETENTION_MS)) continue
      const cls = classifyCoordinationEvent(ev)
      if (!cls) continue
      const canonical = canonicalTicket(ev.issueKey)
      if (!canonical) continue
      const spaceId = spaceIdForEvent(ev, store, intakeStore)
      if (!spaceId) continue
      if (!lookupActiveSpace(store, spaceId)) continue
      if (cls.tracksPlan && nonEmpty(ev.planDigest)) {
        if (recordLatestPlan(spaceId, canonical, ev, item.index)) changed = true
      }
      eligible.push({ ev, cls, canonical, spaceId })
    }
    for (const [k, latest] of Object.entries(document.latestPlan)) {
      const sep = k.indexOf('|')
      if (sep <= 0) continue
      if (supersedeOlderRows(k.slice(0, sep), k.slice(sep + 1), latest.planDigest, nowIso)) changed = true
    }

    for (const { ev, cls, canonical, spaceId } of eligible) {
      const latest = document.latestPlan[scopeKey(spaceId, canonical)]
      const isSuperseded = cls.reason === 'division-changed' && latest?.planDigest && ev.planDigest && ev.planDigest !== latest.planDigest
      const rowId = 'coord:' + sha256(`${spaceId}|${canonical}|${ev.id}`).slice(0, 24)
      if (document.deliveries[rowId]) {
        if (isSuperseded && !NON_RETRYABLE_STATUSES.has(document.deliveries[rowId].noticeStatus)) {
          document.deliveries[rowId] = { ...document.deliveries[rowId], noticeStatus: 'superseded', noticeError: 'superseded by newer plan digest', updatedAt: nowIso }
          changed = true
        }
        continue
      }
      const targetIssueKey = canonicalTicket(cls.targetIssueKey) ?? canonical
      const commentId = normalizeCommentId(ev.commentId)
      const digest = ev.discussionDigest ?? ev.planDigest ?? null
      const dup = existingSemanticRow({ spaceId, issueKey: canonical, targetIssueKey, reason: cls.reason, commentId, planDigest: ev.planDigest ?? null, digest })
      if (dup) continue
      document.deliveries[rowId] = {
        id: rowId,
        spaceId,
        issueKey: canonical,
        targetIssueKey,
        commentId,
        commentUrl: ev.url ?? null,
        eventId: ev.id,
        eventKind: ev.kind ?? null,
        reason: cls.reason,
        preferRole: cls.preferRole,
        planDigest: ev.planDigest ?? null,
        divisionFingerprint: ev.divisionFingerprint ?? null,
        ...(cls.fromTicket ? { fromTicket: cls.fromTicket } : {}),
        ...(cls.toTicket ? { toTicket: cls.toTicket } : {}),
        ...(cls.replyTo ? { replyTo: cls.replyTo } : {}),
        ...(ev.discussionDigest ? { digest: ev.discussionDigest } : {}),
        targetRole: null,
        targetSessionId: null,
        fallbackFrom: null,
        noticeStatus: isSuperseded ? 'superseded' : 'pending',
        noticeAttempts: 0,
        noticeError: isSuperseded ? `superseded by newer plan digest ${latest.planDigest.slice(0, 12)}` : null,
        noticeDeliveredAt: null,
        updatedAt: nowIso,
      }
      changed = true
    }
    if (changed) persist()
    await flushPending(runEpoch)
  }

  let chain = Promise.resolve()
  function enqueue(fn) {
    const runEpoch = epoch
    chain = chain.then(() => (runEpoch !== epoch ? undefined : fn(runEpoch))).catch(error => {
      try { logger?.warn?.('dsh-ghost-hive issue coordination: ' + (error?.stack ?? error)) } catch { /* logger optional */ }
    })
    return chain
  }

  function consumeEvents(events = []) {
    return enqueue(runEpoch => runConsume(events, runEpoch))
  }

  function retry() { return consumeEvents([]) }

  /**
   * Notify once immediately after a verified local plan write changes division.
   * Subsequent poll echo carries the same planDigest & commentId and is deduplicated/suppressed.
   */
  function notifyLocalPlanChange(change) {
    if (!change || change.divisionChanged !== true || !nonEmpty(change.spaceId) || !nonEmpty(change.issueKey) || !nonEmpty(change.planDigest)) {
      return Promise.resolve()
    }
    const canonical = canonicalTicket(change.issueKey)
    if (!canonical) return Promise.resolve()
    const spaceId = change.spaceId.trim()
    const commentId = normalizeCommentId(change.commentId)
    return enqueue(async runEpoch => {
      const nowMs = clock()
      const nowIso = isoOf(nowMs)
      if (!lookupActiveSpace(store, spaceId)) return
      recordLatestPlan(spaceId, canonical, {
        at: nowIso,
        commentId,
        commentUrl: change.commentUrl ?? null,
        planDigest: change.planDigest,
        divisionFingerprint: change.divisionFingerprint ?? null,
      }, Number.MAX_SAFE_INTEGER)
      supersedeOlderRows(spaceId, canonical, change.planDigest, nowIso)
      if (!existingSemanticRow({ spaceId, issueKey: canonical, reason: 'division-changed', commentId, planDigest: change.planDigest })) {
        const rowId = 'coord:' + sha256(`${spaceId}|${canonical}|local-plan|${commentId ?? 'na'}|${change.planDigest}`).slice(0, 24)
        document.deliveries[rowId] = {
          id: rowId,
          spaceId,
          issueKey: canonical,
          targetIssueKey: canonical,
          commentId,
          commentUrl: change.commentUrl ?? null,
          eventId: `${canonical}/comment/${commentId ?? 'plan'}/local/${change.planDigest.slice(0, 12)}`,
          eventKind: 'comment',
          reason: 'division-changed',
          preferRole: 'executor',
          planDigest: change.planDigest,
          divisionFingerprint: change.divisionFingerprint ?? null,
          targetRole: null,
          targetSessionId: null,
          fallbackFrom: null,
          noticeStatus: 'pending',
          noticeAttempts: 0,
          noticeError: null,
          noticeDeliveredAt: null,
          updatedAt: nowIso,
        }
      }
      persist()
      await flushPending(runEpoch)
    })
  }

  /**
   * Notify once immediately after a verified local cross-issue discussion comment is posted.
   * Subsequent poll seeing the same (commentId, digest, targetIssueKey) never double-notifies.
   */
  function notifyLocalDiscussionChange(change) {
    if (!change || !DISCUSSION_KINDS.has(change.kind) || !nonEmpty(change.spaceId) || !nonEmpty(change.issueKey) || !nonEmpty(change.toTicket)) {
      return Promise.resolve()
    }
    const canonical = canonicalTicket(change.issueKey)
    const targetIssueKey = canonicalTicket(change.toTicket)
    if (!canonical || !targetIssueKey || repoKeyOfIssueKey(canonical) !== repoKeyOfIssueKey(targetIssueKey)) {
      return Promise.resolve()
    }
    const spaceId = change.spaceId.trim()
    const commentId = normalizeCommentId(change.commentId)
    const reason = change.kind === 'question' ? 'discussion-question' : 'discussion-reply'
    return enqueue(async runEpoch => {
      const nowIso = isoOf(clock())
      const space = lookupActiveSpace(store, spaceId)
      if (!space) return
      if (!isSameRepoActiveTicketIn({ space, targetIssueKey, threadRepoKey: repoKeyOfIssueKey(canonical)?.toLowerCase(), intakeStore, executionStore })) return
      if (!existingSemanticRow({ spaceId, issueKey: canonical, targetIssueKey, reason, commentId, digest: change.digest ?? null })) {
        const rowId = 'coord:' + sha256(`${spaceId}|${canonical}|local-disc|${commentId ?? 'na'}|${targetIssueKey}|${change.digest ?? ''}`).slice(0, 24)
        document.deliveries[rowId] = {
          id: rowId,
          spaceId,
          issueKey: canonical,
          targetIssueKey,
          commentId,
          commentUrl: change.commentUrl ?? null,
          eventId: `${canonical}/comment/${commentId ?? 'disc'}/local/${String(change.digest ?? '').slice(0, 12)}`,
          eventKind: 'comment',
          reason,
          preferRole: 'executor',
          planDigest: null,
          divisionFingerprint: null,
          fromTicket: canonicalTicket(change.fromTicket) ?? null,
          toTicket: targetIssueKey,
          ...(normalizeCommentId(change.replyTo) ? { replyTo: normalizeCommentId(change.replyTo) } : {}),
          ...(change.digest ? { digest: change.digest } : {}),
          targetRole: null,
          targetSessionId: null,
          fallbackFrom: null,
          noticeStatus: 'pending',
          noticeAttempts: 0,
          noticeError: null,
          noticeDeliveredAt: null,
          updatedAt: nowIso,
        }
        persist()
      }
      await flushPending(runEpoch)
    })
  }

  /**
   * Read-only pre-action / recovery / post-Session-switch check against latest plan events
   * and the real 2-arg workRecordStore.get(issueKey, workKey) plan baseline.
   */
  function recheckBeforeAction({ spaceId, issueKey, expectedPlanDigest = null, expectedDivisionFingerprint = null } = {}) {
    const canonical = canonicalTicket(issueKey)
    if (!canonical) {
      return { upToDate: false, stale: false, needsReread: true, issueKey: issueKey ?? null, reason: '工单引用无效' }
    }
    const latest = document.latestPlan[scopeKey(spaceId, canonical)] ?? null
    const planRecord = readPlanRecord(workRecordStore, spaceId, canonical)
    const baselineComment = hasReliablePlanBaseline(planRecord) ? planRecord.baseline.comment : null
    const baselineUpdatedMs = planRecord?.baseline?.updatedAt ? Date.parse(planRecord.baseline.updatedAt) : 0
    const latestMs = latest?.eventAtMs ?? 0
    const usePolled = latest && latestMs >= baselineUpdatedMs
    const latestPlanDigest = usePolled ? latest.planDigest : (baselineComment?.digest ?? latest?.planDigest ?? null)
    const latestDivisionFingerprint = usePolled
      ? latest.divisionFingerprint
      : (hasReliablePlanBaseline(planRecord) ? planDivisionFingerprint(planRecord.baseline.plan) : (latest?.divisionFingerprint ?? null))
    const latestCommentUrl = usePolled ? (latest.commentUrl ?? baselineComment?.url ?? null) : (baselineComment?.url ?? latest?.commentUrl ?? null)

    const digestMismatch = nonEmpty(expectedPlanDigest) && nonEmpty(latestPlanDigest) && expectedPlanDigest !== latestPlanDigest
    const divisionMismatch = nonEmpty(expectedDivisionFingerprint) && nonEmpty(latestDivisionFingerprint) && expectedDivisionFingerprint !== latestDivisionFingerprint
    const stale = Boolean(digestMismatch || divisionMismatch)
    const rows = Object.values(document.deliveries).filter(r => r.spaceId === spaceId && ((r.targetIssueKey ?? r.issueKey) === canonical || r.issueKey === canonical))
    const missedCount = rows.filter(r => ['pending', 'sending', 'unavailable', 'unsupported'].includes(r.noticeStatus)).length
    const unreadDiscussions = rows.filter(r => (r.reason === 'discussion-question' || r.reason === 'discussion-reply') && r.targetIssueKey === canonical && r.noticeStatus !== 'superseded').length
    const pendingVerification = rows.filter(r => r.reason.startsWith('plan-comment-') && r.noticeStatus !== 'superseded').length
    const recipient = resolveCoordinationRecipient({
      store, executionStore, intakeStore, managerHandoverStore, ownerHandoverStore,
      workspaceRegistry: svc('workspaceRegistry'),
      spaceId, issueKey: canonical, preferRole: 'executor',
    })
    return {
      upToDate: !stale && missedCount === 0,
      stale,
      needsReread: stale || missedCount > 0 || unreadDiscussions > 0,
      issueKey: canonical,
      issueUrl: issueUrlOf(canonical),
      latestCommentUrl,
      latestPlanDigest,
      latestDivisionFingerprint,
      missedCount,
      unreadDiscussions,
      pendingVerification,
      ownerFollowupNeeded: recipient?.ok === true && recipient.role === 'owner',
      yieldsWriteOwnership: false,
    }
  }

  return {
    consumeEvents,
    retry,
    notifyLocalPlanChange,
    notifyLocalDiscussionChange,
    recheckBeforeAction,
    deliveries() { return Object.values(document.deliveries).map(row => structuredClone(row)) },
    latestPlans() { return structuredClone(document.latestPlan) },
    summary() {
      const rows = Object.values(document.deliveries)
      return {
        deliveries: rows.length,
        delivered: rows.filter(r => r.noticeStatus === 'delivered').length,
        pending: rows.filter(r => ['pending', 'sending', 'unavailable', 'unsupported'].includes(r.noticeStatus)).length,
        superseded: rows.filter(r => r.noticeStatus === 'superseded').length,
      }
    },
    clearAll() {
      epoch += 1
      document = { version: 1, deliveries: {}, latestPlan: {} }
      persist()
    },
    dispose() { epoch += 1 },
  }
}

export default createIssueCoordinationService
