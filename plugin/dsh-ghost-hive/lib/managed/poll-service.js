import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readGitHubIssue, readIssueCloseEvents } from '../github-issue.js'
import { readIssueComments } from '../poll/github.js'
import { createPollHub } from '../poll/hub.js'
import { comparePollComments, commentContentHash, createManagedIssueFetcher } from '../poll/source.js'
import { classifyTarget, buildReview, summaryOf, fingerprintTargets, classifyCommentChanges, decisionOfItems, deriveLedgerCloseReceipt } from '../external-change.js'
import { classifyComment, parseWorkMarker, normalizeBody } from '../work-record/index.js'
import { hasReliablePlanBaseline, planSyncWorkKey } from '../work-record/plan.js'
import { evaluateCommentPlanStatus, evaluateCommentDiscussionStatus } from '../coordination/issue-discussion.js'
import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { spaceLifecycleOf } from '../store.js'

const execFileAsync = promisify(execFile)

export const DEFAULT_POLL_INTERVAL_MS = 300_000
export const DEFAULT_POLL_STAGGER_SLOTS = 6
export const BACKGROUND_POLL_SESSION = 'background-issue-poll'

function objectOf(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function pick(...values) {
  for (const value of values) if (value !== undefined && value !== null) return value
  return undefined
}

/** Resolve the background polling interval and enable switch. Flat keys win over nested ones. */
export function resolveManagedPollConfig(config = {}) {
  const nested = objectOf(config?.poll)
  const managed = objectOf(config?.managedPoll)
  const rawInterval = pick(config?.pollIntervalMs, nested.intervalMs, config?.managedPollIntervalMs, managed.intervalMs, DEFAULT_POLL_INTERVAL_MS)
  const numeric = Number(rawInterval)
  const intervalMs = Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : DEFAULT_POLL_INTERVAL_MS
  const rawDelay = pick(config?.pollStartupDelayMs, nested.startupDelayMs, 0)
  const delayNumeric = Number(rawDelay)
  const startupDelayMs = Number.isFinite(delayNumeric) && delayNumeric >= 0 ? Math.floor(delayNumeric) : 0
  return {
    enabled: pick(config?.pollEnabled, nested.enabled, config?.managedPollEnabled, managed.enabled, true) !== false,
    intervalMs,
    startupDelayMs,
  }
}

function normalizeRef(record) {
  return {
    host: record.host ?? 'github.com',
    owner: record.owner,
    repo: record.repo,
    number: record.number,
    repoKey: record.repoKey,
    key: record.repoKey + '#' + record.number,
    url: record.url,
  }
}

function observedOf(current, close) {
  return {
    title: current.title ?? null,
    body: current.body ?? current.bodyExcerpt ?? '',
    state: current.state ?? null,
    labels: current.labels ?? [],
    parent: current.parent?.key ?? null,
    relations: [
      ...(current.subIssues ?? []).map(item => item.key ?? 'unresolved#' + (item.number ?? '?')),
      ...(current.related?.explicit ?? []).map(item => item.key ?? 'unresolved#' + (item.number ?? '?')),
    ].sort(),
    dependencies: [
      ...(current.blockedBy ?? []).map(item => item.key ?? 'unresolved#' + (item.number ?? '?')),
    ].sort(),
    dependenciesTruncated: Boolean(current.blockedByTruncated) || (current.blockedByTotal ?? 0) > (current.blockedBy ?? []).length,
    close: close ? { actor: close.actor, eventId: close.eventId, eventAt: close.eventAt, closedAt: close.closedAt, source: close.source } : null,
  }
}

function commentItemsOf(result, comment) {
  const commentId = comment.commentId
  const author = comment.author ?? null
  if (result.source === 'automatic-edited') {
    const summary = '评论 ' + commentId + ' 与可信回执不一致，先核实来源，不按自动记录或授权处理'
    return {
      status: 'needs-verification', source: 'automatic-edited', severity: 'confirm', decision: 'wait-for-confirmation',
      summary,
      items: [{ kind: 'comment-needs-verification', severity: 'confirm', summary, commentId, author, source: 'automatic-edited' }],
    }
  }
  if (result.source === 'unconfirmed') {
    const summary = '评论 ' + commentId + ' 带工作记录标记但缺少可信回执，先核实来源，不按自动记录或授权处理'
    return {
      status: 'needs-verification', source: 'unconfirmed', severity: 'confirm', decision: 'wait-for-confirmation',
      summary,
      items: [{ kind: 'comment-source-unknown', severity: 'confirm', summary, commentId, author, source: 'unconfirmed' }],
    }
  }
  if (result.source === 'account-unverified' || result.source === 'marker-unverified') {
    const summary = result.source === 'account-unverified'
      ? '评论 ' + commentId + ' 所在仓库绑定账号未核验，不能判为自写，先核实来源'
      : '评论 ' + commentId + ' 带工作记录标记，但本地无对应可信回执或标记摘要不一致，先核实来源，不按自动记录或授权处理'
    return {
      status: 'needs-verification', source: result.source, severity: 'confirm', decision: 'wait-for-confirmation',
      summary,
      items: [{ kind: 'comment-source-unknown', severity: 'confirm', summary, commentId, author, source: result.source }],
    }
  }
  if (!author) {
    const summary = '评论 ' + commentId + ' 缺少作者身份，来源未知，先核实来源'
    return {
      status: 'unknown', source: 'unknown', severity: 'confirm', decision: 'wait-for-confirmation',
      summary,
      items: [{ kind: 'comment-source-unknown', severity: 'confirm', summary, commentId, author: null, source: 'unknown' }],
    }
  }
  const contentItems = classifyCommentChanges({ body: comment.body })
  const items = contentItems.map(item => ({
    kind: 'comment-' + item.kind,
    severity: item.severity,
    summary: '评论 ' + commentId + '（' + author + '）：' + item.summary,
    commentId,
    author,
    source: result.source === 'human' ? 'human' : result.source,
  }))
  const decision = decisionOfItems(items)
  const severity = items.some(item => item.severity === 'pause') ? 'pause' : items.some(item => item.severity === 'confirm') ? 'confirm' : 'info'
  return {
    status: 'external',
    source: 'human',
    sameAccount: result.sameAccount === true,
    severity,
    decision,
    summary: items.filter(item => item.severity === severity).map(item => item.summary).slice(0, 3).join('；') || items[0]?.summary || '人工评论',
    items,
  }
}

function planEventFields(planMeta) {
  if (!planMeta?.isPlan) return {}
  return {
    planComment: true,
    ...(planMeta.planMalformed ? { planMalformed: true } : {}),
    planAuthorized: planMeta.planAuthorized === true,
    planEcho: planMeta.planEcho === true,
    planChanged: planMeta.planChanged === true,
    divisionChanged: planMeta.divisionChanged === true,
    planDigest: planMeta.planDigest ?? null,
    ...(planMeta.previousPlanDigest ? { previousPlanDigest: planMeta.previousPlanDigest } : {}),
    ...(planMeta.divisionFingerprint ? { divisionFingerprint: planMeta.divisionFingerprint } : {}),
  }
}

function discussionEventFields(discussionMeta) {
  if (!discussionMeta?.isDiscussion) return {}
  return {
    discussionComment: true,
    ...(discussionMeta.discussionMalformed ? { discussionMalformed: true } : {}),
    discussionAuthorized: discussionMeta.discussionAuthorized === true,
    discussionTargetActive: discussionMeta.discussionTargetActive === true,
    ...(discussionMeta.discussionKind ? { discussionKind: discussionMeta.discussionKind } : {}),
    ...(discussionMeta.discussionFrom ? { discussionFrom: discussionMeta.discussionFrom } : {}),
    ...(discussionMeta.discussionTo ? { discussionTo: discussionMeta.discussionTo } : {}),
    ...(discussionMeta.discussionReplyTo ? { discussionReplyTo: discussionMeta.discussionReplyTo } : {}),
    ...(discussionMeta.discussionDigest ? { discussionDigest: discussionMeta.discussionDigest } : {}),
  }
}

function buildCommentEvent(issueKey, comment, result, now, eventId = null, edited = false, planMeta = null, discussionMeta = null) {
  const commentId = comment.commentId
  const planFields = planEventFields(planMeta)
  const discussionFields = discussionEventFields(discussionMeta)
  const base = {
    id: eventId ?? issueKey + '/comment/' + commentId,
    issueKey,
    kind: 'comment',
    commentId,
    url: comment.url,
    author: comment.author ?? null,
    createdAt: comment.createdAt ?? null,
    at: now,
    commentEvent: true,
    ...(edited ? { edited: true } : {}),
    ...planFields,
    ...discussionFields,
  }
  if (planMeta?.planStatus === 'echo') {
    return {
      status: 'self',
      event: {
        ...base,
        kind: 'self-work-comment',
        source: 'automatic',
        recordKey: planMeta.recordKey ?? null,
        severity: 'info',
        decision: 'continue',
        summary: '自写计划评论回声（摘要已核实），不作为外部变更、授权或提醒触发',
        items: [],
      },
      items: [],
    }
  }
  if (planMeta?.planStatus === 'malformed') {
    const summary = '评论 ' + commentId + ' 含异常计划标记，先核实来源，不触发改派'
    const item = { kind: 'comment-source-unknown', severity: 'confirm', summary, commentId, author: comment.author ?? null, source: 'marker-unverified' }
    return {
      status: 'needs-verification',
      event: { ...base, source: 'marker-unverified', severity: 'confirm', decision: 'wait-for-confirmation', summary, items: [item] },
      items: [item],
    }
  }
  if (planMeta?.planStatus === 'unknown-author') {
    const summary = '计划评论 ' + commentId + ' 缺少作者身份，来源未知，先核实来源，不触发改派'
    const item = { kind: 'comment-source-unknown', severity: 'confirm', summary, commentId, author: null, source: 'unknown' }
    return {
      status: 'unknown',
      event: { ...base, source: 'unknown', severity: 'confirm', decision: 'wait-for-confirmation', summary, items: [item] },
      items: [item],
    }
  }
  if (planMeta?.planStatus === 'changed') {
    return {
      status: 'plan',
      event: {
        ...base,
        source: 'plan',
        recordKey: planMeta.recordKey ?? null,
        severity: 'info',
        decision: 'continue',
        summary: planMeta.divisionChanged ? '计划评论已更新（分工变化），请按原单链接只读核对最新分工' : '计划评论已更新（无分工变化）',
        items: [],
      },
      items: [],
    }
  }
  if (result.source === 'automatic' && result.receiptVerified === true) {
    return {
      status: 'self',
      event: {
        ...base,
        kind: 'self-work-comment',
        source: 'automatic',
        recordKey: result.recordKey ?? null,
        severity: 'info',
        decision: 'continue',
        summary: '自写工作评论（回执已核实' + (result.recordKey ? '：' + result.recordKey : '') + '），不作为外部变更、授权或派单触发',
        items: [],
      },
      items: [],
    }
  }
  if (result.source === 'automatic-edited' || result.source === 'unconfirmed' || result.source === 'account-unverified' || result.source === 'marker-unverified') {
    const built = commentItemsOf(result, comment)
    return {
      status: built.status,
      event: { ...base, source: built.source, severity: built.severity, decision: built.decision, summary: built.summary, items: built.items },
      items: built.items,
    }
  }
  const built = commentItemsOf(result, comment)
  return {
    status: built.status,
    event: {
      ...base,
      source: built.source,
      sameAccount: built.sameAccount === true,
      severity: built.severity,
      decision: built.decision,
      summary: built.summary,
      items: built.items,
    },
    items: built.items,
  }
}

function holdsFor(targets) {
  return targets.filter(target => target.decision !== 'continue').map(target => ({
    key: target.key,
    code: target.decision === 'pause-verify' ? 'close-or-source-verify' : 'external-change-confirm',
    reason: target.items.filter(item => item.severity !== 'info').map(item => item.summary).slice(0, 3).join('；') || '外部变更待确认',
  }))
}

/** Keep the #201 classifier contract; only downgrade its result when the polling route or receipt itself cannot be trusted. */
function classifyPolledComment(comment, { ref, records, receiptsByAnchor, viewer, now, accountVerified }) {
  const result = classifyComment({ ...comment, author: comment.author }, { ref, records, receiptsByAnchor, viewer, now })
  if (result.source === 'automatic' && !accountVerified) {
    return { ...result, source: 'account-unverified', receiptVerified: false, needsVerification: true }
  }
  if (result.source !== 'human') return result
  const body = String(comment.body ?? '')
  if (!body.includes('ghost-hive-work-record')) return result
  const marker = parseWorkMarker(body, ref.key)
  const keyMatch = /(?:^|\s)key=(wr-[0-9a-f]{16})(?:\s|$)/.exec(body)
  const mentionKey = marker?.workKey ?? keyMatch?.[1] ?? null
  const local = mentionKey ? records.find(item => item.workKey === mentionKey) ?? null : null
  const trustedMarkdown = normalizeBody(local?.markdown ?? '')
  if (local?.receipt && trustedMarkdown && normalizeBody(body).endsWith(trustedMarkdown)) return result
  return { ...result, source: 'marker-unverified', receiptVerified: false, needsVerification: true, recordKey: mentionKey }
}

function pendingItemsOnly(items) {
  const seen = new Set()
  const pending = []
  for (const item of items) {
    if (!item || item.severity === 'info') continue
    const identity = [item.kind ?? '', item.commentId ?? '', item.author ?? '', item.summary ?? ''].join('|')
    if (seen.has(identity)) continue
    seen.add(identity)
    pending.push(structuredClone(item))
  }
  return pending
}

function rememberReceipt(map, id, record) {
  map.set(id, record)
  map.set(String(id), record)
  const numeric = Number(id)
  if (Number.isSafeInteger(numeric)) map.set(numeric, record)
}

/** Background read-only poller for already-taken-over issues. Never starts, approves, edits or dispatches work. */
export function createManagedPollService(options = {}) {
  const intakeStore = options.intakeStore
  const pollStore = options.pollStore
  const workRecordStore = options.workRecordStore ?? null
  const executionStore = options.executionStore ?? null
  const listSpaces = options.listSpaces ?? (() => (typeof options.store?.listSpaces === 'function' ? options.store.listSpaces({ includeArchived: true }) : []))
  const readIssue = options.readIssue ?? readGitHubIssue
  const readComments = options.readComments ?? readIssueComments
  const readEvents = options.readEvents ?? readIssueCloseEvents
  const exec = options.exec ?? execFileAsync
  const env = options.env ?? process.env
  const ghPath = options.ghPath ?? 'gh'
  const logger = options.logger ?? null
  const timers = options.timers ?? { setTimeout, clearTimeout, setInterval, clearInterval }
  const clock = options.now ?? (() => new Date())
  const resolved = options.config ? resolveManagedPollConfig(options.config) : resolveManagedPollConfig({
    pollEnabled: options.enabled,
    pollIntervalMs: options.intervalMs,
    pollStartupDelayMs: options.startupDelayMs,
  })
  if (Number.isFinite(Number(options.intervalMs)) && Number(options.intervalMs) > 0) resolved.intervalMs = Math.floor(Number(options.intervalMs))
  if (options.enabled === false) resolved.enabled = false
  const configObject = options.config ?? {}
  const staggerRaw = pick(options.staggerSlots, configObject.pollStaggerSlots, configObject.poll?.staggerSlots, configObject.managedPoll?.staggerSlots, DEFAULT_POLL_STAGGER_SLOTS)
  const staggerNumeric = Number(staggerRaw)
  resolved.staggerSlots = Number.isFinite(staggerNumeric) && staggerNumeric >= 1 ? Math.min(1000, Math.floor(staggerNumeric)) : DEFAULT_POLL_STAGGER_SLOTS
  const canPoll = typeof options.canPoll === 'function' ? options.canPoll : () => true
  let disposed = false
  let intervalHandle = null
  let startupHandle = null
  let chain = Promise.resolve()
  let lastSummary = null
  let nextPrPoll = 0
  const initialRateLimits = {}
  const initialLastSuccessAt = {}
  const noteRepoLimit = (repoKey, entry) => {
    if (!repoKey) return
    if (!initialRateLimits[repoKey] || initialRateLimits[repoKey].resetAt < entry.resetAt) initialRateLimits[repoKey] = entry
  }
  for (const [targetKey, target] of Object.entries(pollStore.snapshot().targets ?? {})) {
    if (!target) continue
    if (!targetKey.startsWith('consumer:') && target.lastSuccessAt) {
      const ms = Date.parse(target.lastSuccessAt)
      if (Number.isFinite(ms)) initialLastSuccessAt[target.issueKey] = ms
    }
    if (Number.isFinite(Number(target.rateLimitUntil)) && Number(target.rateLimitUntil) > 0) {
      const entry = { resetAt: Number(target.rateLimitUntil), source: target.rateLimitSource ?? 'persisted', status: target.rateLimitStatus ?? null }
      if (targetKey.startsWith('consumer:')) continue
      if (targetKey.startsWith('repo:')) {
        noteRepoLimit(target.repoKey ?? targetKey.slice('repo:'.length), entry)
      } else {
        initialRateLimits[target.issueKey] = entry
        noteRepoLimit(target.repoKey ?? target.issueKey.split('#')[0], entry)
      }
    }
  }
  const ownsHub = !options.hub
  const hub = options.hub ?? createPollHub({
    now: clock,
    intervalMs: resolved.intervalMs,
    staggerSlots: resolved.staggerSlots,
    store: pollStore,
    initialRateLimits,
    initialLastSuccessAt,
    logger,
    rateLimitBaseDelayMs: options.rateLimitBaseDelayMs,
  })
  const managedConsumerIds = new Set()
  const managedConsumerId = issueKey => 'managed:' + issueKey

  const nowIso = () => {
    const value = clock()
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
  }

  function persistError(existingTarget, issueKey, spaceId, message, now) {
    if (!existingTarget) return
    try {
      pollStore.save({ ...existingTarget, lastCheckedAt: now, lastError: message })
    } catch (error) {
      logger?.warn?.('dsh-ghost-hive poll state save failed: ' + (error?.message ?? error))
    }
  }

  function persistRateLimit(existingTarget, issueKey, repoKey, spaceId, message, now, resetAt, info = {}) {
    const rateFields = {
      lastCheckedAt: now,
      lastError: message,
      rateLimitUntil: resetAt,
      rateLimitSource: info.source ?? 'retry-after',
      rateLimitStatus: info.status ?? null,
    }
    try {
      pollStore.save(existingTarget
        ? { ...existingTarget, ...rateFields }
        : {
            issueKey,
            spaceId: spaceId ?? null,
            repoKey,
            initializedAt: '',
            lastSuccessAt: null,
            seenComments: {},
            pendingCommentItems: [],
            ...rateFields,
          })
      if (repoKey) {
        const repoRowKey = 'repo:' + repoKey
        const priorRepo = pollStore.get(repoRowKey)
        pollStore.save({
          ...(priorRepo ?? {}),
          issueKey: repoRowKey,
          repoKey,
          initializedAt: priorRepo?.initializedAt || now,
          lastSuccessAt: priorRepo?.lastSuccessAt ?? null,
          seenComments: priorRepo?.seenComments ?? {},
          ...rateFields,
        })
      }
    } catch (error) {
      logger?.warn?.('dsh-ghost-hive poll rate limit save failed: ' + (error?.message ?? error))
    }
  }

  async function processTarget(record, spaces, shared) {
    const key = record.repoKey + '#' + record.number
    const now = nowIso()
    const space = spaces.find(item => item.id === record.spaceId)
    if (!space) return { status: 'skipped', issueKey: key, reason: 'space-missing' }
    if (spaceLifecycleOf(space) !== 'active') return { status: 'skipped', issueKey: key, reason: 'space-' + spaceLifecycleOf(space) }
    const repo = allSpaceRepos(space).find(item => repositoryKey(item) === record.repoKey)
    if (!repo) return { status: 'skipped', issueKey: key, reason: 'repo-not-bound' }
    const ref = normalizeRef(record)
    const existingTarget = pollStore.get(key)
    const initial = !existingTarget || !existingTarget.initializedAt
    const originUrl = repo.remote?.url ?? null
    const repoPath = repo.workspacePath
    const accountVerified = repo.account?.status === 'verified' && typeof repo.account.login === 'string' && repo.account.login.length > 0
    const expectedLogin = accountVerified ? repo.account.login : null
    const current = shared.current
    const snapshot = shared.commentSnapshot ?? shared
    const baselineState = record.baseline?.state ?? record.issueState ?? 'OPEN'
    let events = null
    let eventsError = null
    if (current.state === 'CLOSED' && baselineState !== 'CLOSED') {
      try {
        events = await readEvents({ exec, repoPath, originUrl, ref, env, ghPath })
      } catch (error) {
        eventsError = error?.message ?? String(error)
      }
    }
    const accountLogin = expectedLogin
    const closeReceipt = deriveLedgerCloseReceipt({
      record,
      integrationSettleStore: options.integrationSettleStore ?? null,
      mainSettleStore: options.mainSettleStore ?? null,
      integrationMergeStore: options.integrationMergeStore ?? null,
    })
    const factTarget = classifyTarget({ record, current, events, eventsError, accountLogin, closeReceipt, intakeRecords: intakeStore.listTakeovers?.() ?? [record] })
    factTarget.observed = observedOf(current, factTarget.close)
    const factFingerprint = fingerprintTargets([factTarget])
    const factItems = factTarget.items ?? []
    const factsHaveChange = factTarget.decision !== 'continue' || factItems.length > 0

    const comments = [...(snapshot.comments ?? [])].sort(comparePollComments)
    const newChanges = []
    const commentItems = initial ? [] : structuredClone(existingTarget.pendingCommentItems ?? [])
    let seenComments = {}
    let initializedNow = false

    const records = typeof workRecordStore?.list === 'function' ? workRecordStore.list({ issueKey: key }) : []
    const planRecord = records.find(item => item?.kind === 'plan' && item.workKey === planSyncWorkKey(record.spaceId, key))
      ?? records.find(item => item?.kind === 'plan' && item.spaceId === record.spaceId && hasReliablePlanBaseline(item))
      ?? null
    const planSeenFields = (comment, planMeta) => planMeta.isPlan
      ? { planComment: true, url: comment.url ?? null, planDigest: planMeta.planDigest ?? null, divisionFingerprint: planMeta.divisionFingerprint ?? null }
      : {}
    if (initial) {
      initializedNow = true
      const commentRef = { ...ref, key, repoKey: record.repoKey }
      for (const comment of comments) {
        const planMeta = evaluateCommentPlanStatus({ comment, ref: commentRef, planRecord, expectedLogin, accountVerified })
        seenComments[comment.commentId] = {
          status: 'baseline',
          hash: commentContentHash(comment),
          ...planSeenFields(comment, planMeta),
        }
      }
    } else {
      seenComments = structuredClone(existingTarget.seenComments ?? {})
      const receiptsByAnchor = new Map()
      for (const item of records) {
        if (!item?.receipt) continue
        rememberReceipt(receiptsByAnchor, item.receipt.commentId, item)
      }
      const currentIds = new Set(comments.map(comment => comment.commentId))
      for (const comment of comments) {
        const prior = seenComments[comment.commentId]
        const hash = commentContentHash(comment)
        if (prior && prior.hash === hash && prior.status !== 'missing') continue
        if (prior && prior.hash === undefined && prior.status !== 'missing') {
          seenComments[comment.commentId] = { ...prior, hash }
          continue
        }
        const commentRef = { ...ref, key, repoKey: record.repoKey }
        const planMeta = evaluateCommentPlanStatus({ comment, ref: commentRef, planRecord, priorSeen: prior, expectedLogin, accountVerified })
        const isSameRepoActiveTicket = candidateKey => {
          const intakes = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
          const targetIntake = intakes.find(item => item?.spaceId === record.spaceId
            && (item.repoKey + '#' + item.number).toLowerCase() === String(candidateKey ?? '').toLowerCase()) ?? null
          if (!targetIntake || targetIntake.repoKey.toLowerCase() !== String(record.repoKey).toLowerCase()) return false
          if (targetIntake.issueState === 'CLOSED' || targetIntake.scope?.state === 'cancelled' || targetIntake.takeover?.state === 'released') return false
          if (typeof executionStore?.list === 'function') {
            const execRec = executionStore.list().find(item => item?.spaceId === record.spaceId
              && (item.issueKey ?? (item.repoKey + '#' + item.number)).toLowerCase() === String(candidateKey ?? '').toLowerCase()) ?? null
            if (execRec && (execRec.status === 'failed' || execRec.status === 'cancelled')) return false
          }
          return true
        }
        const discussionMeta = !planMeta.isPlan
          ? evaluateCommentDiscussionStatus({ comment, ref: commentRef, planRecord, expectedLogin, accountVerified, isSameRepoActiveTicket })
          : null
        const result = classifyPolledComment({
          ...comment,
          author: comment.author,
        }, { ref: commentRef, records, receiptsByAnchor, viewer: snapshot.viewer, now, accountVerified })
        const changed = Boolean(prior)
        const restored = Boolean(prior && prior.status === 'missing')
        const eventId = changed
          ? key + '/comment/' + comment.commentId + '/' + (restored ? 'restored' : 'rev') + '/' + hash.slice(0, 12)
          : null
        const built = buildCommentEvent(key, comment, result, now, eventId, changed, planMeta, discussionMeta)
        if (restored) built.event.restored = true
        seenComments[comment.commentId] = {
          status: built.status,
          source: built.event.source,
          decision: built.event.decision,
          eventId: built.event.id,
          hash,
          ...planSeenFields(comment, planMeta),
        }
        newChanges.push(built.event)
        commentItems.push(...built.items)
      }
      for (const [commentId, prior] of Object.entries(seenComments)) {
        if (!prior || prior.status === 'missing' || currentIds.has(commentId)) continue
        const source = prior.source ?? 'baseline'
        const summary = prior.planComment
          ? '已记录计划评论 ' + commentId + ' 在工单中消失（可能被删除）；先核实来源，不自动改派'
          : '已记录评论 ' + commentId + ' 在工单中消失（可能被删除）；先核实来源，不按自动记录或授权处理'
        const item = { kind: 'comment-needs-verification', severity: 'confirm', summary, commentId, source: 'comment-removed' }
        const event = {
          id: key + '/comment/' + commentId + '/removed/' + (prior.hash?.slice(0, 12) ?? 'na'),
          issueKey: key,
          kind: 'comment-removed',
          commentId,
          ...(prior.url ? { url: prior.url } : {}),
          ...(prior.planComment ? { planComment: true } : {}),
          ...(prior.planDigest ? { planDigest: prior.planDigest } : {}),
          source: source === 'automatic' ? 'automatic-missing' : source,
          at: now,
          severity: 'confirm',
          decision: 'wait-for-confirmation',
          summary,
          items: [item],
          edited: true,
        }
        newChanges.push(event)
        commentItems.push(item)
        seenComments[commentId] = { ...prior, status: 'missing', decision: 'wait-for-confirmation', eventId: event.id }
      }
    }

    const combinedItems = [...factItems, ...commentItems]
    const combinedDecision = decisionOfItems(combinedItems)
    const targetForReview = {
      ...factTarget,
      items: combinedItems,
      decision: combinedDecision,
    }
    const existingReview = record.externalReview ?? null
    const existingHold = record.hold ?? null
    const storedTargets = Array.isArray(existingReview?.targets) ? existingReview.targets : []
    const reviewTargets = existingReview
      ? (storedTargets.some(target => target?.key === key)
        ? storedTargets.map(target => target?.key === key ? targetForReview : structuredClone(target))
        : [...storedTargets.map(target => structuredClone(target)), targetForReview])
      : [targetForReview]
    const provisional = buildReview({ requestedKey: key, targets: reviewTargets, checkedAt: now })
    const review = { ...provisional, summary: summaryOf(provisional) }
    const holds = holdsFor([targetForReview])
    const factsChanged = initial ? factsHaveChange : factFingerprint !== (existingTarget.lastFactFingerprint ?? null)
    const substantiveChange = newChanges.some(event => event.kind !== 'self-work-comment')
    const observationChanged = initial || substantiveChange || factsChanged
    const holdMissing = holds.some(hold => !(existingHold?.active === true && existingHold?.code === hold.code && existingHold?.reviewFingerprint === review.fingerprint))
    const shouldRecordReview = !(existingReview && !observationChanged) && (existingReview?.fingerprint !== review.fingerprint || holdMissing)
    if (shouldRecordReview) {
      if (disposed) return { status: 'skipped', issueKey: key, reason: 'disposed' }
      const saved = intakeStore.recordExternalReview({
        ref,
        sessionId: BACKGROUND_POLL_SESSION,
        review,
        holds,
      })
      if (!saved?.found) return { status: 'skipped', issueKey: key, reason: 'intake-missing' }
    }
    const effectiveReviewFingerprint = existingReview && !shouldRecordReview ? existingReview.fingerprint : review.fingerprint
    const effectiveDecision = existingReview && !shouldRecordReview && !observationChanged ? (existingReview.decision ?? combinedDecision) : review.decision

    if (!initial) {
      const previousFactFingerprint = existingTarget.lastFactFingerprint ?? null
      if (factFingerprint !== previousFactFingerprint) {
        newChanges.unshift({
          id: key + '/facts/' + factFingerprint,
          issueKey: key,
          spaceId: record.spaceId,
          kind: 'issue-facts',
          at: now,
          decision: factTarget.decision,
        severity: factsHaveChange ? (factItems.some(item => item.severity === 'pause') ? 'pause' : factItems.some(item => item.severity === 'confirm') ? 'confirm' : 'info') : 'info',
          close: factTarget.close ?? null,
          summary: factsHaveChange
            ? (factTarget.items.filter(item => item.severity !== 'info').map(item => item.summary).slice(0, 3).join('；') || factTarget.items.map(item => item.summary).slice(0, 3).join('；') || summaryOf(provisional))
            : '工单事实恢复到已记录基线',
          items: factItems,
          reviewFingerprint: effectiveReviewFingerprint,
        })
      }
    } else if (factsHaveChange) {
      newChanges.unshift({
        id: key + '/facts/' + factFingerprint,
        issueKey: key,
        spaceId: record.spaceId,
        kind: 'issue-facts',
        at: now,
        decision: factTarget.decision,
        severity: factItems.some(item => item.severity === 'pause') ? 'pause' : factItems.some(item => item.severity === 'confirm') ? 'confirm' : 'info',
        close: factTarget.close ?? null,
        summary: factTarget.items.filter(item => item.severity !== 'info').map(item => item.summary).slice(0, 3).join('；') || factTarget.items.map(item => item.summary).slice(0, 3).join('；') || summaryOf(provisional),
        items: factItems,
        reviewFingerprint: effectiveReviewFingerprint,
      })
    }

    const lastComment = comments.at(-1) ?? null
    const updatedTarget = {
      issueKey: key,
      spaceId: record.spaceId,
      initializedAt: existingTarget?.initializedAt || now,
      lastCheckedAt: now,
      lastSuccessAt: now,
      lastError: null,
      seenComments,
      lastCommentId: lastComment ? lastComment.commentId : (existingTarget?.lastCommentId ?? null),
      lastFactFingerprint: factFingerprint,
      lastReviewFingerprint: effectiveReviewFingerprint,
      lastDecision: effectiveDecision,
      pendingCommentItems: pendingItemsOnly(commentItems),
      rateLimitUntil: null,
      rateLimitSource: null,
      rateLimitStatus: null,
    }
    if (disposed) return { status: 'skipped', issueKey: key, reason: 'disposed' }
    pollStore.commitTarget(updatedTarget, newChanges)
    return {
      status: 'checked',
      issueKey: key,
      initialized: initializedNow,
      changed: newChanges.length > 0,
      reviewRecorded: shouldRecordReview,
      decision: effectiveDecision,
      events: newChanges,
    }
  }

  function recordPrecheckSkip(record, spaces) {
    const key = record.repoKey + '#' + record.number
    const space = spaces.find(item => item.id === record.spaceId)
    if (!space) return 'space-missing'
    if (spaceLifecycleOf(space) !== 'active') return 'space-' + spaceLifecycleOf(space)
    const repo = allSpaceRepos(space).find(item => repositoryKey(item) === record.repoKey)
    if (!repo) return 'repo-not-bound'
    return null
  }

  async function runTick(tickOptions = {}) {
    const summary = { checked: 0, changed: 0, unchanged: 0, errors: 0, rateLimited: 0, skipped: 0, baseline: 0, events: [], targets: [] }
    if (disposed) { summary.skippedReason = 'disposed'; return summary }
    if (!resolved.enabled) { summary.skippedReason = 'disabled'; return summary }
    if (!canPoll()) { summary.skippedReason = 'inactive'; return summary }
    // #154: associated-PR review follow-up shares this background tick and its
    // lifecycle/space gates; it never starts a model or writes to GitHub itself.
    const prFollowup = typeof options.prFollowup === 'function' ? options.prFollowup() : options.prFollowup
    const scanTime = Number(new Date(clock()))
    if (prFollowup && typeof prFollowup.tick === 'function' && (!tickOptions.scheduled || scanTime >= nextPrPoll)) {
      nextPrPoll = scanTime + resolved.intervalMs
      try { summary.prFollowup = await prFollowup.tick() }
      catch (error) {
        const reason = 'pr-followup-failed: ' + String(error?.message ?? error).slice(0, 300)
        summary.prFollowup = { checked: 0, notificationsSent: 0, errors: 1, error: reason, handoffs: [], watches: [] }
        try { logger?.warn?.('dsh-ghost-hive ' + reason) } catch { /* logger optional */ }
      }
    }
    if (disposed) { summary.skippedReason = 'disposed'; return summary }
    const records = [...(intakeStore.listTakeovers?.() ?? [])]
      .filter(record => record && typeof record.repoKey === 'string')
      .sort((a, b) => (a.repoKey + '#' + a.number).localeCompare(b.repoKey + '#' + b.number))
    const spaces = listSpaces() ?? []
    const precheckSkips = new Map()
    const managedSources = []
    const currentManagedIds = new Set()
    for (const record of records) {
      const key = record.repoKey + '#' + record.number
      const skipReason = recordPrecheckSkip(record, spaces)
      if (skipReason) {
        precheckSkips.set(key, skipReason)
        continue
      }
      const space = spaces.find(item => item.id === record.spaceId)
      const repo = allSpaceRepos(space).find(item => repositoryKey(item) === record.repoKey)
      const ref = normalizeRef(record)
      const accountVerified = repo.account?.status === 'verified' && typeof repo.account.login === 'string' && repo.account.login.length > 0
      const expectedLogin = accountVerified ? repo.account.login : null
      const consumerId = managedConsumerId(key)
      currentManagedIds.add(consumerId)
      managedConsumerIds.add(consumerId)
      hub.registerConsumer({
        id: consumerId,
        kind: 'managed',
        sourceKey: key,
        handle: bundle => processTarget(record, spaces, bundle),
      })
      managedSources.push({
        key,
        sourceKey: key,
        repoKey: record.repoKey,
        optional: false,
        managed: true,
        fetch: createManagedIssueFetcher({ record, repo, ref, readIssue, readComments, exec, env, ghPath, expectedLogin }),
      })
    }
    for (const staleId of managedConsumerIds) {
      if (!currentManagedIds.has(staleId)) {
        hub.unregisterConsumer(staleId)
        managedConsumerIds.delete(staleId)
      }
    }

    const activeManagedKeys = new Set(managedSources.map(item => item.key))
    for (const known of hub.knownSources()) {
      if (known.managed && !activeManagedKeys.has(known.key)) hub.removeSource(known.key)
    }
    const hubResult = await hub.poll({ sources: managedSources, scheduled: tickOptions.scheduled === true })
    const now = nowIso()
    for (const record of records) {
      if (disposed) break
      const key = record.repoKey + '#' + record.number
      if (precheckSkips.has(key)) {
        summary.skipped += 1
        summary.targets.push({ issueKey: key, status: 'skipped', decision: null, reason: precheckSkips.get(key) })
        continue
      }
      const outcome = hubResult.outcomes[key]
      const existingTarget = pollStore.get(key)
      if (!outcome || outcome.status === 'not-due') {
        summary.skipped += 1
        summary.targets.push({ issueKey: key, status: 'not-due', decision: null, reason: outcome?.reason ?? 'stagger-not-due', nextDueAt: outcome?.nextDueAt ?? null })
      } else if (outcome.status === 'disabled') {
        summary.skipped += 1
        summary.targets.push({ issueKey: key, status: 'skipped', decision: null, reason: 'source-disabled' })
      } else if (outcome.status === 'rate-limited') {
        summary.rateLimited += 1
        summary.skipped += 1
        const message = 'rate-limited: ' + String(outcome.error ?? 'GitHub 限流').slice(0, 240)
        persistRateLimit(existingTarget, key, record.repoKey, record.spaceId, message, now, outcome.resetAt, { source: outcome.rateLimitSource, status: outcome.rateLimitStatus })
        summary.targets.push({ issueKey: key, status: 'rate-limited', decision: null, reason: 'rate-limited', resetAt: outcome.resetAt })
      } else if (outcome.status === 'error') {
        summary.errors += 1
        const message = String(outcome.reason ?? 'poll-fetch-failed: unknown').slice(0, 280)
        persistError(existingTarget, key, record.spaceId, message, now)
        summary.targets.push({ issueKey: key, status: 'error', decision: null, reason: message })
      } else if (outcome.status === 'ok') {
        const managedResult = outcome.consumers?.[managedConsumerId(key)]
        if (managedResult?.status === 'error') {
          summary.errors += 1
          const message = 'poll-consume-failed: ' + String(managedResult.error ?? '').slice(0, 280)
          persistError(existingTarget, key, record.spaceId, message, now)
          summary.targets.push({ issueKey: key, status: 'error', decision: null, reason: message })
          continue
        }
        const value = managedResult?.value ?? { status: 'skipped', issueKey: key, reason: 'consumer-missing' }
        if (value.status === 'checked') {
          const repoRowKey = 'repo:' + record.repoKey
          const repoRow = pollStore.get(repoRowKey)
          if (repoRow?.rateLimitUntil) {
            try { pollStore.save({ ...repoRow, rateLimitUntil: null, rateLimitSource: null, rateLimitStatus: null }) } catch { /* next save will refresh */ }
          }
        }
        summary.targets.push({ issueKey: value.issueKey, status: value.status, decision: value.decision ?? null, reason: value.reason ?? null })
        if (value.status === 'checked') {
          summary.checked += 1
          if (value.initialized) summary.baseline += 1
          if (value.changed) summary.changed += 1
          else summary.unchanged += 1
          if (value.events?.length) summary.events.push(...value.events)
        } else if (value.status === 'error') summary.errors += 1
        else summary.skipped += 1
      }
    }
    return summary
  }

  function tick(tickOptions = {}) {
    const run = chain.catch(() => {}).then(async () => {
      const result = await runTick(tickOptions)
      lastSummary = result
      // #158 consumers receive the already-persisted change events from this
      // ONE read. Notification failures never undo poll evidence or follow-up.
      if (typeof options.onEvents === 'function' && result.events.length > 0) {
        try { await options.onEvents(result) } catch (error) { try { logger?.warn?.('dsh-ghost-hive poll event consumer failed: ' + String(error?.message ?? error)) } catch { /* logger optional */ } }
      }
      return result
    })
    chain = run.catch(() => {})
    return run
  }

  function start() {
    if (disposed || !resolved.enabled || intervalHandle !== null || startupHandle !== null) return false
    const launch = () => { tick({ scheduled: true }).catch(error => { try { logger?.warn?.('dsh-ghost-hive background poll: ' + String(error?.message ?? error)) } catch { /* logger optional */ } }) }
    startupHandle = timers.setTimeout(launch, resolved.startupDelayMs)
    startupHandle?.unref?.()
    intervalHandle = timers.setInterval(launch, hub.schedulerIntervalMs)
    intervalHandle?.unref?.()
    return true
  }

  function resetRuntime() {
    nextPrPoll = 0
    hub.resetRuntime?.()
    hub.clearRateLimits()
  }

  function dispose() {
    disposed = true
    if (startupHandle !== null) { timers.clearTimeout(startupHandle); startupHandle = null }
    if (intervalHandle !== null) { timers.clearInterval(intervalHandle); intervalHandle = null }
    for (const id of managedConsumerIds) hub.unregisterConsumer(id)
    managedConsumerIds.clear()
    if (ownsHub) hub.dispose()
  }

  return {
    config: { ...resolved },
    hub,
    start,
    dispose,
    resetRuntime,
    tick,
    subscribe(subscriptionOptions = {}) {
      const sourceKey = subscriptionOptions.sourceKey ?? subscriptionOptions.key
      if (!sourceKey) throw new Error('subscribe requires sourceKey')
      if (typeof subscriptionOptions.fetch === 'function') {
        hub.defineSource({ key: sourceKey, sourceKey, repoKey: subscriptionOptions.repoKey ?? String(sourceKey).split('#')[0], optional: subscriptionOptions.optional !== false, managed: false, enabled: subscriptionOptions.enabled !== false, fetch: subscriptionOptions.fetch })
      }
      return hub.subscribe({ ...subscriptionOptions, sourceKey })
    },
    setSourceEnabled(sourceKey, enabled) { hub.setSourceEnabled(sourceKey, enabled) },
    status() {
      const snapshot = pollStore.snapshot()
      return {
        config: { ...resolved },
        disposed,
        scheduled: intervalHandle !== null || startupHandle !== null,
        rateLimits: Object.fromEntries(Object.entries(snapshot.targets ?? {}).filter(([, t]) => Number(t?.rateLimitUntil) > 0).map(([k, t]) => [k, { resetAt: Number(t.rateLimitUntil), source: t.rateLimitSource ?? null }])),
        hub: hub.status(),
        targets: snapshot.targets,
        changes: snapshot.changes,
        lastSummary,
      }
    },
    listChanges(filter = {}) { return pollStore.listChanges(filter) },
  }
}
