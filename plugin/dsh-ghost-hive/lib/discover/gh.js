// Read-only paged GitHub adapter for discover-only mode. It lists issues via
// `gh api --method GET --paginate --slurp` so a window larger than one page can
// never be silently truncated. All external access goes through injected exec.
export class DiscoveryAdapterError extends Error {
  constructor(code, message) { super(message); this.name = 'DiscoveryAdapterError'; this.code = code }
}

function githubPath(repoKey) {
  const text = String(repoKey ?? '').trim()
  const full = /^github\.com\/([^/]+)\/([^/]+)$/.exec(text)
  const short = full ? null : /^([^/]+)\/([^/]+)$/.exec(text)
  const owner = full?.[1] ?? short?.[1]
  const repo = full?.[2] ?? short?.[2]
  const safe = /^[A-Za-z0-9_.-]+$/
  if (!owner || !repo || !safe.test(owner) || !safe.test(repo) || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw new DiscoveryAdapterError('DISCOVERY_REPO_UNSUPPORTED', '仅支持 GitHub owner/repo 仓库：' + text)
  }
  return { owner, repo }
}

function normalizeIssue(raw) {
  if (raw && typeof raw === 'object' && raw.pull_request) return null
  const number = Number(raw?.number)
  if (!Number.isSafeInteger(number) || number <= 0) return null
  const url = typeof (raw.url ?? raw.html_url) === 'string' ? (raw.url ?? raw.html_url) : null
  const labels = Array.isArray(raw.labels)
    ? raw.labels.map(item => typeof item === 'string' ? item : item?.name).filter(name => typeof name === 'string' && name.trim() !== '').map(name => name.trim())
    : []
  return {
    number,
    title: typeof raw.title === 'string' ? raw.title : '',
    body: typeof raw.body === 'string' ? raw.body : '',
    url,
    createdAt: typeof (raw.createdAt ?? raw.created_at) === 'string' ? (raw.createdAt ?? raw.created_at) : null,
    updatedAt: typeof (raw.updatedAt ?? raw.updated_at) === 'string' ? (raw.updatedAt ?? raw.updated_at) : null,
    state: typeof raw.state === 'string' ? raw.state.toLowerCase() : 'open',
    author: typeof raw.author === 'string' ? raw.author : (raw.author?.login ?? raw.user?.login ?? null),
    labels,
  }
}

export function createGhDiscoveryAdapter({ exec, enabled = () => true } = {}) {
  if (typeof exec !== 'function') throw new Error('GitHub discovery adapter requires an exec function')
  async function pages(endpoint) {
    let result
    try {
      result = await exec('gh', ['api', '--method', 'GET', '--paginate', '--slurp', endpoint], { timeout: 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true })
    } catch (error) {
      const detail = String(error?.stderr ?? error?.stdout ?? error?.message ?? error).slice(0, 500)
      if (/rate limit|HTTP 403|too many requests/i.test(detail)) throw new DiscoveryAdapterError('DISCOVERY_RATE_LIMITED', 'GitHub 发现轮询受限：' + detail)
      throw new DiscoveryAdapterError('DISCOVERY_LIST_FAILED', 'GitHub 发现轮询失败：' + detail)
    }
    let parsed
    try { parsed = JSON.parse(String(result?.stdout ?? '').trim()) } catch { throw new DiscoveryAdapterError('DISCOVERY_BAD_OUTPUT', 'GitHub 发现轮询返回了无法解析的数据。') }
    let items
    if (Array.isArray(parsed) && parsed.every(Array.isArray)) {
      items = parsed.flat()
    } else if (Array.isArray(parsed) && parsed.every(item => item !== null && typeof item === 'object' && !Array.isArray(item))) {
      items = parsed
    } else {
      throw new DiscoveryAdapterError('DISCOVERY_BAD_OUTPUT', 'GitHub 发现轮询返回的不是完整分页列表。')
    }
    return items
  }
  return {
    async addedLabelsSince(repoKey, number, enabledAt) {
      if (!enabled()) throw new DiscoveryAdapterError('DISCOVERY_DISABLED', 'GitHub 发现来源当前未启用。')
      if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid issue number')
      const { owner, repo } = githubPath(repoKey)
      const events = await pages(`repos/${owner}/${repo}/issues/${number}/events?per_page=100`)
      const since = Date.parse(enabledAt)
      return events.filter(event => event?.event === 'labeled' && Date.parse(event.created_at) > since)
        .map(event => event.label?.name).filter(name => typeof name === 'string')
    },
    async listIssues(repoKey, { enabledAt, mode = 'discover-only' } = {}) {
      if (!enabled()) throw new DiscoveryAdapterError('DISCOVERY_DISABLED', 'GitHub 发现来源当前未启用（disabled）。')
      if (typeof enabledAt !== 'string' || !Number.isFinite(Date.parse(enabledAt))) {
        throw new DiscoveryAdapterError('DISCOVERY_WINDOW_REQUIRED', 'GitHub 发现轮询需要有效的启用窗口 enabledAt/since。')
      }
      const { owner, repo } = githubPath(repoKey)
      // Discover-only (#103) only looks at issues created after the watch opened.
      // Rule / scoped-all takeover (#105) must also see pre-existing open issues
      // (e.g. one that later receives an include label), so it reads the full
      // open+closed listing and filters by state, author and labels locally.
      const includeExisting = mode === 'rules' || mode === 'all'
      const endpoint = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=all&sort=created&direction=asc&per_page=100${includeExisting ? '' : '&since=' + encodeURIComponent(enabledAt)}`
      const items = await pages(endpoint)
      const byNumber = new Map()
      for (const raw of items) {
        const issue = normalizeIssue(raw)
        if (issue && !byNumber.has(issue.number)) byNumber.set(issue.number, issue)
      }
      return [...byNumber.values()]
    },
  }
}
