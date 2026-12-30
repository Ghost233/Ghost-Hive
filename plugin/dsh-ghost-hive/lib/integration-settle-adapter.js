import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolveGitHubCommandEnv } from './inspect.js'
import { normalizeRestPr } from './integration-merge-adapter.js'
import { redactSensitiveText } from './redact.js'

const execFileAsync = promisify(execFile)

export class IntegrationSettleAdapterError extends Error {
  constructor(code, message, phase = null) {
    super(message)
    this.name = 'IntegrationSettleAdapterError'
    this.code = code
    this.phase = phase
  }
}

function clip(text, limit = 500) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

function redactClip(text, limit = 500) {
  return clip(redactSensitiveText(text), limit)
}

function assertZeroExit(response) {
  if (response?.code) {
    const err = new Error(String(response?.stderr ?? response?.message ?? `gh exited with code ${response.code}`))
    err.code = response.code
    err.stderr = response?.stderr
    throw err
  }
}

function parseJson(text, code, phase) {
  try { return JSON.parse(String(text ?? '')) } catch {
    throw new IntegrationSettleAdapterError(code, '远端 CLI 返回的不是有效 JSON。', phase)
  }
}

/** Normalize one GitHub REST issue object to the internal fresh snapshot. */
export function normalizeRestIssue(parsed) {
  if (!parsed || typeof parsed !== 'object') return null
  return {
    number: parsed.number,
    url: parsed.html_url ?? null,
    state: parsed.state ?? null,
    closedAt: parsed.closed_at ?? null,
    title: typeof parsed.title === 'string' ? parsed.title : null,
    body: typeof parsed.body === 'string' ? parsed.body : null,
    isPullRequest: Boolean(parsed.pull_request),
    stateReason: typeof parsed.state_reason === 'string' && parsed.state_reason.trim() ? parsed.state_reason.trim().toLowerCase() : null,
    repositoryUrl: typeof parsed.repository_url === 'string' && parsed.repository_url.trim() ? parsed.repository_url.trim() : null,
  }
}

/**
 * Production internal adapter for closing one integration-verified sub-issue.
 * It is an internal building block for the Host: no model-visible tool wraps
 * it, and the only write it can perform is the single REST close
 * (PATCH /repos/{owner}/{repo}/issues/{number} with state=closed) of the one
 * issue number named by the caller — it never touches any other issue (the
 * main issue included), never merges, never comments. Identity and
 * credentials follow the same trusted rules as the rest of Hive: the gh CLI
 * comes from the Host PATH, the environment is scrubbed of process tokens and
 * foreign GH_CONFIG_DIR, and the only accepted route is a format-supported
 * repository credential helper (no generic credential flow, no fallback to
 * other accounts).
 *
 * `pushUrl`/`pushRemote` exist so isolated fixtures can redirect the read-only
 * fetch into a throwaway bare repository; production callers omit them and the
 * verified read address decides the real target.
 */
export function createGhIntegrationSettleAdapter({ exec = execFileAsync, env = process.env, ghPath = 'gh', pushUrl = null, pushRemote = null, ghTimeoutMs = 30_000 } = {}) {
  const scoped = (file, args, options) => exec(file, args, { ...options, env: options?.env ?? env })

  async function cleanGhEnv({ worktreePath, host, originUrl }) {
    const { env: cleanEnv, route, helperConfigured } = await resolveGitHubCommandEnv({ exec: scoped, repoPath: worktreePath, host, originUrl, env, ghPath })
    if (helperConfigured && !route) {
      throw new IntegrationSettleAdapterError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号，不能执行关单。', 'auth')
    }
    return cleanEnv
  }

  function remoteTargetFor(request) {
    // readUrl is the module-verified effective read address (identity-checked against the bound
    // repository); a constructor pushUrl/pushRemote remains a fixture redirect that shadows it.
    return pushUrl ?? request?.readUrl ?? pushRemote ?? request?.remoteName ?? 'origin'
  }

  return {
    /** Trusted read-only identity check: the live login behind the bound route. */
    async authenticate(request) {
      const { worktreePath, host, originUrl = null, signal = undefined } = request
      const cleanEnv = await cleanGhEnv({ worktreePath, host, originUrl })
      let response
      try {
        response = await scoped(ghPath, ['api', '--method', 'GET', '--hostname', host, 'user', '--jq', '.login'], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 16 * 1024, ...(signal ? { signal } : {}) })
        assertZeroExit(response)
      } catch (error) {
        throw new IntegrationSettleAdapterError('ACCOUNT_UNVERIFIED', `只读 gh api user 核对登录失败（${redactClip(error?.stderr ?? error?.message ?? error)}）；账号未核实不关单。`, 'auth')
      }
      const login = String(response?.stdout ?? '').trim()
      if (!login) throw new IntegrationSettleAdapterError('ACCOUNT_UNVERIFIED', '只读 gh api user 没有返回登录名；账号未核实不关单。', 'auth')
      return { login }
    },

    /**
     * Fresh read of one issue snapshot (never a cached receipt). GitHub serves PRs through
     * the issues endpoint, so a pull_request marker here means the number names a PR, not a
     * work item — this path closes issues only and refuses the type confusion.
     */
    async readIssue(request) {
      const { worktreePath, host, owner, repo, number, originUrl = null, signal = undefined } = request
      const cleanEnv = await cleanGhEnv({ worktreePath, host, originUrl })
      let response
      try {
        response = await scoped(ghPath, ['api', '--method', 'GET', '--hostname', host, `repos/${owner}/${repo}/issues/${number}`], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 64 * 1024, ...(signal ? { signal } : {}) })
        assertZeroExit(response)
      } catch (error) {
        throw new IntegrationSettleAdapterError('ISSUE_READ_FAILED', `gh api 读取工单失败（${redactClip(error?.stderr ?? error?.message ?? error)}）。`)
      }
      const snapshot = normalizeRestIssue(parseJson(response?.stdout, 'ISSUE_READ_INVALID'))
      if (!snapshot || snapshot.number !== number) throw new IntegrationSettleAdapterError('ISSUE_READ_INVALID', 'gh api 读取工单返回结构无效。')
      if (snapshot.isPullRequest) throw new IntegrationSettleAdapterError('ISSUE_IS_PULL_REQUEST', `#${number} 在 issues 端点返回 pull_request 标记：该编号是 PR 不是工单；关单只针对工单，零写。`)
      if (typeof snapshot.url !== 'string' || !/^https:\/\//.test(snapshot.url)) throw new IntegrationSettleAdapterError('ISSUE_READ_INVALID', `gh api 读取工单 #${number} 缺少合法 URL。`)
      return snapshot
    },

    /**
     * Fresh read of one issue's event stream (never cached): explicit GET with --paginate
     * --slurp so later pages can hold the close/reopen that a first page would hide. Page
     * structure and every entry's stable event id must be verifiable — anything else is an
     * evidence gap, never a silently truncated stream. Event ids are kept as exact decimal
     * STRINGS (#29 string scheme): they are identifiers, never numbers, and are compared
     * with big-int-safe string ordering, not integer arithmetic.
     */
    async readIssueEvents(request) {
      const { worktreePath, host, owner, repo, number, originUrl = null } = request
      const cleanEnv = await cleanGhEnv({ worktreePath, host, originUrl })
      let response
      try {
        response = await scoped(ghPath, ['api', '--method', 'GET', '--hostname', host, '--paginate', '--slurp', '-f', 'per_page=100', `repos/${owner}/${repo}/issues/${number}/events`], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 256 * 1024 })
      } catch (error) {
        throw new IntegrationSettleAdapterError('ISSUE_EVENTS_UNREADABLE', `gh api 分页读取工单事件失败（${clip(error?.stderr ?? error?.message ?? error)}）；事件无法核对不关单。`)
      }
      const parsed = parseJson(response?.stdout, 'ISSUE_EVENTS_INVALID')
      // --slurp yields an array of pages; each page must itself be an array. Anything else
      // means the page structure could not be verified and the stream is unusable.
      if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(page => Array.isArray(page))) {
        throw new IntegrationSettleAdapterError('ISSUE_EVENTS_INVALID', 'gh api 分页读取工单事件的页结构无法核对（应为非空的页数组）。')
      }
      const events = []
      for (const page of parsed) {
        for (const entry of page) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new IntegrationSettleAdapterError('ISSUE_EVENTS_INVALID', 'gh api 分页读取工单事件含无效条目。')
          // Stable event id as an exact decimal string; anything else (missing, float,
          // non-decimal) makes ordering and watermarking unverifiable.
          const id = typeof entry.id === 'number' && Number.isSafeInteger(entry.id) ? String(entry.id)
            : typeof entry.id === 'string' && /^\d+$/.test(entry.id) ? entry.id : null
          if (id === null) throw new IntegrationSettleAdapterError('ISSUE_EVENTS_INVALID', 'gh api 分页读取工单事件缺少稳定事件 ID。')
          events.push({
            id,
            event: typeof entry.event === 'string' ? entry.event : null,
            actor: typeof entry.actor?.login === 'string' ? entry.actor.login : null,
            at: typeof entry.created_at === 'string' ? entry.created_at : null,
          })
        }
      }
      return events
    },
    /** Fresh read of one PR snapshot (never a cached receipt); same shape as the #41 merge adapter. */
    async readPr(request) {
      const { worktreePath, host, owner, repo, number, originUrl = null } = request
      const cleanEnv = await cleanGhEnv({ worktreePath, host, originUrl })
      let response
      try {
        response = await scoped(ghPath, ['api', '--method', 'GET', '--hostname', host, `repos/${owner}/${repo}/pulls/${number}`], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 64 * 1024 })
      } catch (error) {
        throw new IntegrationSettleAdapterError('PR_READ_FAILED', `gh api 读取 PR 失败（${clip(error?.stderr ?? error?.message ?? error)}）。`)
      }
      const snapshot = normalizeRestPr(parseJson(response?.stdout, 'PR_READ_INVALID'))
      if (!snapshot) throw new IntegrationSettleAdapterError('PR_READ_INVALID', 'gh api 读取 PR 返回结构无效。')
      return snapshot
    },

    /**
     * Read-only proof of the integration state behind one recorded merge: fetch the
     * integration branch (full history — shallow grafts hide parents and ancestry) through
     * the verified read address into a throwaway directory and verify that
     *   1. the recorded merge commit is an ancestor of the current tip (the branch still
     *      contains the exact candidate — a rewritten/reset branch is detected, never assumed);
     *   2. the merge commit's parents are exactly the recorded pre-merge base tip and the
     *      reviewed candidate (the receipt names the right content);
     *   3. the merge commit's REAL affected paths versus its first parent — computed with
     *      rename/delete detection, never from caller parameters — are each still retained
     *      at the tip exactly as the merge commit wrote them. A path that drifted inside the
     *      candidate's actual integration scope is evidence against closing (full revert,
     *      partial revert, or revert-plus-unrelated-edit all drift the path); paths outside
     *      that scope may advance freely. An empty or undeterminable path set is an evidence
     *      gap, never a pass.
     * Performs no remote write.
     */
    async readIntegrationState(request) {
      const { worktreePath, branch, mergeCommit, baseTip, candidateCommit } = request
      const target = remoteTargetFor(request)
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-settle-state-'))
      try {
        await scoped('git', ['init', '--quiet', dir], { timeout: 30_000, maxBuffer: 64 * 1024 })
        await scoped('git', ['-C', dir, 'fetch', '--quiet', target, `refs/heads/${branch}`], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })
        const tip = String((await scoped('git', ['-C', dir, 'rev-parse', 'FETCH_HEAD'], { timeout: 30_000, maxBuffer: 64 * 1024 })).stdout ?? '').trim()
        if (!/^[0-9a-f]{40,64}$/.test(tip)) {
          throw new IntegrationSettleAdapterError('INTEGRATION_STATE_UNREADABLE', '远端集成分支 tip 读回无效；无法核对不关单。')
        }
        // Presence first: a branch rewritten/reset away from the merge commit simply does not
        // contain it — that is a verifiable negative (refuse to close), never an unreadable error.
        const present = await scoped('git', ['-C', dir, 'cat-file', '-e', mergeCommit], { timeout: 30_000, maxBuffer: 64 * 1024 })
          .then(() => true, error => {
            if (error?.code === 1) return false
            throw new IntegrationSettleAdapterError('INTEGRATION_STATE_UNREADABLE', `只读核对合并提交存在性失败（${clip(error?.stderr ?? error?.message ?? error)}）；无法核对不关单。`)
          })
        if (!present) {
          return { tip, containsMerge: false, parents: [], affectedPaths: [], revertedPaths: [], modifiedPaths: [] }
        }
        // Ancestry: exit 0 = merge commit still contained; exit 1 = rewritten/reset away.
        const ancestor = await scoped('git', ['-C', dir, 'merge-base', '--is-ancestor', mergeCommit, 'FETCH_HEAD'], { timeout: 30_000, maxBuffer: 64 * 1024 })
          .then(() => true, error => {
            if (error?.code === 1) return false
            throw new IntegrationSettleAdapterError('INTEGRATION_STATE_UNREADABLE', `只读核对合并祖先关系失败（${clip(error?.stderr ?? error?.message ?? error)}）；无法核对不关单。`)
          })
        const parentsText = String((await scoped('git', ['-C', dir, 'rev-parse', `${mergeCommit}^1`, `${mergeCommit}^2`], { timeout: 30_000, maxBuffer: 64 * 1024 })).stdout ?? '').trim()
        const parents = parentsText.split('\n').map(line => line.trim()).filter(line => /^[0-9a-f]{40,64}$/.test(line))
        if (parents.length !== 2) {
          throw new IntegrationSettleAdapterError('INTEGRATION_STATE_UNREADABLE', `登记合并提交不是可核对的双父合并提交（读到 ${parents.length} 个父节点）；无法证明集成内容，待核实。`)
        }
        // The candidate's REAL affected paths: the merge commit's own diff versus its first
        // parent, rename/delete aware, NUL-separated so Git-legal names containing quotes or
        // tabs can never be misparsed. Caller-supplied file lists are never trusted for this.
        // Anything unparseable is an evidence gap (待核实), never a silently dropped path.
        const nameStatusRaw = String((await scoped('git', ['-C', dir, 'diff', '-r', '-M', '--name-status', '-z', `${mergeCommit}^1`, mergeCommit], { timeout: 30_000, maxBuffer: 64 * 1024 })).stdout ?? '')
        const tokens = nameStatusRaw.split('\0').filter(token => token !== '')
        const affectedPaths = []
        for (let i = 0; i < tokens.length; i += 1) {
          const status = tokens[i]
          if (status.startsWith('R') || status.startsWith('C')) {
            const prevPath = tokens[i + 1]
            const newPath = tokens[i + 2]
            if (typeof prevPath !== 'string' || typeof newPath !== 'string' || !/^[RC]\d{0,3}$/.test(status)) {
              throw new IntegrationSettleAdapterError('INTEGRATION_STATE_UNREADABLE', `无法解析合并提交的重命名/复制路径（NUL 分隔段不完整或状态非法：${clip(status, 60)}）；待核实。`)
            }
            affectedPaths.push({ path: newPath, prevPath, status: status.startsWith('R') ? 'renamed' : 'copied' })
            i += 2
          } else if (status === 'A' || status === 'M' || status === 'D' || status.startsWith('T')) {
            const p = tokens[i + 1]
            if (typeof p !== 'string') {
              throw new IntegrationSettleAdapterError('INTEGRATION_STATE_UNREADABLE', `无法解析合并提交的改动路径（NUL 分隔段不完整：${clip(status, 60)}）；待核实。`)
            }
            affectedPaths.push({ path: p, prevPath: null, status: status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'modified' })
            i += 1
          } else {
            throw new IntegrationSettleAdapterError('INTEGRATION_STATE_UNREADABLE', `合并提交出现无法核对的改动状态：${clip(status, 60)}；待核实。`)
          }
        }
        const revertedPaths = []
        const modifiedPaths = []
        if (ancestor && affectedPaths.length > 0) {
          for (const entry of affectedPaths) {
            // Retention means: at the tip the path is byte-identical to what the merge commit
            // wrote. Anything else drifted INSIDE the candidate's integration scope and cannot
            // be proven retained by the evidence this path holds.
            const drifted = await scoped('git', ['-C', dir, 'diff', '--quiet', mergeCommit, 'FETCH_HEAD', '--', entry.path], { timeout: 30_000, maxBuffer: 64 * 1024 })
              .then(() => false, error => {
                if (error?.code === 1) return true
                throw new IntegrationSettleAdapterError('INTEGRATION_STATE_UNREADABLE', `只读核对候选路径存续失败（${clip(error?.stderr ?? error?.message ?? error)}）；无法核对不关单。`)
              })
            if (!drifted) continue
            // Distinguish a full revert (content back to the pre-merge base) from any other
            // in-scope drift so the refusal says what the evidence says.
            const fullyReverted = await scoped('git', ['-C', dir, 'diff', '--quiet', `${mergeCommit}^1`, 'FETCH_HEAD', '--', entry.path], { timeout: 30_000, maxBuffer: 64 * 1024 })
              .then(() => true, error => {
                if (error?.code === 1) return false
                throw new IntegrationSettleAdapterError('INTEGRATION_STATE_UNREADABLE', `只读核对候选路径回退失败（${clip(error?.stderr ?? error?.message ?? error)}）；无法核对不关单。`)
              })
            ;(fullyReverted ? revertedPaths : modifiedPaths).push(entry.path)
          }
        }
        return { tip, containsMerge: ancestor, parents: [parents[0], parents[1]], affectedPaths, revertedPaths, modifiedPaths }
      } catch (error) {
        if (error instanceof IntegrationSettleAdapterError) throw error
        throw new IntegrationSettleAdapterError('INTEGRATION_STATE_UNREADABLE', `只读核对集成状态失败（${clip(error?.stderr ?? error?.message ?? error)}）；无法核对不关单。`)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },

    /**
     * The single allowed write: close one pinned issue through the official REST path
     * (PATCH /repos/{owner}/{repo}/issues/{issue_number}, state=closed plus an optional state_reason).
     * phase 'close' means the remote state is uncertain and the caller must keep the
     * version pending-verification; a retry NEVER writes again — recovery is read-only only.
     */
    async closeIssue(request) {
      const { worktreePath, host, owner, repo, number, originUrl = null, stateReason = null, signal = undefined } = request
      if (stateReason !== null && stateReason !== undefined && stateReason !== 'not_planned' && stateReason !== 'completed') {
        throw new IntegrationSettleAdapterError('INVALID_STATE_REASON', `不支持的关单原因：${redactClip(stateReason, 40)}。`, 'prewrite')
      }
      const cleanEnv = await cleanGhEnv({ worktreePath, host, originUrl })
      try {
        if (request.assertCurrent) await request.assertCurrent()
        signal?.throwIfAborted()
      } catch {
        throw new IntegrationSettleAdapterError('STALE_CLOSE', '当前状态校验未通过或请求已中止。', 'prewrite')
      }
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-settle-close-'))
      try {
        const payloadFile = path.join(tempDir, 'payload.json')
        const payload = stateReason ? { state: 'closed', state_reason: stateReason } : { state: 'closed' }
        fs.writeFileSync(payloadFile, JSON.stringify(payload), { mode: 0o600 })
        let response
        try {
          response = await scoped(ghPath, ['api', '--method', 'PATCH', '--hostname', host, `repos/${owner}/${repo}/issues/${number}`, '--input', payloadFile], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 64 * 1024, ...(signal ? { signal } : {}) })
          assertZeroExit(response)
        } catch (error) {
          const text = `${error?.stderr ?? ''} ${error?.message ?? ''}`
          if (/403|Forbidden|Resource not accessible/i.test(text)) {
            throw new IntegrationSettleAdapterError('CLOSE_FORBIDDEN', `远端拒绝关单：权限不足（${redactClip(text)}）。`, 'close')
          }
          throw new IntegrationSettleAdapterError('CLOSE_UNKNOWN', `gh api 关单结果未知（${redactClip(text)}）；远端可能已关单。`, 'close')
        }
        const parsed = parseJson(response?.stdout, 'CLOSE_REPLY_INVALID', 'close')
        if (typeof parsed?.number !== 'number' || parsed.number !== number || parsed?.state !== 'closed'
          || typeof parsed?.closed_at !== 'string' || parsed.closed_at.trim() === '') {
          throw new IntegrationSettleAdapterError('CLOSE_REPLY_INVALID', 'gh api 关单回执缺少 number/closed 状态或服务端关闭时间 closed_at。', 'close')
        }
        const base = { number: parsed.number, state: parsed.state, closedAt: parsed.closed_at }
        if (!stateReason) return base
        return {
          ...base,
          stateReason: typeof parsed.state_reason === 'string' && parsed.state_reason.trim() ? parsed.state_reason.trim().toLowerCase() : null,
          url: typeof parsed.html_url === 'string' ? parsed.html_url : null,
          isPullRequest: Boolean(parsed.pull_request),
        }
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }
    },
  }
}
