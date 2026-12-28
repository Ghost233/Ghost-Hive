import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolveGitHubCommandEnv } from './inspect.js'

const execFileAsync = promisify(execFile)

export class ExecutionPrAdapterError extends Error {
  constructor(code, message, phase = null) {
    super(message)
    this.name = 'ExecutionPrAdapterError'
    this.code = code
    this.phase = phase
  }
}

function clip(text, limit = 500) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

function parseJson(text, code, phase) {
  try {
    return JSON.parse(String(text ?? ''))
  } catch {
    throw new ExecutionPrAdapterError(code, '远端 CLI 返回的不是有效 JSON。', phase)
  }
}

/** Normalize one GitHub REST pull object to the internal read-back snapshot. */
function normalizeRestPr(parsed) {
  if (!parsed || typeof parsed !== 'object') return null
  const splitFullName = fullName => {
    const index = String(fullName ?? '').indexOf('/')
    return index > 0 ? { owner: fullName.slice(0, index), repo: fullName.slice(index + 1) } : { owner: null, repo: null }
  }
  const base = splitFullName(parsed.base?.repo?.full_name)
  const head = splitFullName(parsed.head?.repo?.full_name)
  return {
    number: parsed.number,
    url: parsed.html_url ?? null,
    state: parsed.state ?? null,
    base: { owner: base.owner, repo: base.repo },
    baseRefName: parsed.base?.ref ?? null,
    head: { owner: head.owner, repo: head.repo },
    headRefName: parsed.head?.ref ?? null,
    headSha: parsed.head?.sha ?? null,
    body: typeof parsed.body === 'string' ? parsed.body : null,
  }
}

/**
 * Production internal adapter for delivering one reviewed execution as a GitHub
 * PR through the official REST paths (gh api). It is an internal building block
 * for the Host: no model-visible tool wraps it, and it never merges, closes or
 * comments. Identity and credentials follow the same trusted rules as the rest
 * of Hive: the gh CLI comes from the Host PATH, the environment is scrubbed of
 * process tokens and foreign GH_CONFIG_DIR, and the only accepted route is a
 * format-supported repository credential helper (no generic credential flow,
 * no fallback to other accounts). The trusted identity/route and every CLI
 * argument are confirmed BEFORE any push; the push itself runs under the bound
 * repository configuration without --no-verify so repository hooks stay in
 * force, and pushes the reviewed candidate's exact SHA, never a movable branch
 * name.
 *
 * `pushUrl`/`pushRemote` exist so isolated fixtures can redirect the git push
 * into a throwaway bare repository; production callers omit them and the
 * configured remote name decides the real target.
 */
export function createGhExecutionPrAdapter({ exec = execFileAsync, env = process.env, ghPath = 'gh', pushUrl = null, pushRemote = null, pushTimeoutMs = 120_000, ghTimeoutMs = 30_000 } = {}) {
  // Every subprocess of this adapter runs under the declared environment so
  // config reads (credential helpers, url rewrites) and gh agree on one
  // identity and never fall back to the caller's ambient account state.
  const scoped = (file, args, options) => exec(file, args, { ...options, env: options?.env ?? env })

  async function cleanGhEnv({ worktreePath, host, originUrl, forPush = false }) {
    const { env: cleanEnv, route, helperConfigured, reason } = await resolveGitHubCommandEnv({ exec: scoped, repoPath: worktreePath, host, originUrl, env, ghPath })
    if (helperConfigured && !route) {
      throw new ExecutionPrAdapterError('AUTH_ROUTE_UNSUPPORTED', reason, 'auth')
    }
    if (forPush && route && !route.ghConfigDir) {
      throw new ExecutionPrAdapterError('AUTH_ROUTE_UNSUPPORTED', 'Git 推送需使用与 GitHub API 一致的独立 GH_CONFIG_DIR。请运行 configure-gh-account 配置仓库凭据后重试。', 'auth')
    }
    return cleanEnv
  }

  function pushTargetFor(request) {
    // A constructor-level pushUrl/pushRemote is a fixture redirect that shadows
    // the request value; production callers omit it and the module-supplied,
    // identity-verified effective push URL decides the real target.
    return pushUrl ?? request?.pushUrl ?? pushRemote ?? request?.remoteName ?? 'origin'
  }

  async function pushCandidate({ worktreePath, head, candidateCommit, target }) {
    try {
      // No --no-verify: the bound repository's hooks stay in force. The exact
      // reviewed SHA is pushed; a movable branch name is never enough. Note a
      // timeout or connection reset may still leave the ref updated, so callers
      // must treat push failures as uncertain and re-check read-only.
      await scoped('git', ['-C', worktreePath, 'push', target, `${candidateCommit}:refs/heads/${head}`], { timeout: pushTimeoutMs, maxBuffer: 8 * 1024 * 1024 })
    } catch (error) {
      throw new ExecutionPrAdapterError('PUSH_FAILED', `推送已审候选 ${candidateCommit} 结果不确定（${clip(error?.stderr ?? error?.message ?? error)}）；远端可能已写入该分支。`, 'push')
    }
  }

  return {
    /**
     * Push one exact already-reviewed SHA onto an EXISTING PR head branch so
     * the same PR number moves to a new verified candidate. Reuses the same
     * cleaned environment, the identity-verified push target and the exact-SHA
     * push as create(); it never opens a second PR. A failure is uncertain
     * (phase 'push'): the ref may have updated, so callers must settle by
     * read-only read-back of the same number, never by blind re-push.
     */
    async pushHead(request) {
      const { worktreePath, host, head, candidateCommit, originUrl = null } = request
      if (typeof head !== 'string' || head.trim() === '' || typeof candidateCommit !== 'string' || !/^[0-9a-f]{40}$/i.test(candidateCommit)) {
        throw new ExecutionPrAdapterError('PUSHHEAD_INVALID', '同 PR 更新需要明确的 head 分支与完整候选 SHA。', 'auth')
      }
      await cleanGhEnv({ worktreePath: request.repoPath ?? worktreePath, host, originUrl, forPush: true })
      await pushCandidate({ worktreePath, head, candidateCommit, target: pushTargetFor(request) })
      return { head, headSha: candidateCommit }
    },

    /**
     * Confirm identity/route, push the exact reviewed SHA and open the PR via
     * the official REST create path. Returns the raw create receipt
     * { number, url }. phase 'auth' means nothing was pushed; phase 'push' /
     * 'create' mean the remote state is uncertain and the caller must keep the
     * version pending-verification and only re-check read-only.
     */
    async create(request) {
      const { worktreePath, host, owner, repo, head, base, candidateCommit, title, body, originUrl = null } = request
      const cleanEnv = await cleanGhEnv({ worktreePath: request.repoPath ?? worktreePath, host, originUrl, forPush: true })
      await pushCandidate({ worktreePath, head, candidateCommit, target: pushTargetFor(request) })
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-exec-pr-'))
      try {
        const payloadFile = path.join(tempDir, 'payload.json')
        // Same-repository head given explicitly (owner:branch); no implicit fork.
        fs.writeFileSync(payloadFile, JSON.stringify({ title, head: `${owner}:${head}`, base, body: String(body ?? '') }), { mode: 0o600 })
        let response
        try {
          response = await scoped(ghPath, ['api', '--method', 'POST', '--hostname', host, `repos/${owner}/${repo}/pulls`, '--input', payloadFile], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 64 * 1024 })
        } catch (error) {
          throw new ExecutionPrAdapterError('PR_CREATE_UNKNOWN', `gh api 创建 PR 结果未知（${clip(error?.stderr ?? error?.message ?? error)}）。`, 'create')
        }
        const parsed = parseJson(response?.stdout, 'PR_CREATE_REPLY_INVALID', 'create')
        const snapshot = normalizeRestPr(parsed)
        if (!snapshot || !Number.isSafeInteger(snapshot.number) || snapshot.number <= 0 || typeof snapshot.url !== 'string' || snapshot.url.trim() === '') {
          throw new ExecutionPrAdapterError('PR_CREATE_REPLY_INVALID', 'gh api 创建回执缺少有效 number/html_url。', 'create')
        }
        return { number: snapshot.number, url: snapshot.url.trim() }
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }
    },

    /** Read one PR back through the official REST path and normalize its snapshot for verification. */
    async read(request) {
      const { worktreePath, host, owner, repo, number, originUrl = null } = request
      const cleanEnv = await cleanGhEnv({ worktreePath, host, originUrl })
      let response
      try {
        response = await scoped(ghPath, ['api', '--method', 'GET', '--hostname', host, `repos/${owner}/${repo}/pulls/${number}`], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 64 * 1024 })
      } catch (error) {
        throw new ExecutionPrAdapterError('PR_READ_FAILED', `gh api 读取 PR 失败（${clip(error?.stderr ?? error?.message ?? error)}）。`)
      }
      const snapshot = normalizeRestPr(parseJson(response?.stdout, 'PR_READ_INVALID'))
      if (!snapshot) throw new ExecutionPrAdapterError('PR_READ_INVALID', 'gh api 读取 PR 返回结构无效。')
      return snapshot
    },

    /**
     * Read-only lookup of possibly-created PRs by head branch (recovery after a
     * lost receipt). Uses the official REST list path with server-side head
     * filtering and pagination; callers select the unique receipt by the full
     * verified repository, branch, SHA and state.
     */
    async find(request) {
      const { worktreePath, host, owner, repo, head, base, originUrl = null } = request
      const cleanEnv = await cleanGhEnv({ worktreePath, host, originUrl })
      let response
      try {
        // gh api turns requests with -f fields into implicit POSTs unless the
        // method is explicit; recovery must stay read-only. --slurp makes
        // --paginate return an array of pages that we flatten here.
        response = await scoped(ghPath, [
          'api', '--method', 'GET', '--hostname', host, '--paginate', '--slurp',
          `repos/${owner}/${repo}/pulls`,
          '-f', 'state=all',
          '-f', `head=${owner}:${head}`,
          '-f', `base=${base}`,
          '-f', 'per_page=100',
        ], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 256 * 1024 })
      } catch (error) {
        throw new ExecutionPrAdapterError('PR_LIST_FAILED', `gh api 检索 PR 失败（${clip(error?.stderr ?? error?.message ?? error)}）。`)
      }
      let parsed
      try {
        parsed = JSON.parse(String(response?.stdout ?? ''))
      } catch {
        throw new ExecutionPrAdapterError('PR_LIST_INVALID', 'gh api 检索 PR 返回的不是有效 JSON。')
      }
      // --slurp shape: an array of pages, each an array of pull objects.
      const pulls = Array.isArray(parsed) && parsed.every(page => Array.isArray(page)) ? parsed.flat() : parsed
      if (!Array.isArray(pulls)) throw new ExecutionPrAdapterError('PR_LIST_INVALID', 'gh api 检索 PR 返回结构无效。')
      return pulls.map(normalizeRestPr).filter(Boolean)
    },

    /**
     * Minimal internal metadata update of ONE existing PR (PATCH /repos/{owner}/{repo}/
     * pulls/{number}); the exact bound number is required and the same identity/auth route
     * as create/read is reused. This is the only channel that may refresh a delivered PR's
     * body/title after a by-impact re-check pinned a new SHA — it never creates, never
     * pushes and never touches merge state. phase 'auth' means nothing was sent; phase
     * 'update' means the remote state is uncertain and the caller must re-check read-only.
     */
    async update(request) {
      const { worktreePath, host, owner, repo, number, title, body, originUrl = null } = request
      if (!Number.isSafeInteger(number) || number <= 0) {
        throw new ExecutionPrAdapterError('PR_UPDATE_INVALID', '内部元数据更新要求确切的既有 PR 编号。', 'auth')
      }
      if (typeof body !== 'string' && typeof title !== 'string') {
        throw new ExecutionPrAdapterError('PR_UPDATE_INVALID', '内部元数据更新需要 body 或 title。', 'auth')
      }
      const cleanEnv = await cleanGhEnv({ worktreePath, host, originUrl })
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-exec-pr-update-'))
      try {
        const payload = {}
        if (typeof title === 'string') payload.title = title
        if (typeof body === 'string') payload.body = body
        const payloadFile = path.join(tempDir, 'payload.json')
        fs.writeFileSync(payloadFile, JSON.stringify(payload), { mode: 0o600 })
        let response
        try {
          response = await scoped(ghPath, ['api', '--method', 'PATCH', '--hostname', host, 'repos/' + owner + '/' + repo + '/pulls/' + number, '--input', payloadFile], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 64 * 1024 })
        } catch (error) {
          throw new ExecutionPrAdapterError('PR_UPDATE_UNKNOWN', 'gh api 更新 PR 结果未知（' + clip(error?.stderr ?? error?.message ?? error) + '）。', 'update')
        }
        const parsed = parseJson(response?.stdout, 'PR_UPDATE_REPLY_INVALID', 'update')
        const snapshot = normalizeRestPr(parsed)
        if (!snapshot || snapshot.number !== number) {
          throw new ExecutionPrAdapterError('PR_UPDATE_REPLY_INVALID', 'gh api 更新回执缺少有效编号。', 'update')
        }
        return { number: snapshot.number, body: snapshot.body }
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }
    },

    /** Read-only check of the head ref as the remote currently sees it (ls-remote); never writes. */
    async inspectRemoteHead(request) {
      const { worktreePath, head } = request
      const target = pushTargetFor(request)
      let stdout
      try {
        const result = await scoped('git', ['-C', worktreePath, 'ls-remote', target, `refs/heads/${head}`], { timeout: 30_000, maxBuffer: 64 * 1024 })
        stdout = String(result?.stdout ?? '').trim()
      } catch (error) {
        throw new ExecutionPrAdapterError('REMOTE_INSPECT_FAILED', `只读核对远端分支失败（${clip(error?.stderr ?? error?.message ?? error)}）。`)
      }
      if (stdout === '') return { exists: false, sha: null }
      const sha = stdout.split(/\s+/)[0] ?? null
      return { exists: true, sha }
    },
  }
}