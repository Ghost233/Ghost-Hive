import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveGitHubCommandEnv } from '../inspect.js'

const MAX_COMMENTS_BUFFER = 16 * 1024 * 1024

export class WorkRecordGitHubError extends Error {
  constructor(code, message, { transient = true } = {}) { super(message); this.name = 'WorkRecordGitHubError'; this.code = code; this.transient = transient }
}

async function cleanEnvFor({ exec, env, repoPath, originUrl, ref }) {
  let resolved
  try { resolved = await resolveGitHubCommandEnv({ exec, repoPath, host: ref.host, originUrl, env }) }
  catch { throw new WorkRecordGitHubError('github-unavailable', '无法确定该仓库的 GitHub 认证路由，未写评论。') }
  if (resolved.helperConfigured && !resolved.route) throw new WorkRecordGitHubError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号。', { transient: false })
  return resolved.env
}

async function runGh({ exec, ghPath, args, env, timeout = 10_000, maxBuffer = 64 * 1024, signal = null }) {
  try {
    const response = await exec(ghPath, args, { env, timeout, maxBuffer, ...(signal ? { signal } : {}) })
    return String(response?.stdout ?? '')
  } catch (error) {
    const exit = Number.isInteger(error?.code) ? '（退出码 ' + error.code + '）' : ''
    throw new WorkRecordGitHubError('github-unavailable', 'GitHub 只读查询失败' + exit + '，未写入任何评论。')
  }
}

function parseJson(stdout, code, message) {
  try { return JSON.parse(stdout) } catch { throw new WorkRecordGitHubError(code, message, { transient: false }) }
}

/** Read the authenticated login behind the bound repository route. */
export async function readViewer({ exec, env, ghPath = 'gh', repoPath, originUrl = null, ref, signal = null }) {
  const cleanEnv = await cleanEnvFor({ exec, env, repoPath, originUrl, ref })
  const stdout = await runGh({ exec, ghPath, args: ['api', '--method', 'GET', '--hostname', ref.host, 'user', '--jq', '.login'], env: cleanEnv, signal })
  const login = stdout.trim()
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) throw new WorkRecordGitHubError('VIEWER_UNVERIFIED', 'GitHub 未返回可核实的当前登录账号，未写评论。')
  return { login, env: cleanEnv }
}

export async function readRepository({ exec, env, ghPath = 'gh', repoPath, originUrl = null, ref, cleanEnv, signal = null }) {
  const routeEnv = cleanEnv ?? await cleanEnvFor({ exec, env, repoPath, originUrl, ref })
  const stdout = await runGh({ exec, ghPath, args: ['api', '--method', 'GET', '--hostname', ref.host, 'repos/' + ref.owner + '/' + ref.repo], env: routeEnv, signal })
  const repo = parseJson(stdout, 'REPO_READ_INVALID', 'GitHub 仓库元数据不是有效 JSON，未写评论。')
  if (!repo || typeof repo !== 'object') throw new WorkRecordGitHubError('REPO_READ_INVALID', 'GitHub 仓库元数据无效，未写评论。', { transient: false })
  const expectedFullName = ref.owner + '/' + ref.repo
  if (typeof repo.full_name === 'string' && repo.full_name.toLowerCase() !== expectedFullName.toLowerCase()) {
    throw new WorkRecordGitHubError('REPO_IDENTITY_MISMATCH', 'GitHub 仓库路由返回了其他仓库（可能已改名或重定向），拒绝写回。', { transient: false })
  }
  return {
    fullName: typeof repo.full_name === 'string' ? repo.full_name : null,
    archived: repo.archived === true,
    hasIssues: repo.has_issues !== false,
    permissions: {
      pull: repo.permissions?.pull === true,
      push: repo.permissions?.push === true,
      admin: repo.permissions?.admin === true,
    },
  }
}

function targetHtmlUrl(raw, ref) {
  let url
  try { url = new URL(String(raw ?? '')) } catch { return null }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== ref.host.toLowerCase() || url.port || url.username || url.password) return null
  const expectedPath = '/' + ref.owner.toLowerCase() + '/' + ref.repo.toLowerCase() + '/issues/' + ref.number
  if (url.pathname.replace(/\/$/, '').toLowerCase() !== expectedPath) return null
  return url.origin + url.pathname
}

/** REST shapes verified against gh 2.106.1: issue.locked boolean, comments count; comment.user.login + html_url. */
export async function readIssueSnapshot({ exec, env, ghPath = 'gh', repoPath, originUrl = null, ref, cleanEnv, signal = null }) {
  const routeEnv = cleanEnv ?? await cleanEnvFor({ exec, env, repoPath, originUrl, ref })
  const issuePath = 'repos/' + ref.owner + '/' + ref.repo + '/issues/' + ref.number
  const issueStdout = await runGh({ exec, ghPath, env: routeEnv, timeout: 12_000, maxBuffer: 2 * 1024 * 1024, args: ['api', '--method', 'GET', '--hostname', ref.host, issuePath], signal })
  const issue = parseJson(issueStdout, 'ISSUE_READ_INVALID', 'GitHub 工单读回结果不是有效 JSON。')
  if (!issue || issue.number !== ref.number || typeof issue.html_url !== 'string' || targetHtmlUrl(issue.html_url, ref) === null) {
    throw new WorkRecordGitHubError('ISSUE_READ_INVALID', 'GitHub 工单读回结构无效或不是目标工单。', { transient: false })
  }
  if (typeof issue.locked !== 'boolean' || !Number.isSafeInteger(issue.comments) || issue.comments < 0) {
    throw new WorkRecordGitHubError('ISSUE_READ_INVALID', 'GitHub 工单元数据缺少 locked 或评论总数，无法判断权限与完整性。', { transient: false })
  }
  const commentsPath = issuePath + '/comments?per_page=100'
  const pagesStdout = await runGh({ exec, ghPath, env: routeEnv, timeout: 20_000, maxBuffer: MAX_COMMENTS_BUFFER, args: ['api', '--method', 'GET', '--hostname', ref.host, '--paginate', '--slurp', commentsPath], signal })
  const pages = parseJson(pagesStdout, 'ISSUE_READ_INVALID', 'GitHub 评论分页结果不是有效 JSON。')
  if (!Array.isArray(pages) || pages.some(page => !Array.isArray(page))) {
    throw new WorkRecordGitHubError('ISSUE_READ_INVALID', 'GitHub 评论分页结果不是逐页数组，无法确认列表完整。', { transient: false })
  }
  const rawComments = pages.flat()
  if (rawComments.length < issue.comments) {
    throw new WorkRecordGitHubError('ISSUE_COMMENTS_INCOMPLETE', 'GitHub 评论列表少于工单声明的总数（可能截断），拒绝据此判定评论缺席或补写。')
  }
  const comments = rawComments.map(comment => {
    const htmlUrl = targetCommentUrl(comment?.html_url, ref)
    if (!htmlUrl) throw new WorkRecordGitHubError('ISSUE_READ_INVALID', 'GitHub 返回了不属于目标工单的评论，拒绝据此判定回执。', { transient: false })
    const login = typeof comment?.user?.login === 'string' && comment.user.login !== '' ? comment.user.login : null
    if (typeof comment?.body !== 'string') throw new WorkRecordGitHubError('ISSUE_READ_INVALID', 'GitHub 评论缺少正文，拒绝据此判定回执。', { transient: false })
    return {
      rawId: comment?.id ?? null,
      url: htmlUrl.url,
      author: login,
      body: comment.body,
      createdAt: typeof comment.created_at === 'string' ? comment.created_at : null,
    }
  })
  const assignees = Array.isArray(issue.assignees) ? issue.assignees.map(item => typeof item?.login === 'string' && item.login ? item.login : null).filter(Boolean) : []
  const stateReason = typeof issue.state_reason === 'string' && issue.state_reason.trim() ? issue.state_reason.trim().toUpperCase().replace(/\s+/g, '_') : null
  return {
    number: issue.number, url: targetHtmlUrl(issue.html_url, ref), state: typeof issue.state === 'string' ? issue.state : null,
    title: typeof issue.title === 'string' ? issue.title : null, locked: issue.locked, comments,
    assignees, stateReason,
  }
}

/** Validate that a gh-provided URL really points at a comment on this exact issue. */
export function targetCommentUrl(raw, ref) {
  let url
  try { url = new URL(String(raw ?? '').trim()) } catch { return null }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== ref.host.toLowerCase() || url.port || url.username || url.password || url.search) return null
  const expectedPath = '/' + ref.owner.toLowerCase() + '/' + ref.repo.toLowerCase() + '/issues/' + ref.number
  if (url.pathname.replace(/\/$/, '').toLowerCase() !== expectedPath) return null
  const anchor = /^#issuecomment-(\d+)$/.exec(url.hash)
  if (!anchor) return null
  const id = Number(anchor[1])
  if (!Number.isSafeInteger(id) || id <= 0) return null
  return { url: url.origin + url.pathname + url.hash, commentId: id }
}

/** Post exactly the prepared markdown through a mode-0600 temporary body file. */
export async function postIssueComment({ exec, env, ghPath = 'gh', repoPath, originUrl = null, ref, cleanEnv, markdown, signal = null }) {
  const routeEnv = cleanEnv ?? await cleanEnvFor({ exec, env, repoPath, originUrl, ref })
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-work-record-'))
  try {
    const bodyFile = path.join(tempDir, 'comment.md')
    fs.writeFileSync(bodyFile, markdown, { mode: 0o600 })
    let response
    try {
      response = await exec(ghPath, ['issue', 'comment', String(ref.number), '--repo', ref.host + '/' + ref.owner + '/' + ref.repo, '--body-file', bodyFile], { env: routeEnv, timeout: 15_000, maxBuffer: 64 * 1024, ...(signal ? { signal } : {}) })
    } catch (error) {
      const exit = Number.isInteger(error?.code) ? '（退出码 ' + error.code + '）' : ''
      throw new WorkRecordGitHubError('write-failed', '写入评论命令失败' + exit + '；是否落库尚不明确，须读回核实。')
    }
    const tokens = String(response?.stdout ?? '').trim().split(/\s+/).filter(Boolean)
    for (const token of tokens) {
      const target = targetCommentUrl(token, ref)
      if (target) return target
    }
    throw new WorkRecordGitHubError('receipt-missing', '写入命令返回但没有可核实的目标 Issue 评论地址；须读回核实。')
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

/** Update an existing issue comment body by numeric ID through a mode-0600 JSON payload. */
export async function updateIssueComment({ exec, env, ghPath = 'gh', repoPath, originUrl = null, ref, cleanEnv, commentId, markdown, signal = null }) {
  const id = Number(commentId)
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new WorkRecordGitHubError('INVALID_COMMENT_ID', '更新评论需要有效的正整数评论 ID。', { transient: false })
  }
  const routeEnv = cleanEnv ?? await cleanEnvFor({ exec, env, repoPath, originUrl, ref })
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-issue-plan-'))
  try {
    const payloadFile = path.join(tempDir, 'comment.json')
    fs.writeFileSync(payloadFile, JSON.stringify({ body: markdown }), { mode: 0o600 })
    let response
    try {
      response = await exec(
        ghPath,
        ['api', '--method', 'PATCH', '--hostname', ref.host, '--input', payloadFile, 'repos/' + ref.owner + '/' + ref.repo + '/issues/comments/' + id],
        { env: routeEnv, timeout: 15_000, maxBuffer: 2 * 1024 * 1024, ...(signal ? { signal } : {}) },
      )
    } catch (error) {
      const exit = Number.isInteger(error?.code) ? '（退出码 ' + error.code + '）' : ''
      throw new WorkRecordGitHubError('write-failed', '更新评论命令失败' + exit + '；是否落库尚不明确，须读回核实。')
    }
    const parsed = parseJson(String(response?.stdout ?? ''), 'receipt-missing', '更新评论返回结果不是有效 JSON；须读回核实。')
    const target = targetCommentUrl(parsed?.html_url, ref)
    if (!target || (parsed?.id !== undefined && Number(parsed.id) !== id)) {
      throw new WorkRecordGitHubError('receipt-missing', '更新评论未返回匹配的评论 ID 或地址；须读回核实。')
    }
    return target
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

export async function readIssueWithViewer(options) {
  const viewer = await readViewer(options)
  if (options.expectedLogin && viewer.login.toLowerCase() !== options.expectedLogin.toLowerCase()) {
    throw new WorkRecordGitHubError('ACCOUNT_ROUTE_MISMATCH', '当前 GitHub 登录账号与仓库绑定账号不一致，拒绝使用该路由。', { transient: false })
  }
  const issue = await readIssueSnapshot({ ...options, cleanEnv: viewer.env })
  return { viewer: viewer.login, env: viewer.env, issue }
}

export async function readGitHubForRecord(options) {
  const viewer = await readViewer(options)
  if (options.expectedLogin && viewer.login.toLowerCase() !== options.expectedLogin.toLowerCase()) {
    throw new WorkRecordGitHubError('ACCOUNT_ROUTE_MISMATCH', '当前 GitHub 登录账号与仓库绑定账号不一致，拒绝使用该路由。', { transient: false })
  }
  const [repo, issue] = await Promise.all([
    readRepository({ ...options, cleanEnv: viewer.env }),
    readIssueSnapshot({ ...options, cleanEnv: viewer.env }),
  ])
  return { viewer: viewer.login, env: viewer.env, repo, issue }
}