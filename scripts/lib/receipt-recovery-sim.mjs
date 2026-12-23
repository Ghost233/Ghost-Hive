// Strict simulated GitHub REST service backed by REAL local bare git repositories.
// Used for local repos (B untouched control, C continue repo, and A in loopback mode).
// Only repos explicitly registered via registerRepo are served; unknown repos return 404.
// Simulated PR merges create REAL two-parent merge commits in the bare repository and
// advance refs/heads/<base> via compare-and-swap update-ref. Reads come from the store
// and git refs; writes are counted so tests can prove zero writes on unauthorized repos.
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'

function git(bareDir, args) {
  return execFileSync('git', ['-C', bareDir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Sim Bot', GIT_AUTHOR_EMAIL: 'sim@example.test', GIT_COMMITTER_NAME: 'Sim Bot', GIT_COMMITTER_EMAIL: 'sim@example.test' },
  }).trim()
}

export function createSimGithubService({ stateFile, login = 'hive-sim-user', token = crypto.randomBytes(24).toString('hex') }) {
  const store = { nextEventId: 100001, repos: {} }
  function persist() { fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 }); fs.writeFileSync(stateFile, JSON.stringify(store, null, 2) + '\n') }
  const keyOf = (owner, repo) => String(owner).toLowerCase() + '/' + String(repo).toLowerCase()
  function registerRepo({ owner, repo, bareDir, targetBranch, htmlBaseUrl }) {
    const key = keyOf(owner, repo)
    if (!store.repos[key]) {
      store.repos[key] = {
        owner, repo, bareDir, targetBranch,
        htmlBaseUrl: htmlBaseUrl || ('https://sim.github.test/' + owner + '/' + repo),
        login,
        prs: {}, issues: {},
        counters: { mergePutCalls: 0, mergeSucceeded: 0, issueClosePatchCalls: 0, issueCloseTransitions: 0 },
        writes: [],
      }
      persist()
    }
    return store.repos[key]
  }
  function getRepo(owner, repo) { return store.repos[keyOf(owner, repo)] ?? null }
  function setPrHead({ owner, repo, number, headSha }) {
    const r = getRepo(owner, repo)
    if (!r || !r.prs[number]) throw new Error('sim PR not found for setPrHead')
    r.prs[number].head.sha = headSha
    persist()
  }
  function seedIssue({ owner, repo, number, title }) {
    const r = getRepo(owner, repo)
    if (!r) throw new Error('sim repo not registered: ' + owner + '/' + repo)
    r.issues[number] = { number, title, state: 'open', closed_at: null, html_url: r.htmlBaseUrl + '/issues/' + number, events: [] }
    persist()
    return r.issues[number]
  }
  function seedPr({ owner, repo, number, title, baseRefName, headRefName, headSha }) {
    const r = getRepo(owner, repo)
    if (!r) throw new Error('sim repo not registered: ' + owner + '/' + repo)
    r.prs[number] = {
      number, title, state: 'open', merged: false, mergeable: true, merge_commit_sha: null,
      base: { ref: baseRefName, repo: { full_name: r.owner + '/' + r.repo } },
      head: { ref: headRefName, sha: headSha, repo: { full_name: r.owner + '/' + r.repo } },
      html_url: r.htmlBaseUrl + '/pull/' + number,
    }
    persist()
    return r.prs[number]
  }

  function handle({ method, apiPath, body = null, fields = {}, slurp = false }) {
    if (apiPath === 'user' && method === 'GET') return { code: 0, json: { login } }
    const mRepo = /^repos\/([^/]+)\/([^/]+)\/(.+)$/.exec(apiPath)
    if (!mRepo) return { code: 404, message: 'unexpected sim path: ' + apiPath }
    const [, owner, repo, sub] = mRepo
    const r = getRepo(owner, repo)
    if (!r) return { code: 404, message: 'sim repo not registered: ' + owner + '/' + repo }
    let m
    if (method === 'GET' && (m = /^branches\/([^/]+)\/protection$/.exec(sub))) {
      return { code: 0, json: { required_status_checks: { strict: false, contexts: [] } } }
    }
    if (method === 'GET' && (m = /^rules\/branches\/(.+)$/.exec(sub))) {
      return { code: 0, json: slurp ? [[]] : [] }
    }
    if (method === 'GET' && /^commits\/[0-9a-f]+\/check-runs$/.test(sub)) {
      return { code: 0, json: { total_count: 0, check_runs: [] } }
    }
    if ((m = /^pulls\/(\d+)$/.exec(sub)) && method === 'GET') {
      const pr = r.prs[Number(m[1])]
      if (!pr) return { code: 404, message: 'PR not found' }
      return { code: 0, json: pr }
    }
    if ((m = /^pulls\/(\d+)\/merge$/.exec(sub)) && method === 'PUT') {
      r.counters.mergePutCalls += 1
      const pr = r.prs[Number(m[1])]
      const requestedSha = body?.sha ?? fields.sha ?? null
      if (!pr || pr.merged || pr.state !== 'open' || (requestedSha && requestedSha !== pr.head.sha)) {
        r.writes.push({ type: 'merge-rejected', pr: Number(m[1]), requestedSha, at: new Date().toISOString() })
        persist()
        return { code: 409, message: 'Conflict: PR not mergeable or sha mismatch (sim)' }
      }
      const baseRef = pr.base.ref
      const baseTip = git(r.bareDir, ['rev-parse', 'refs/heads/' + baseRef])
      const mergeTreeOut = git(r.bareDir, ['merge-tree', '--write-tree', baseTip, pr.head.sha])
      const treeSha = mergeTreeOut.split('\n')[0].trim()
      const mergeSha = git(r.bareDir, ['commit-tree', treeSha, '-p', baseTip, '-p', pr.head.sha, '-m', 'merge PR #' + pr.number])
      git(r.bareDir, ['update-ref', 'refs/heads/' + baseRef, mergeSha, baseTip])
      pr.state = 'closed'; pr.merged = true; pr.merge_commit_sha = mergeSha
      r.counters.mergeSucceeded += 1
      r.writes.push({ type: 'merge', pr: pr.number, baseRef, baseTip, candidateSha: pr.head.sha, mergeCommit: mergeSha, at: new Date().toISOString() })
      persist()
      return { code: 0, json: { sha: mergeSha, merged: true, message: 'Pull Request successfully merged (sim on real bare git)' } }
    }
    if ((m = /^issues\/(\d+)$/.exec(sub)) && method === 'GET') {
      const issue = r.issues[Number(m[1])]
      if (!issue) return { code: 404, message: 'issue not found' }
      return { code: 0, json: issue }
    }
    if ((m = /^issues\/(\d+)\/events$/.exec(sub)) && method === 'GET') {
      const issue = r.issues[Number(m[1])]
      if (!issue) return { code: 404, message: 'issue not found' }
      return { code: 0, json: slurp ? [issue.events] : issue.events }
    }
    if ((m = /^issues\/(\d+)$/.exec(sub)) && method === 'PATCH') {
      r.counters.issueClosePatchCalls += 1
      const issue = r.issues[Number(m[1])]
      if (!issue) { persist(); return { code: 404, message: 'issue not found' } }
      const wantState = body?.state ?? fields.state
      if (wantState !== 'closed') { persist(); return { code: 422, message: 'sim only supports state=closed' } }
      if (issue.state !== 'closed') {
        const closedAt = new Date().toISOString()
        issue.state = 'closed'; issue.closed_at = closedAt
        issue.events.push({ id: store.nextEventId++, event: 'closed', actor: { login: r.login }, created_at: closedAt })
        r.counters.issueCloseTransitions += 1
        r.writes.push({ type: 'close-issue', issue: issue.number, closedAt, at: closedAt })
      }
      persist()
      return { code: 0, json: issue }
    }
    return { code: 404, message: 'sim endpoint not implemented: ' + method + ' ' + sub }
  }

  let server = null
  async function start() {
    server = http.createServer(async (req, res) => {
      try {
        if (req.method === 'GET' && req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return }
        if (req.headers['x-hive-sim-token'] !== token) { res.writeHead(401); res.end('{}'); return }
        if (req.method !== 'POST' || req.url !== '/gh') { res.writeHead(404); res.end('{}'); return }
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        const result = handle(payload)
        let out
        if (result.code === 0) {
          out = JSON.stringify(result.json)
          if (payload.jq === '.login') out = String(result.json?.login ?? '')
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: result.code, stdout: result.code === 0 ? out + '\n' : '', stderr: result.code === 0 ? '' : 'gh: HTTP ' + result.code + ' ' + (result.message ?? '') + '\n' }))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 2, stdout: '', stderr: 'sim internal error: ' + String(error?.stderr ?? error?.message ?? error) }))
      }
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    return { port: server.address().port, url: 'http://127.0.0.1:' + server.address().port }
  }
  async function stop() { if (server) { server.closeAllConnections?.(); await Promise.race([new Promise(resolve => server.close(resolve)), new Promise(r => setTimeout(r, 2000))]); server = null } }
  return { store, token, registerRepo, getRepo, seedIssue, seedPr, setPrHead, handle, start, stop }
}
