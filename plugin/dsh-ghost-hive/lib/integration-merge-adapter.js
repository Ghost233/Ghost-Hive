import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolveGitHubCommandEnv } from './inspect.js'

const execFileAsync = promisify(execFile)

export class IntegrationMergeAdapterError extends Error {
  constructor(code, message, phase = null) {
    super(message)
    this.name = 'IntegrationMergeAdapterError'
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
    throw new IntegrationMergeAdapterError(code, '远端 CLI 返回的不是有效 JSON。', phase)
  }
}

function isHttp404(error) {
  const text = `${error?.stderr ?? ''} ${error?.stdout ?? ''} ${error?.message ?? ''}`
  return /HTTP 404|Not Found/i.test(text)
}

/** Normalize one GitHub REST pull object to the internal fresh snapshot. */
export function normalizeRestPr(parsed) {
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
    merged: Boolean(parsed.merged),
    mergeCommitSha: parsed.merge_commit_sha ?? null,
    mergeable: parsed.mergeable === null ? null : Boolean(parsed.mergeable),
    base: { owner: base.owner, repo: base.repo },
    baseRefName: parsed.base?.ref ?? null,
    head: { owner: head.owner, repo: head.repo },
    headRefName: parsed.head?.ref ?? null,
    headSha: parsed.head?.sha ?? null,
  }
}

/**
 * Production internal adapter for the protected serial merge of one reviewed,
 * PR-delivered execution candidate into this round's registered iteration
 * integration branch. It is an internal building block for the Host: no
 * model-visible tool wraps it, and the only write it can perform is the
 * single REST merge of one pinned PR head SHA into that PR's own base branch
 * — it never touches the formal target branch, never closes or comments.
 * Identity and credentials follow the same trusted rules as the rest of Hive:
 * the gh CLI comes from the Host PATH, the environment is scrubbed of process
 * tokens and foreign GH_CONFIG_DIR, and the only accepted route is a
 * format-supported repository credential helper (no generic credential flow,
 * no fallback to other accounts).
 *
 * `pushUrl`/`pushRemote` exist so isolated fixtures can redirect the read-only
 * ls-remote/clone into a throwaway bare repository; production callers omit
 * them and the verified remote name decides the real target.
 */
export function createGhIntegrationMergeAdapter({ exec = execFileAsync, env = process.env, ghPath = 'gh', pushUrl = null, pushRemote = null, ghTimeoutMs = 30_000 } = {}) {
  const scoped = (file, args, options) => exec(file, args, { ...options, env: options?.env ?? env })

  async function cleanGhEnv({ worktreePath, host, originUrl }) {
    const { env: cleanEnv, route, helperConfigured } = await resolveGitHubCommandEnv({ exec: scoped, repoPath: worktreePath, host, originUrl, env })
    if (helperConfigured && !route) {
      throw new IntegrationMergeAdapterError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号，不能执行受保护合并。', 'auth')
    }
    return cleanEnv
  }

  function remoteTargetFor(request) {
    // readUrl is the module-verified effective read address (identity-checked against the bound
    // repository); a constructor pushUrl/pushRemote remains a fixture redirect that shadows it.
    return pushUrl ?? request?.readUrl ?? pushRemote ?? request?.remoteName ?? 'origin'
  }

  return {
    // Import objects only. The caller checks parentage and owns the local ref CAS.
    async fetchIntegrationCommit(request) {
      await scoped('git', ['-C', request.worktreePath, 'fetch', '--no-tags', '--no-write-fetch-head',
        '--no-recurse-submodules', '--refmap=', remoteTargetFor(request), `refs/heads/${request.branch}`],
      { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })
    },
    /** Trusted read-only identity check: the live login behind the bound route. */
    async authenticate(request) {
      const { worktreePath, host, originUrl = null } = request
      const cleanEnv = await cleanGhEnv({ worktreePath, host, originUrl })
      let response
      try {
        response = await scoped(ghPath, ['api', '--method', 'GET', '--hostname', host, 'user', '--jq', '.login'], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 16 * 1024 })
      } catch (error) {
        throw new IntegrationMergeAdapterError('ACCOUNT_UNVERIFIED', `只读 gh api user 核对登录失败（${clip(error?.stderr ?? error?.message ?? error)}）；账号未核实不合并。`, 'auth')
      }
      const login = String(response?.stdout ?? '').trim()
      if (!login) throw new IntegrationMergeAdapterError('ACCOUNT_UNVERIFIED', '只读 gh api user 没有返回登录名；账号未核实不合并。', 'auth')
      return { login }
    },

    /** Fresh read of one PR snapshot (never a cached receipt). */
    async readPr(request) {
      const { worktreePath, host, owner, repo, number, originUrl = null } = request
      const cleanEnv = await cleanGhEnv({ worktreePath, host, originUrl })
      let response
      try {
        response = await scoped(ghPath, ['api', '--method', 'GET', '--hostname', host, `repos/${owner}/${repo}/pulls/${number}`], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 64 * 1024 })
      } catch (error) {
        throw new IntegrationMergeAdapterError('PR_READ_FAILED', `gh api 读取 PR 失败（${clip(error?.stderr ?? error?.message ?? error)}）。`)
      }
      const snapshot = normalizeRestPr(parseJson(response?.stdout, 'PR_READ_INVALID'))
      if (!snapshot) throw new IntegrationMergeAdapterError('PR_READ_INVALID', 'gh api 读取 PR 返回结构无效。')
      return snapshot
    },

    /**
     * The branch endpoint can confirm an ordinary branch without plan-gated rule endpoints.
     * Otherwise the caller still needs readable and verifiable protection rules.
     */
    async readProtection(request) {
      const { worktreePath, host, owner, repo, branch, originUrl = null } = request
      const cleanEnv = await cleanGhEnv({ worktreePath, host, originUrl })
      const branchEndpoint = `repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}`
      try {
        const metadata = await scoped(ghPath, ['api', '--method', 'GET', '--hostname', host, branchEndpoint], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 64 * 1024 })
        const remote = parseJson(metadata?.stdout, 'PROTECTION_UNREADABLE')
        if (remote?.name === branch && remote.protected === false) return {}
      } catch {
        // Missing branch metadata still requires successful rule verification below.
      }
      let response
      try {
        response = await scoped(ghPath, ['api', '--method', 'GET', '--hostname', host, `${branchEndpoint}/protection`], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 64 * 1024 })
      } catch (error) {
        const detail = clip(error?.stderr ?? error?.message ?? error)
        if (isHttp404(error)) {
          throw new IntegrationMergeAdapterError('PROTECTION_UNREADABLE', `gh api 读取集成分支保护规则返回 404：无法证明读取权与规则完整性，按未知处理，不合并。（${detail}）`)
        }
        throw new IntegrationMergeAdapterError('PROTECTION_UNREADABLE', `gh api 读取集成分支保护规则失败（${detail}）；保护规则无法核对不合并。`)
      }
     const parsed = parseJson(response?.stdout, 'PROTECTION_UNREADABLE')
     if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
       throw new IntegrationMergeAdapterError('PROTECTION_UNREADABLE', 'gh api 读取集成分支保护规则返回结构无效。')
     }
      let rulePages
      try {
        const rulesResponse = await scoped(ghPath, [
          'api', '--method', 'GET', '--hostname', host, '--paginate', '--slurp',
          `repos/${owner}/${repo}/rules/branches/${encodeURIComponent(branch)}`,
        ], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 256 * 1024 })
        rulePages = parseJson(rulesResponse?.stdout, 'PROTECTION_UNREADABLE')
      } catch (error) {
        throw new IntegrationMergeAdapterError('PROTECTION_UNREADABLE', `无法核对集成分支的生效规则集（${clip(error?.stderr ?? error?.message ?? error)}）；不合并。`)
      }
      if (!Array.isArray(rulePages) || rulePages.length === 0 || !rulePages.every(Array.isArray)) {
        throw new IntegrationMergeAdapterError('PROTECTION_UNREADABLE', '集成分支规则集的分页结构无法核对；不合并。')
      }
      if (rulePages.some(page => page.length > 0)) {
        throw new IntegrationMergeAdapterError('PROTECTION_RULE_UNSUPPORTED', '存在生效的分支规则集，其约束尚不能由集成流程核实；不合并。')
      }
     return parsed
   },

    /** Latest check-run conclusions for one exact commit. */
    async readCheckConclusions(request) {
      const { worktreePath, host, owner, repo, sha, originUrl = null } = request
      const cleanEnv = await cleanGhEnv({ worktreePath, host, originUrl })
      let response
      try {
        response = await scoped(ghPath, ['api', '--method', 'GET', '--hostname', host, `repos/${owner}/${repo}/commits/${sha}/check-runs`], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 256 * 1024 })
      } catch (error) {
        throw new IntegrationMergeAdapterError('CHECKS_UNREADABLE', `gh api 读取候选提交状态检查失败（${clip(error?.stderr ?? error?.message ?? error)}）；检查无法核对不合并。`)
      }
      const parsed = parseJson(response?.stdout, 'CHECKS_UNREADABLE')
      if (!Array.isArray(parsed?.check_runs)) throw new IntegrationMergeAdapterError('CHECKS_UNREADABLE', 'gh api 读取状态检查返回结构无效。')
      return parsed.check_runs.map(entry => ({ name: entry.name ?? null, conclusion: entry.conclusion ?? null }))
    },

    /** Read-only check of the integration branch tip as the remote currently sees it (ls-remote); never writes. */
    async inspectIntegrationTip(request) {
      const { worktreePath, branch } = request
      const target = remoteTargetFor(request)
      let stdout
      try {
        const result = await scoped('git', ['-C', worktreePath, 'ls-remote', target, `refs/heads/${branch}`], { timeout: 30_000, maxBuffer: 64 * 1024 })
        stdout = String(result?.stdout ?? '').trim()
      } catch (error) {
        throw new IntegrationMergeAdapterError('TIP_INSPECT_FAILED', `只读核对远端集成分支失败（${clip(error?.stderr ?? error?.message ?? error)}）。`)
      }
      if (stdout === '') return { exists: false, sha: null }
      const sha = stdout.split(/\s+/)[0] ?? null
      return { exists: true, sha }
    },

    /**
     * Local trial merge of the candidate onto the current integration tip inside
     * a caller-owned throwaway directory. This performs no remote write; the
     * real merge goes exclusively through the REST merge below.
     */
    async trialMerge(request) {
      const { worktreePath, branch, candidateCommit, dir } = request
      const target = remoteTargetFor(request)
      try {
        await scoped('git', ['clone', '--quiet', '--no-hardlinks', target, dir], { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
        await scoped('git', ['-C', dir, 'checkout', '--quiet', branch], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 })
        const actualTip = String((await scoped('git', ['-C', dir, 'rev-parse', 'HEAD'], { timeout: 30_000 })).stdout).trim()
        // The throwaway trial merge needs a deterministic identity; the clone has no user config.
        const merged = await scoped('git', ['-C', dir, '-c', 'user.name=Ghost Hive Trial', '-c', 'user.email=hive-trial@localhost', 'merge', '--no-ff', '--no-edit', candidateCommit], { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
        return { ok: true, conflict: false, tip: actualTip, stdout: String(merged?.stdout ?? ''), stderr: String(merged?.stderr ?? '') }
      } catch (error) {
        const text = `${error?.stdout ?? ''} ${error?.stderr ?? error?.message ?? ''}`
        if (/CONFLICT|conflict/i.test(text)) return { ok: false, conflict: true, tip: null, stdout: String(error?.stdout ?? ''), stderr: clip(text, 800) }
        throw new IntegrationMergeAdapterError('TRIAL_MERGE_FAILED', `隔离试合并失败（${clip(text)}）；无法核对不合并。`)
      }
    },

    /**
     * Read-only proof of one merge commit's parents: fetch the integration branch
     * into a throwaway directory through the verified read URL and read the
     * commit's parent shas. The caller compares them against the re-verified base tip
     * and the reviewed candidate head — a momentarily equal tip alone never proves the
     * merge landed or missed.
     *
     * Default (no `sha`): the parents of the branch tip (FETCH_HEAD) — the original
     * #41 behavior, unchanged. With `sha`: the parents of that EXACT commit (which
     * must be reachable from the fetched branch), so a formal target that moved on
     * with later commits can still be verified to CONTAIN the merge commit. The
     * caller still proves containment separately (ancestor of the current tip).
     */
    async readMergeParents(request) {
      const { worktreePath, branch, sha = null } = request
      const target = remoteTargetFor(request)
      if (sha !== null && (typeof sha !== 'string' || !/^[0-9a-f]{40,64}$/.test(sha))) {
        throw new IntegrationMergeAdapterError('MERGE_PARENTS_UNREADABLE', '给出了无效的合并提交 SHA；无法核对父节点。')
      }
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-merge-parents-'))
      try {
        await scoped('git', ['init', '--quiet', dir], { timeout: 30_000, maxBuffer: 64 * 1024 })
        // No --depth: a shallow graft hides the merge commit's parents from rev-parse, and the
        // parentage proof is exactly what this read exists for.
        await scoped('git', ['-C', dir, 'fetch', '--quiet', target, `refs/heads/${branch}`], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })
        const commit = sha === null ? 'FETCH_HEAD' : sha
        const stdout = String((await scoped('git', ['-C', dir, 'rev-parse', `${commit}^1`, `${commit}^2`], { timeout: 30_000, maxBuffer: 64 * 1024 })).stdout ?? '').trim()
        const parents = stdout.split('\n').map(line => line.trim()).filter(line => /^[0-9a-f]{40,64}$/.test(line))
        if (parents.length !== 2) {
          throw new IntegrationMergeAdapterError('MERGE_PARENTS_UNREADABLE', `目标 ${sha ?? 'tip'} 不是可核对的双父合并提交（读到 ${parents.length} 个父节点）；无法证明合并内容，待核实。`)
        }
        return { parents: [parents[0], parents[1]] }
      } catch (error) {
        if (error instanceof IntegrationMergeAdapterError) throw error
        throw new IntegrationMergeAdapterError('MERGE_PARENTS_UNREADABLE', `只读核对合并提交父节点失败（${clip(error?.stderr ?? error?.message ?? error)}）；无法证明合并内容，待核实。`)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },

    /**
     * The single allowed write: merge one pinned PR head SHA through the official
     * REST path (PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge; only the head
     * SHA is pinned — the base branch can move between checks, so the caller must
     * re-verify parents after the reply). phase 'merge' means the remote state is
     * uncertain and the caller must keep the version pending-verification; a retry
     * NEVER writes again — recovery is read-only only.
     */
    async merge(request) {
      const { worktreePath, host, owner, repo, number, candidateCommit, originUrl = null } = request
      const cleanEnv = await cleanGhEnv({ worktreePath, host, originUrl })
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-merge-'))
      try {
        const payloadFile = path.join(tempDir, 'payload.json')
        fs.writeFileSync(payloadFile, JSON.stringify({ merge_method: 'merge', sha: candidateCommit }), { mode: 0o600 })
        let response
        try {
          response = await scoped(ghPath, ['api', '--method', 'PUT', '--hostname', host, `repos/${owner}/${repo}/pulls/${number}/merge`, '--input', payloadFile], { env: cleanEnv, timeout: ghTimeoutMs, maxBuffer: 64 * 1024 })
        } catch (error) {
          const text = `${error?.stderr ?? ''} ${error?.message ?? ''}`
          if (/409|Conflict|not mergeable|Pull Request is not mergeable/i.test(text)) {
            throw new IntegrationMergeAdapterError('MERGE_CONFLICT', `远端拒绝合并：候选与集成分支冲突（${clip(text)}）。`, 'merge')
          }
          throw new IntegrationMergeAdapterError('MERGE_UNKNOWN', `gh api 合并结果未知（${clip(text)}）；远端可能已合并。`, 'merge')
        }
        const parsed = parseJson(response?.stdout, 'MERGE_REPLY_INVALID', 'merge')
        if (parsed?.merged !== true || typeof parsed?.sha !== 'string' || parsed.sha.trim() === '') {
          throw new IntegrationMergeAdapterError('MERGE_REPLY_INVALID', 'gh api 合并回执缺少 merged/sha。', 'merge')
        }
        return { merged: true, sha: parsed.sha.trim() }
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }
    },
  }
}
