import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseIssueReference } from './github-issue.js'
import { assertBoundReadUrl } from './integration-merge.js'
import { createGhIntegrationSettleAdapter } from './integration-settle-adapter.js'
import { repositoryKey } from './multi-repo.js'
import { redactSensitiveText } from './redact.js'

const execFileAsync = promisify(execFile)
const MAX_REASON_LENGTH = 400

function sanitizeReason(text, limit = MAX_REASON_LENGTH) {
  const redacted = redactSensitiveText(text).replace(/\s+/g, ' ').trim()
  if (!redacted) return ''
  return redacted.length <= limit ? redacted : `${redacted.slice(0, limit - 1)}…`
}

function formatErrorReason(prefix, error) {
  const detail = sanitizeReason(error?.message ?? error?.stderr ?? error)
  return detail ? `${prefix}：${detail}` : `${prefix}。`
}

function fail(reason) {
  return { github: 'failed', reason: sanitizeReason(reason) || '取消关单校验未通过。' }
}

function unknown(reason) {
  return { github: 'unknown', reason: sanitizeReason(reason) || '远端关单结果未知，未重放。' }
}

function matchesLower(actual, expected) {
  return actual === undefined || actual === null || String(actual).trim().toLowerCase() === expected
}

function sameApiRepoUrl(actual, owner, repo) {
  if (actual === undefined || actual === null) return true
  const normalized = String(actual).trim().replace(/\/+$/, '').toLowerCase()
  return normalized === `https://api.github.com/repos/${owner}/${repo}`
}

function verifyIssueUrl(url, expectedRepoKey, expectedNumber) {
  if (typeof url !== 'string' || !url.trim()) return null
  try {
    const parsed = parseIssueReference(url)
    return parsed.repoKey === expectedRepoKey && parsed.number === expectedNumber ? parsed : null
  } catch {
    return null
  }
}

function validateBindingAndRecord(repo, record) {
  if (!repo || typeof repo !== 'object') {
    return { error: fail('缺少绑定仓库信息，拒绝执行 GitHub 关单。') }
  }
  const worktreePath = typeof repo.workspacePath === 'string' && repo.workspacePath.trim() ? repo.workspacePath.trim() : null
  if (!worktreePath) {
    return { error: fail('绑定仓库缺少工作区路径，拒绝执行 GitHub 关单。') }
  }
  const remote = repo.remote
  if (!remote || typeof remote.host !== 'string' || !remote.host.trim()
    || typeof remote.owner !== 'string' || !remote.owner.trim()
    || typeof remote.repo !== 'string' || !remote.repo.trim()) {
    return { error: fail('绑定仓库缺少完整的 GitHub 远端身份，拒绝执行关单。') }
  }
  const host = remote.host.trim().toLowerCase()
  if (host !== 'github.com') {
    return { error: fail('当前仅支持关闭 github.com 绑定仓库的工单。') }
  }
  const expectedRepoKey = repositoryKey(repo)
  const account = repo.account
  const expectedLogin = typeof account?.login === 'string' ? account.login.trim() : ''
  if (account?.status !== 'verified' || !expectedLogin || /\s/.test(expectedLogin)) {
    return { error: fail(`绑定仓库账号状态为 ${account?.status ?? 'unknown'}，账号未核实拒绝关单。`) }
  }
  if (account.host !== undefined && account.host !== null && String(account.host).trim().toLowerCase() !== host) {
    return { error: fail('绑定仓库账号主机与远端仓库不一致，拒绝关单。') }
  }
  if (!record || typeof record !== 'object') {
    return { error: fail('缺少接管原始记录，拒绝执行 GitHub 关单。') }
  }
  if (record.isPullRequest === true || Boolean(record.pull_request)) {
    return { error: fail('目标记录标记为 PR 而非工单，拒绝关单。') }
  }
  if (!Number.isSafeInteger(record.number) || record.number <= 0) {
    return { error: fail('接管记录缺少有效的正整数工单编号，拒绝关单。') }
  }
  if (typeof record.url !== 'string' || !record.url.trim()) {
    return { error: fail('接管记录缺少有效的 GitHub 工单链接，拒绝关单。') }
  }
  let ref
  try {
    ref = parseIssueReference(record.url)
  } catch {
    return { error: fail('接管记录链接不是受支持的 GitHub 工单 URL（拒绝 PR 或无效链接）。') }
  }
  if (ref.repoKey !== expectedRepoKey || ref.number !== record.number) {
    return { error: fail('接管记录与绑定仓库或工单编号不一致，拒绝关单。') }
  }
  if (!matchesLower(record.repoKey, expectedRepoKey)
    || !matchesLower(record.host, ref.host)
    || !matchesLower(record.owner, ref.owner)
    || !matchesLower(record.repo, ref.repo)) {
    return { error: fail('接管记录中的仓库字段与工单链接或绑定仓库不一致，拒绝关单。') }
  }
  return {
    worktreePath,
    host: ref.host,
    owner: ref.owner,
    repoName: ref.repo,
    expectedRepoKey,
    number: ref.number,
    expectedLogin,
  }
}

/**
 * Optionally close one cancelled formal GitHub issue as not_planned.
 * Reuses repository URL binding checks, isolated gh credential resolution,
 * live account verification, non-PR checks, and the settle REST adapter.
 * Already-closed issues are never rewritten; ambiguous write outcomes return
 * "unknown" and are never replayed.
 */
export async function closeCancelledIssue({
  repo,
  record,
  assertCurrent,
  signal,
  exec = execFileAsync,
  env = process.env,
  ghPath = 'gh',
  ghTimeoutMs = 30_000,
} = {}) {
  if (signal?.aborted) {
    return fail('取消关单请求已中止，未执行远端操作。')
  }
  const validated = validateBindingAndRecord(repo, record)
  if (validated.error) return validated.error
  const { worktreePath, host, owner, repoName, expectedRepoKey, number, expectedLogin } = validated

  const scoped = (file, args, options) => exec(file, args, {
    ...options,
    env: options?.env ?? env,
    ...(signal && options?.signal === undefined ? { signal } : {}),
  })

  let readUrl
  try {
    readUrl = await assertBoundReadUrl({ exec: scoped, worktreePath, repoBinding: repo })
  } catch (error) {
    return fail(formatErrorReason('仓库读取地址绑定校验失败，未执行关单', error))
  }

  const adapter = createGhIntegrationSettleAdapter({ exec: scoped, env, ghPath, ghTimeoutMs })
  const baseRequest = { worktreePath, host, owner, repo: repoName, originUrl: readUrl, signal }

  if (signal?.aborted) {
    return fail('取消关单请求已中止，未执行远端操作。')
  }

  let auth
  try {
    auth = await adapter.authenticate(baseRequest)
  } catch (error) {
    return fail(formatErrorReason('GitHub 账号核实失败，未执行关单', error))
  }
  if (typeof auth?.login !== 'string' || auth.login.trim().toLowerCase() !== expectedLogin.toLowerCase()) {
    return fail('实时认证账号与绑定仓库账号不一致，拒绝关单。')
  }

  if (signal?.aborted) {
    return fail('取消关单请求已中止，未执行远端操作。')
  }

  let snapshot
  try {
    snapshot = await adapter.readIssue({ ...baseRequest, number })
  } catch (error) {
    return fail(formatErrorReason('读取远端工单失败，未执行关单', error))
  }
  if (!verifyIssueUrl(snapshot.url, expectedRepoKey, number) || !sameApiRepoUrl(snapshot.repositoryUrl, owner, repoName)) {
    return fail('远端工单所属仓库或编号与绑定记录不一致，拒绝关单。')
  }
  const state = String(snapshot.state ?? '').trim().toLowerCase()
  if (state === 'closed') {
    const suffix = snapshot.stateReason ? `（${sanitizeReason(snapshot.stateReason, 40)}）` : ''
    return { github: 'closed', reason: `远端工单已关闭${suffix}，未重写。` }
  }
  if (state !== 'open') {
    return fail(`远端工单状态异常（${sanitizeReason(snapshot.state, 40) || 'empty'}），未执行关单。`)
  }

  if (signal?.aborted) {
    return fail('取消关单请求已中止，未执行写入。')
  }
  if (typeof assertCurrent === 'function') {
    try {
      await assertCurrent()
    } catch (error) {
      return fail(formatErrorReason('当前状态校验未通过，未执行 GitHub 关单', error))
    }
  }
  if (signal?.aborted) {
    return fail('取消关单请求已中止，未执行写入。')
  }

  let receipt
  try {
    receipt = await adapter.closeIssue({ ...baseRequest, number, stateReason: 'not_planned' })
  } catch (error) {
    if (error?.code === 'AUTH_ROUTE_UNSUPPORTED' || error?.code === 'INVALID_STATE_REASON') {
      return fail(formatErrorReason('关单前校验未通过，未执行写入', error))
    }
    if (error?.code === 'CLOSE_FORBIDDEN') {
      return fail(formatErrorReason('远端拒绝关单', error))
    }
    return unknown(formatErrorReason('远端关单结果不明确，未重放', error))
  }
  if (!receipt || receipt.isPullRequest || receipt.number !== number || receipt.state !== 'closed'
    || typeof receipt.closedAt !== 'string' || !receipt.closedAt.trim()
    || (receipt.url && !verifyIssueUrl(receipt.url, expectedRepoKey, number))) {
    return unknown('远端关单回执不完整或身份不匹配，未重放。')
  }
  if (receipt.stateReason !== 'not_planned') {
    return unknown('远端已返回关闭回执，但未确认 state_reason=not_planned，未重放。')
  }
  return { github: 'closed', reason: '已按 not_planned 关闭指定 GitHub 工单。' }
}
