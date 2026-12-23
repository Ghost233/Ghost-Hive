import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseIssueKey } from './downstream-rework.js'

const execFileAsync = promisify(execFile)

export class DownstreamReworkAdapterError extends Error {
  constructor(code, message, phase = null) {
    super(message)
    this.name = 'DownstreamReworkAdapterError'
    this.code = code
    this.phase = phase
  }
}

function clip(text, limit = 400) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

/** host/owner/repo → gh api 需要的 host 与 owner/repo。 */
function splitRepoKey(repoKey) {
  const parts = String(repoKey ?? '').split('/')
  if (parts.length === 3 && parts.every(Boolean)) return { host: parts[0], slug: `${parts[1]}/${parts[2]}` }
  if (parts.length === 2 && parts.every(Boolean)) return { host: 'github.com', slug: repoKey }
  return null
}

/**
 * Production adapter for executing ONE already-planned downstream rework batch.
 * It is the only writer this entry needs: it reopens the invalidated downstream
 * issue (optionally leaving the reason as a comment) or creates the linked
 * requirement issue in the downstream repository, and it verifies every receipt
 * with a fresh read. It never edits the requirement, deletes evidence or resets
 * review rounds. Credentials come from ghEnvFor(repoKey), which the Host binds to
 * the repository's trusted credential route; the adapter itself keeps no token.
 */
export function createGhDownstreamReworkAdapter({ exec = execFileAsync, env = process.env, ghPath = 'gh', ghEnvFor = async () => env, ghTimeoutMs = 30_000 } = {}) {
  const scoped = (file, args, options) => exec(file, args, { ...options, env: options?.env ?? env })

  async function gh(repoKey, args, phase) {
    let cleanEnv
    try { cleanEnv = await ghEnvFor(repoKey) } catch (error) {
      throw new DownstreamReworkAdapterError('AUTH_ROUTE_UNAVAILABLE', `无法确定 ${repoKey} 的 GitHub 凭据路由：${clip(error?.message ?? error)}`, 'auth')
    }
    try {
      return await scoped(ghPath, args, { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 1024 * 1024 })
    } catch (error) {
      throw new DownstreamReworkAdapterError('GH_FAILED', `gh ${args.slice(0, 2).join(' ')} 在 ${repoKey} 失败（${clip(error?.stderr ?? error?.message ?? error)}）。`, phase)
    }
  }

  return {
    /** Reopen exactly one issue and prove state=open with a fresh read. */
    async reopenIssue({ issueKey, reason = null } = {}) {
      const target = parseIssueKey(issueKey)
      if (!target) throw new DownstreamReworkAdapterError('INVALID_ISSUE', '重开需要完整 owner/repo#N 工单键。', 'validate')
      const split = splitRepoKey(target.repoKey)
      if (!split) throw new DownstreamReworkAdapterError('INVALID_ISSUE', `无法解析仓库键 ${target.repoKey}。`, 'validate')
      const number = String(target.number)
      if (typeof reason === 'string' && reason.trim() !== '') {
        await gh(target.repoKey, ['issue', 'comment', number, '-R', target.repoKey, '--body', reason.trim()], 'comment')
      }
      await gh(target.repoKey, ['api', '--method', 'PATCH', `repos/${split.slug}/issues/${number}`, '--hostname', split.host, '-f', 'state=open'], 'reopen')
      const read = await gh(target.repoKey, ['api', '--method', 'GET', `repos/${split.slug}/issues/${number}`, '--hostname', split.host], 'verify')
      let parsed = null
      try { parsed = JSON.parse(String(read?.stdout ?? '')) } catch { parsed = null }
      if (!parsed || parsed.state !== 'open' || Boolean(parsed.pull_request)) {
        throw new DownstreamReworkAdapterError('REOPEN_UNVERIFIED', '重开后核实不到该工单 state=open（或该编号是 PR）。', 'verify')
      }
      return { issueKey, state: 'open', reopenedAt: parsed.updated_at ?? parsed.closed_at ?? null, eventId: null }
    },

    /** Create the linked requirement issue in the downstream repository of doNotReopen. */
    async createLinkedIssue({ title, body = '', relation = 'related', originKey = null, doNotReopen = null } = {}) {
      const downstream = parseIssueKey(doNotReopen)
      if (!downstream) throw new DownstreamReworkAdapterError('INVALID_ISSUE', '创建关联单需要原下游工单 owner/repo#N 作为仓库来源。', 'validate')
      if (typeof title !== 'string' || title.trim() === '') throw new DownstreamReworkAdapterError('TITLE_REQUIRED', '关联单必须有标题。', 'validate')
      const footer = ['', '---', `关联：原下游工单 ${doNotReopen}${originKey ? `，上游变更来源 ${originKey}` : ''}（${relation}）。本单由 Ghost Hive 按失效证据创建，不改写原需求。`].join('\n')
      const created = await gh(downstream.repoKey, ['issue', 'create', '-R', downstream.repoKey, '--title', title.trim(), '--body', String(body ?? '') + footer], 'create')
      const url = String(created?.stdout ?? '').trim().split('\n').filter(Boolean).pop() ?? ''
      const matched = url.match(/^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/issues\/(\d+)$/)
      if (!matched) throw new DownstreamReworkAdapterError('CREATE_UNVERIFIED', `无法从 gh 输出核对新单编号：${clip(url)}`, 'verify')
      return { repoKey: matched[1], number: Number(matched[2]), url }
    },
  }
}