// Read-only GitHub adapter for associated PR review comments and remote merge facts (#154).
// It only reads PR metadata, review comments, reviews and conversation comments through
// the repository-bound gh route; it never writes to GitHub, approves or merges.
import { readViewer } from '../work-record/github.js'

export class PrFollowupGithubError extends Error {
  constructor(code, message) { super(message); this.name = 'PrFollowupGithubError'; this.code = code }
}

function cleanLogin(value) { return typeof value === 'string' && value.trim() !== '' ? value.trim() : null }
function normalizeCommit(value) { return typeof value === 'string' && /^[0-9a-f]{7,64}$/i.test(value.trim()) ? value.trim().toLowerCase() : null }

function prPathOf({ owner, repo, number }) { return '/' + String(owner).toLowerCase() + '/' + String(repo).toLowerCase() + '/pull/' + number }

/** Validate that a gh-provided URL names exactly this PR; optionally require the comment anchor. */
export function targetPrUrl(raw, ref, expected = {}) {
  const { host, owner, repo, number } = ref
  let url
  try { url = new URL(String(raw ?? '').trim()) } catch { return null }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== String(host).toLowerCase() || url.port || url.username || url.password || url.search) return null
  if (url.pathname.replace(/\/$/, '').toLowerCase() !== prPathOf({ owner, repo, number })) return null
  const fragment = url.hash || ''
  if (expected.prefix) {
    if (fragment !== '#' + expected.prefix + String(expected.id)) return null
  } else if (fragment !== '') return null
  return url.origin + url.pathname + fragment
}

function parseJson(stdout, code, message) {
  try { return JSON.parse(String(stdout ?? '')) } catch { throw new PrFollowupGithubError(code, message) }
}

export function createGhPrFollowupReader({ exec, env = process.env, ghPath = 'gh', timeout = 15_000 } = {}) {
  if (typeof exec !== 'function') throw new PrFollowupGithubError('EXEC_REQUIRED', 'PR 跟进读取需要只读 GitHub 命令入口。')
  async function runGh(cleanEnv, args, maxBuffer = 512 * 1024) {
    try {
      const response = await exec(ghPath, args, { env: cleanEnv, timeout, maxBuffer })
      return String(response?.stdout ?? '')
    } catch (error) {
      const exit = Number.isInteger(error?.code) ? '（退出码 ' + error.code + '）' : ''
      throw new PrFollowupGithubError('GITHUB_READ_FAILED', 'GitHub 只读 PR 查询失败' + exit + '。')
    }
  }
  async function readPages(cleanEnv, host, endpoint) {
    const stdout = await runGh(cleanEnv, ['api', '--hostname', host, '--paginate', '--slurp', endpoint + '?per_page=100'], 16 * 1024 * 1024)
    const pages = parseJson(stdout, 'PR_READ_INVALID', 'GitHub 返回的 PR 评论分页不是有效 JSON。')
    if (!Array.isArray(pages) || pages.some(page => !Array.isArray(page))) {
      throw new PrFollowupGithubError('PR_READ_INVALID', 'GitHub PR 评论分页不是逐页数组，无法确认列表完整：' + endpoint)
    }
    return pages.flat()
  }
  return async function read({ host, owner, repo, number, repoPath = '', originUrl = null, expectedLogin = null }) {
    if (!host || !owner || !repo || !Number.isSafeInteger(number) || number <= 0) {
      throw new PrFollowupGithubError('REF_INVALID', 'PR 读取需要完整的仓库与 PR 编号。')
    }
    const ref = { host, owner, repo, number }
    let viewer
    try { viewer = await readViewer({ exec, env, ghPath, repoPath, originUrl, ref }) }
    catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'VIEWER_UNVERIFIED'
      throw new PrFollowupGithubError(code, String(error?.message ?? error))
    }
    if (expectedLogin && viewer.login.toLowerCase() !== String(expectedLogin).toLowerCase()) {
      throw new PrFollowupGithubError('ACCOUNT_ROUTE_MISMATCH', '当前 GitHub 登录账号与仓库绑定账号不一致，拒绝采用该路由的 PR 读取结果。')
    }
    const cleanEnv = viewer.env
    const base = 'repos/' + owner + '/' + repo
    const prRaw = parseJson(await runGh(cleanEnv, ['api', '--hostname', host, base + '/pulls/' + number], 4 * 1024 * 1024), 'PR_READ_INVALID', 'GitHub 返回的 PR 元数据不是有效 JSON。')
    if (!prRaw || typeof prRaw !== 'object' || Array.isArray(prRaw) || prRaw.number !== number) {
      throw new PrFollowupGithubError('PR_IDENTITY_MISMATCH', 'GitHub 返回的 PR 编号与目标不一致。')
    }
    const htmlUrl = targetPrUrl(prRaw.html_url, ref)
    if (!htmlUrl) throw new PrFollowupGithubError('PR_IDENTITY_MISMATCH', 'GitHub 返回的 PR 地址不属于目标仓库或编号。')
    const pr = {
      number, url: htmlUrl, state: typeof prRaw.state === 'string' ? prRaw.state.toLowerCase() : null,
      merged: prRaw.merged === true,
      mergeCommitSha: normalizeCommit(prRaw.merge_commit_sha),
      mergedAt: typeof prRaw.merged_at === 'string' ? prRaw.merged_at : null,
      closedAt: typeof prRaw.closed_at === 'string' ? prRaw.closed_at : null,
      headRef: typeof prRaw.head?.ref === 'string' ? prRaw.head.ref : null,
      headSha: normalizeCommit(prRaw.head?.sha),
      headRepo: typeof prRaw.head?.repo?.full_name === 'string' ? prRaw.head.repo.full_name.toLowerCase() : null,
      baseRef: typeof prRaw.base?.ref === 'string' ? prRaw.base.ref : null,
      baseRepo: typeof prRaw.base?.repo?.full_name === 'string' ? prRaw.base.repo.full_name.toLowerCase() : null,
    }
    const rawComments = await readPages(cleanEnv, host, base + '/pulls/' + number + '/comments')
    const comments = rawComments.map(item => {
      const id = Number(item?.id)
      if (!Number.isSafeInteger(id) || id <= 0) throw new PrFollowupGithubError('PR_READ_INVALID', 'PR 行内评论缺少有效编号。')
      const url = targetPrUrl(item?.html_url, ref, { prefix: 'discussion_r', id })
      if (!url) throw new PrFollowupGithubError('PR_READ_INVALID', 'GitHub 返回了不属于目标 PR 的行内评论。')
      if (typeof item?.body !== 'string') throw new PrFollowupGithubError('PR_READ_INVALID', 'PR 行内评论缺少正文。')
      const original = normalizeCommit(item.original_commit_id)
      const current = normalizeCommit(item.commit_id)
      const commitIds = [...new Set([original, current].filter(Boolean))]
      return {
        id: String(id), author: cleanLogin(item?.user?.login), body: item.body,
        commitId: original ?? current, commitIds, path: typeof item?.path === 'string' ? item.path : null,
        line: Number.isSafeInteger(item?.line) ? item.line : (Number.isSafeInteger(item?.original_line) ? item.original_line : null),
        url, createdAt: typeof item?.created_at === 'string' ? item.created_at : null, updatedAt: typeof item?.updated_at === 'string' ? item.updated_at : null,
        inReplyTo: item?.in_reply_to_id === undefined || item?.in_reply_to_id === null ? null : String(item.in_reply_to_id),
      }
    })
    const rawReviews = await readPages(cleanEnv, host, base + '/pulls/' + number + '/reviews')
    const reviews = rawReviews.map(item => {
      const id = Number(item?.id)
      if (!Number.isSafeInteger(id) || id <= 0) throw new PrFollowupGithubError('PR_READ_INVALID', 'PR 审查记录缺少有效编号。')
      const url = targetPrUrl(item?.html_url, ref, { prefix: 'pullrequestreview-', id })
      if (!url) throw new PrFollowupGithubError('PR_READ_INVALID', 'GitHub 返回了不属于目标 PR 的审查记录。')
      if (typeof item?.body !== 'string') throw new PrFollowupGithubError('PR_READ_INVALID', 'PR 审查记录缺少正文字段。')
      return {
        id: String(id), author: cleanLogin(item?.user?.login), body: item.body,
        state: typeof item?.state === 'string' ? item.state : null, commitId: normalizeCommit(item?.commit_id),
        url, submittedAt: typeof item?.submitted_at === 'string' ? item.submitted_at : null,
      }
    })
    const rawIssueComments = await readPages(cleanEnv, host, base + '/issues/' + number + '/comments')
    const issueComments = rawIssueComments.map(item => {
      const id = Number(item?.id)
      if (!Number.isSafeInteger(id) || id <= 0) throw new PrFollowupGithubError('PR_READ_INVALID', 'PR 讨论评论缺少有效编号。')
      const url = targetPrUrl(item?.html_url, ref, { prefix: 'issuecomment-', id })
      if (!url) throw new PrFollowupGithubError('PR_READ_INVALID', 'GitHub 返回了不属于目标 PR 的讨论评论。')
      if (typeof item?.body !== 'string') throw new PrFollowupGithubError('PR_READ_INVALID', 'PR 讨论评论缺少正文。')
      return {
        id: String(id), author: cleanLogin(item?.user?.login), body: item.body,
        url, createdAt: typeof item?.created_at === 'string' ? item.created_at : null, updatedAt: typeof item?.updated_at === 'string' ? item.updated_at : null,
      }
    })
    return { viewer: viewer.login, pr, comments, reviews, issueComments }
  }
}
