import { readIssueWithViewer, targetCommentUrl } from '../work-record/github.js'

export class PollGitHubError extends Error {
  constructor(code, message) { super(message); this.name = 'PollGitHubError'; this.code = code }
}

/**
 * Read every comment page of one issue through the host-trusted gh route
 * (--paginate --slurp) and expose the authenticated viewer login. The
 * underlying read refuses truncated comment lists and foreign comment URLs.
 */
export async function readIssueComments({ exec, env = process.env, ghPath = 'gh', repoPath, originUrl = null, ref, expectedLogin = null }) {
  const preflight = await readIssueWithViewer({ exec, env, ghPath, repoPath, originUrl, ref, expectedLogin })
  const comments = preflight.issue.comments.map((comment, index) => {
    const anchor = targetCommentUrl(comment.url, ref)
    if (!anchor) throw new PollGitHubError('ISSUE_READ_INVALID', '评论地址不属于目标工单，拒绝据此判定来源。')
    return {
      commentId: String(anchor.commentId),
      rawId: comment.rawId === null || comment.rawId === undefined ? null : String(comment.rawId),
      url: anchor.url,
      author: comment.author,
      body: comment.body,
      createdAt: comment.createdAt,
      index,
    }
  })
  return {
    viewer: preflight.viewer,
    comments,
    declaredCount: preflight.issue.comments.length,
    issueState: preflight.issue.state,
  }
}
