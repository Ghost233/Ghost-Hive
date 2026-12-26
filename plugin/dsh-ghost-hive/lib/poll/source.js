import { createHash } from 'node:crypto'
import { targetCommentUrl } from '../work-record/github.js'
import { findRateLimitInErrors, wrapExecForRateLimits } from './rate-limit.js'

export function commentContentHash(comment) {
  return createHash('sha256').update(String(comment?.author ?? '') + '\n' + String(comment?.body ?? '')).digest('hex')
}

export function comparePollComments(a, b) {
  const ta = typeof a.createdAt === 'string' && Number.isFinite(Date.parse(a.createdAt)) ? Date.parse(a.createdAt) : null
  const tb = typeof b.createdAt === 'string' && Number.isFinite(Date.parse(b.createdAt)) ? Date.parse(b.createdAt) : null
  if (ta !== null && tb !== null && ta !== tb) return ta - tb
  if (ta !== null && tb === null) return -1
  if (ta === null && tb !== null) return 1
  return BigInt(a.commentId || 0) < BigInt(b.commentId || 0) ? -1 : BigInt(a.commentId || 0) > BigInt(b.commentId || 0) ? 1 : 0
}

export function computeConsumerDelta(sourceKey, snapshot, cursor = null, nowIso = new Date().toISOString()) {
  const seenComments = { ...(cursor?.seenComments ?? {}) }
  const nextCursor = { ...(cursor ?? {}), initializedAt: cursor?.initializedAt ?? nowIso, seenComments }
  const events = []
  const comments = Array.isArray(snapshot?.comments) ? snapshot.comments : []
  if (!cursor?.initializedAt) {
    for (const comment of comments) seenComments[comment.commentId] = { hash: commentContentHash(comment), status: 'baseline' }
    return { events, cursor: nextCursor, baseline: true }
  }
  for (const comment of comments) {
    const hash = commentContentHash(comment)
    const prior = seenComments[comment.commentId]
    if (!prior) {
      seenComments[comment.commentId] = { hash, status: 'seen' }
      events.push({ kind: 'comment', commentId: comment.commentId, comment: { ...comment }, summary: '新评论 #' + comment.commentId })
    } else if (prior.hash !== hash || prior.status === 'missing' || prior.removed) {
      seenComments[comment.commentId] = { hash, status: 'seen' }
      events.push({ kind: 'comment-edited', commentId: comment.commentId, comment: { ...comment }, summary: '评论已更新 #' + comment.commentId })
    }
  }
  const seenIds = new Set(comments.map(c => c.commentId))
  for (const [commentId, prior] of Object.entries(seenComments)) {
    if (!prior || prior.status === 'missing' || seenIds.has(commentId)) continue
    nextCursor.seenComments[commentId] = { ...prior, status: 'missing' }
    events.push({ kind: 'comment-deleted', commentId, summary: '评论已删除 #' + commentId })
  }
  return { events, cursor: nextCursor, baseline: false }
}

/**
 * Fetcher with explicit read stages and rate-limit info propagation, used by
 * shared-source consumers that provide readIssue/readComments/readEvents hooks.
 */
export function createManagedIssueFetcher({ record, repo, ref, readIssue, readComments, exec, env, ghPath, expectedLogin = null }) {
  const originUrl = repo.remote?.url ?? repo.originUrl ?? null
  const repoPath = repo.workspacePath
  const buildError = (stage, cause, observedErrors, nowMs) => {
    const rateLimitInfo = findRateLimitInErrors([...(observedErrors ?? []), cause], nowMs)
    const detail = cause instanceof Error ? cause.message : String(cause)
    const error = new Error(stage + '-read-failed: ' + detail.slice(0, 280))
    error.cause = cause
    error.pollStage = stage
    if (rateLimitInfo) {
      error.rateLimitInfo = rateLimitInfo
      error.rateLimitScope = ref.repoKey ?? 'host'
    }
    return error
  }
  return async function fetchIssueSnapshot({ nowMs } = {}) {
    const wrapped = wrapExecForRateLimits(exec)
    const safeExec = wrapped.exec
    let current
    try {
      current = await readIssue({ exec: safeExec, env, ghPath, repoPath, originUrl, ref })
    } catch (error) {
      throw buildError('issue', error, wrapped.observedErrors(), nowMs)
    }
    let commentSnapshot
    try {
      commentSnapshot = await readComments({ exec: safeExec, env, ghPath, repoPath, originUrl, ref, expectedLogin })
    } catch (error) {
      throw buildError('comments', error, wrapped.observedErrors(), nowMs)
    }
    const comments = (commentSnapshot?.comments ?? []).map((item, index) => {
      const anchor = item.commentId ? { commentId: String(item.commentId), url: item.url } : targetCommentUrl(item.url, ref)
      if (!anchor) throw buildError('comments', new Error('评论地址不属于目标工单'), [])
      return { commentId: String(anchor.commentId), rawId: item.rawId == null ? null : String(item.rawId), url: anchor.url ?? item.url, author: item.author, body: item.body, createdAt: item.createdAt, index: item.index ?? index }
    })
    void record
    return { current, commentSnapshot: { ...commentSnapshot, comments }, comments, viewer: commentSnapshot?.viewer ?? null, issueState: current?.state ?? commentSnapshot?.issueState }
  }
}