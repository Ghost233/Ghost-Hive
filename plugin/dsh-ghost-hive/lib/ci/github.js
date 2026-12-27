// Read-only GitHub adapter for current-candidate CI observations (#155).
// It never mutates PRs, checks, labels or branch protection; it only reads the
// PR head and statusCheckRollup through the repository-bound gh CLI route.
import { resolveGitHubCommandEnv } from '../inspect.js'

export class CiGithubError extends Error {
  constructor(code, message) { super(message); this.name = 'CiGithubError'; this.code = code }
}

/** Parse host/owner/repo or owner/repo (two-part defaults to github.com). */
export function repoIdentityOf(repoKey, fallbackHost = 'github.com') {
  if (typeof repoKey !== 'string') return null
  const parts = repoKey.split('/')
  if (parts.length >= 3 && parts.every(part => part !== '')) return { host: parts[0], owner: parts[1], repo: parts.slice(2).join('/'), slug: parts.join('/') }
  if (parts.length === 2 && parts[0] !== '' && parts[1] !== '') return { host: fallbackHost, owner: parts[0], repo: parts[1], slug: fallbackHost + '/' + repoKey }
  return null
}

/** Extract only required check contexts; never grants merge or write authority. */
export function requiredChecksFromProtection(protection) {
  const raw = protection?.required_status_checks
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const source = Array.isArray(raw.contexts) ? raw.contexts : (Array.isArray(raw.checks) ? raw.checks.map(item => item?.context) : [])
  return [...new Set(source.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim()))]
}

async function cleanEnvFor({ exec, env, repoPath, originUrl, host }) {
  let resolved
  try {
    resolved = await resolveGitHubCommandEnv({ exec, repoPath: typeof repoPath === 'string' ? repoPath : '', host, originUrl, env })
  } catch {
    throw new CiGithubError('GITHUB_ROUTE_UNAVAILABLE', '无法确定该仓库的只读 GitHub 认证路由，未回退到进程环境账号。')
  }
  // Same fail-closed rule as work-record/PR adapters: a configured helper
  // outside the supported route never falls back to ambient process tokens.
  if (resolved.helperConfigured && !resolved.route) {
    throw new CiGithubError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号。')
  }
  return resolved.env
}

export function normalizeRollupEntry(entry, candidateSha) {
  if (!entry || typeof entry !== 'object') return null
  const type = entry.__typename ?? entry.type ?? null
  const rawStatus = type === 'StatusContext' || entry.context !== undefined
    ? (entry.state ?? entry.status ?? entry.conclusion)
    : (entry.status === 'COMPLETED' ? entry.conclusion : (entry.status ?? entry.conclusion))
  const name = entry.name ?? entry.context ?? null
  if (typeof name !== 'string' || name.trim() === '' || rawStatus === undefined || rawStatus === null) return null
  // A rollup entry may explicitly name the commit it belongs to. Preserve that
  // provenance so an old-commit success can never be mistaken for the PR head.
  const entrySha = entry.headSha ?? entry.head?.sha ?? entry.candidateSha ?? entry.commit?.oid
  return { name, status: rawStatus, runId: entry.databaseId ?? entry.id ?? null, attempt: Number.isSafeInteger(entry.attempt) ? entry.attempt : null, candidateSha: typeof entrySha === 'string' && entrySha !== '' ? entrySha : candidateSha, required: typeof entry.required === 'boolean' ? entry.required : null }
}

export function createGhCiCheckReader({ exec, env = process.env, ghPath = 'gh', timeout = 10_000, repoPath = null, originUrl = null } = {}) {
  if (typeof exec !== 'function') throw new CiGithubError('EXEC_REQUIRED', 'CI 检查读取需要只读 GitHub 命令入口。')
  return async function readChecks({ repoKey, prNumber, candidateSha, repoPath: callRepoPath = null, originUrl: callOriginUrl = null, host: callHost = null }) {
    const identity = repoIdentityOf(repoKey, callHost ?? 'github.com')
    if (!identity) throw new CiGithubError('REPO_KEY_INVALID', '无法从仓库键解析 GitHub 仓库：' + String(repoKey))
    const host = callHost ?? identity.host
    const slug = host + '/' + identity.owner + '/' + identity.repo
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) throw new CiGithubError('PR_INVALID', '关联 PR 号无效。')
    const cleanEnv = await cleanEnvFor({ exec, env, repoPath: callRepoPath ?? repoPath, originUrl: callOriginUrl ?? originUrl, host })
    const { stdout } = await exec(ghPath, ['pr', 'view', String(prNumber), '--repo', slug, '--json', 'headRefOid,statusCheckRollup'], { env: cleanEnv, timeout, maxBuffer: 4 * 1024 * 1024 })
    let data
    try { data = JSON.parse(String(stdout ?? '')) } catch { throw new CiGithubError('GH_OUTPUT_INVALID', 'GitHub 返回的 PR 检查结果无法解析。') }
    const head = typeof data?.headRefOid === 'string' ? data.headRefOid : null
    if (!head) throw new CiGithubError('HEAD_MISSING', 'GitHub 返回缺少 PR 当前 head。')
    // Observations carry the PR's real head. If a new commit moved the PR, the
    // service records them as stale instead of applying them to the watched candidate.
    const observedSha = head === candidateSha ? candidateSha : head
    const rollup = Array.isArray(data.statusCheckRollup) ? data.statusCheckRollup : []
    const checks = []
    for (const entry of rollup) {
      const normalized = normalizeRollupEntry(entry, observedSha)
      if (normalized) checks.push(normalized)
    }
    return checks
  }
}
