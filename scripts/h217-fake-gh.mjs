#!/usr/bin/env node
// #217 controllable local GitHub CLI (gh) fixture.
// - Pure local JSON store + append-only audit log + optional local bare git repos.
// - Zero network access, zero real credentials, zero real GitHub writes.
// - Enforces registered GH_CONFIG_DIR profiles when HIVE_H217_GH_PROFILES is set.
// - Refuses any host other than github.com and any repository outside fixture-org/*.
// - Enforces required CI check pass before allowing pull-request merge.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const ALLOWED_HOST = 'github.com'
const ALLOWED_OWNER = 'fixture-org'
const FALLBACK_ACTOR = process.env.HIVE_H217_GH_ACTOR || 'hive-bot-fixture'

function readJson(filePath, fallback) {
  if (!filePath || !fs.existsSync(filePath)) return fallback
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, filePath)
}

function appendLog(logPath, entry) {
  if (!logPath) return
  fs.mkdirSync(path.dirname(logPath), { recursive: true })
  fs.appendFileSync(logPath, JSON.stringify(entry) + '\n')
}

function parseRepoSlug(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const parts = raw.trim().replace(/^\/+|\/+$/g, '').split('/')
  if (parts.length === 2) {
    return { host: ALLOWED_HOST, owner: parts[0], repo: parts[1] }
  }
  if (parts.length === 3) {
    return { host: parts[0].toLowerCase(), owner: parts[1], repo: parts[2] }
  }
  return null
}

function parseFlagMap(tokens) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === '--repo' || token === '-R' || token === '--json' || token === '--jq' || token === '-q' || token === '--hostname') {
      flags[token] = String(tokens[++i] ?? '')
    } else if (token.startsWith('--repo=')) {
      flags['--repo'] = token.slice('--repo='.length)
    } else if (token.startsWith('--json=')) {
      flags['--json'] = token.slice('--json='.length)
    } else if (token.startsWith('--jq=')) {
      flags['--jq'] = token.slice('--jq='.length)
    } else if (token.startsWith('--hostname=')) {
      flags['--hostname'] = token.slice('--hostname='.length)
    } else if (!token.startsWith('-')) {
      positionals.push(token)
    }
  }
  return {
    positionals,
    repo: flags['--repo'] ?? flags['-R'] ?? null,
    json: flags['--json'] ?? null,
    jq: flags['--jq'] ?? flags['-q'] ?? null,
    hostname: flags['--hostname'] ?? null,
  }
}

// The CLI processes share a JSON ledger. Serialize the whole read/modify/write,
// including the audit sequence, or a concurrent GET can undo a POST.
function lockStore(file) {
  const lock = file + '.lock'
  const until = Date.now() + 5000
  const wait = new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    try { fs.mkdirSync(lock); break } catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= until) throw error
      Atomics.wait(wait, 0, 0, 10)
    }
  }
  process.once('exit', () => fs.rmdirSync(lock))
}

function readInput(root, file, comment = false) {
  const target = fs.realpathSync(file)
  const relative = path.relative(root, target)
  const allowed = comment ? /^tmp\/ghost-hive-work-record-[a-zA-Z0-9]+\/comment\.md$/
    : /^tmp\/ghost-hive-(?:exec-pr(?:-update)?|merge|settle-close)-[a-zA-Z0-9]+\/payload\.json$/
  if (!allowed.test(relative)) throw Error('invalid fixture input path')
  const stat = fs.statSync(target)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw Error('invalid fixture payload')
  return fs.readFileSync(target, 'utf8')
}

function readPayload(root, file) {
  const value = JSON.parse(readInput(root, file))
  if (!value || Array.isArray(value) || typeof value !== 'object') throw Error('invalid fixture JSON')
  return value
}

function localRepo(root, bareMap, slug) {
  if (!/^fixture-org\/(coord|repo-a|repo-b)$/.test(slug)) throw Error('unknown fixture repo')
  const bare = fs.realpathSync(bareMap[slug])
  if (bare !== path.join(root, 'bare', slug.split('/')[1] + '.git')) throw Error('invalid bare mapping')
  const git = (...args) => execFileSync('git', ['--git-dir=' + bare, '-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Fixture Merge', '-c', 'user.email=merge@local.invalid', ...args], {
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'file' },
    stdio: 'pipe', encoding: 'utf8', timeout: 5000,
  }).trim()
  const branch = ref => {
    if (typeof ref !== 'string' || !ref || ref.startsWith('-')) throw Error('invalid branch')
    git('check-ref-format', 'refs/heads/' + ref)
    const sha = git('rev-parse', '--verify', 'refs/heads/' + ref + '^{commit}')
    return { ref, sha, repo: { full_name: slug } }
  }
  return { git, branch }
}

function parseFields(tokens, root) {
  const fields = {}
  let method = null
  let jq = null
  let hostname = null
  let pathArg = ''
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === '--input') {
      const payload = readPayload(root, tokens[++i])
      for (const key of ['title', 'body', 'head', 'base', 'state', 'sha', 'merge_method']) {
        if (Object.hasOwn(payload, key)) fields[key] = payload[key]
      }
    } else if (token === '-X' || token === '--method') {
      method = String(tokens[++i] ?? '').toUpperCase()
    } else if (token === '--hostname') {
      hostname = String(tokens[++i] ?? '').toLowerCase()
    } else if (token.startsWith('--hostname=')) {
      hostname = token.slice('--hostname='.length).toLowerCase()
    } else if (token === '-f' || token === '--raw-field' || token === '-F' || token === '--field') {
      const raw = String(tokens[++i] ?? '')
      const eq = raw.indexOf('=')
      if (eq > 0) {
        const key = raw.slice(0, eq)
        const val = raw.slice(eq + 1)
        fields[key] = token === '-F' || token === '--field'
          ? (val === 'true' ? true : val === 'false' ? false : /^-?\d+$/.test(val) ? Number(val) : val)
          : val
      }
    } else if (token === '--jq' || token === '-q') {
      jq = String(tokens[++i] ?? '')
    } else if (token === '-H' || token === '--header') {
      i += 1
    } else if (token === '--paginate' || token === '--slurp') {
      // no value
    } else if (!token.startsWith('-') && !pathArg) {
      pathArg = token
    }
  }
  return { pathArg, method: method || (Object.keys(fields).length > 0 ? 'POST' : 'GET'), fields, jq, hostname }
}

function toGraphqlIssue(fullRepo, issue) {
  const [owner, repo] = fullRepo.split('/')
  const number = Number(issue.number)
  const upperState = String(issue.state ?? 'open').toUpperCase() === 'CLOSED' ? 'CLOSED' : 'OPEN'
  const labels = Array.isArray(issue.labels)
    ? issue.labels.map(item => (typeof item === 'string' ? { name: item } : item)).filter(Boolean)
    : []
  const normalizeConn = raw => {
    if (raw && Array.isArray(raw.nodes)) {
      return {
        totalCount: Number.isSafeInteger(raw.totalCount) ? raw.totalCount : raw.nodes.length,
        pageInfo: raw.pageInfo ?? { hasNextPage: false, endCursor: null },
        nodes: raw.nodes,
      }
    }
    return { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
  }
  return {
    number,
    title: String(issue.title ?? ''),
    body: String(issue.body ?? ''),
    state: upperState,
    stateReason: issue.stateReason ?? null,
    labels,
    url: `https://github.com/${owner}/${repo}/issues/${number}`,
    author: issue.author ?? issue.user ?? { login: 'hive-user-fixture' },
    createdAt: issue.createdAt ?? issue.created_at ?? '2026-12-26T00:00:00.000Z',
    updatedAt: issue.updatedAt ?? issue.updated_at ?? '2026-12-26T00:00:00.000Z',
    closedAt: issue.closedAt ?? issue.closed_at ?? null,
    subIssues: normalizeConn(issue.subIssues),
    parent: issue.parent ?? null,
    blockedBy: normalizeConn(issue.blockedBy),
    closedByPullRequestsReferences: normalizeConn(issue.closedByPullRequestsReferences),
  }
}

function toGraphqlPr(fullRepo, pr, store) {
  const [owner, repo] = fullRepo.split('/')
  const number = Number(pr.number)
  const state = pr.merged ? 'MERGED' : String(pr.state ?? 'open').toUpperCase() === 'CLOSED' ? 'CLOSED' : 'OPEN'
  const sha = pr.head?.sha ?? ''
  const runs = store.checkRuns[`${fullRepo}@${sha}`] || store.checkRuns[`${fullRepo}#${number}`] || []
  const statusCheckRollup = runs.map((r, idx) => ({
    __typename: 'CheckRun',
    name: String(r.name ?? `check-${idx + 1}`),
    status: String(r.status ?? 'completed').toUpperCase(),
    conclusion: r.conclusion ? String(r.conclusion).toUpperCase() : null,
    databaseId: Number.isSafeInteger(r.databaseId) ? r.databaseId : idx + 1,
    attempt: Number.isSafeInteger(r.attempt) ? r.attempt : 1,
  }))
  return {
    number,
    state,
    mergedAt: pr.merged_at ?? pr.mergedAt ?? null,
    baseRefName: pr.base?.ref ?? 'dev',
    url: `https://github.com/${owner}/${repo}/pull/${number}`,
    headRefOid: sha,
    statusCheckRollup,
  }
}

function resolveProfileLogin() {
  const rawMap = process.env.HIVE_H217_GH_PROFILES
  const cfgDir = process.env.GH_CONFIG_DIR ? path.resolve(process.env.GH_CONFIG_DIR) : ''
  if (!rawMap) {
    return { enforced: false, ok: true, cfgDir, login: FALLBACK_ACTOR }
  }
  const profiles = JSON.parse(rawMap)
  if (!cfgDir) {
    return { enforced: true, ok: false, cfgDir: '', login: null }
  }
  for (const [login, dir] of Object.entries(profiles)) {
    if (path.resolve(dir) === cfgDir) {
      return { enforced: true, ok: true, cfgDir, login }
    }
  }
  return { enforced: true, ok: false, cfgDir, login: null }
}

// Only read pinned Git objects. Syntax checks use stdin and never load or run candidate code.
const sourceChecks = process.env.HIVE_H217_CHECKS === 'source'
const dependencyCheck = 'ci/upstream-normalize'
function requiredChecks(slug) {
  if (!sourceChecks) return ['ci/unit']
  return slug === 'fixture-org/repo-b' ? ['ci/source', dependencyCheck] : ['ci/source']
}
function refreshChecks(root, bareMap, store, slug, pr) {
  if (!sourceChecks || !pr?.head?.repo || pr.merged || pr.state !== 'open') return
  const { git, branch } = localRepo(root, bareMap, slug)
  const sha = pr.head.sha
  const key = `${slug}@${sha}`
  const checkModule = code => execFileSync(process.execPath, ['--input-type=module', '--check'], { input: code, stdio: 'pipe', timeout: 5000, env: {} })
  let reason = 'candidate-moved'
  try {
    if (branch(pr.head.ref).sha !== sha) throw Error('head changed')
    reason = 'invalid-source'
    git('diff', '--check', pr.base.sha, sha, '--')
    const modules = git('ls-tree', '-r', '--name-only', sha).split('\n').filter(file => file.endsWith('.mjs'))
    if (!modules.length || modules.length > 40) throw Error('expected fixture modules')
    for (const file of modules) checkModule(git('show', `${sha}:${file}`))
    reason = null
  } catch { /* keep the failed source check */ }
  store.checkHistory ??= {}
  const history = store.checkHistory[key] ??= []
  const observe = (name, failure, dependency = null) => {
    const prior = history.findLast(run => run.name === name && run.prNumber === pr.number)
    if (prior && prior.reason === failure && prior.dependency === dependency) return prior
    const run = { name, status: 'completed', conclusion: failure ? 'failure' : 'success', reason: failure, dependency,
      head_sha: sha, prNumber: pr.number, databaseId: pr.number, attempt: (prior?.attempt ?? 0) + 1, completed_at: new Date().toISOString() }
    history.push(run)
    return run
  }
  const runs = [observe('ci/source', reason)]
  if (requiredChecks(slug).includes(dependencyCheck)) {
    let dependency = null
    try {
      const upstream = 'fixture-org/repo-a'
      const repo = localRepo(root, bareMap, upstream)
      const sources = Object.values(store.prs).filter(p => p.head?.repo?.full_name === upstream && (p.merged || p.state === 'open'))
      for (const candidate of sources.reverse()) {
        const head = candidate.head
        try {
          if (repo.branch(head.ref).sha !== head.sha) continue
          const text = repo.git('show', `${head.sha}:normalize.mjs`)
          if (!text) continue
          checkModule(text)
          dependency = head.sha
          break
        } catch { /* unrelated or invalid upstream candidate */ }
      }
    } catch { /* an unavailable upstream is not a source syntax failure */ }
    runs.push(observe(dependencyCheck, dependency ? null : 'normalize-unavailable', dependency))
  }
  store.checkRuns[key] = runs
}

function main() {
  const argv = process.argv.slice(2)
  const storePath = process.env.HIVE_H217_GH_STORE
  const logPath = process.env.HIVE_H217_GH_LOG
  const bareMap = process.env.HIVE_H217_BARE_MAP ? JSON.parse(process.env.HIVE_H217_BARE_MAP) : {}
  const hasAmbientToken = Boolean(
    process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN,
  )
  const profile = resolveProfileLogin()
  const effectiveActor = profile.login || FALLBACK_ACTOR

  if (!storePath) {
    process.stderr.write('h217-fake-gh: HIVE_H217_GH_STORE is required\n')
    process.exit(2)
  }

  const root = path.dirname(fs.realpathSync(storePath))
  if (path.basename(storePath) !== 'gh-store.json' || fs.lstatSync(storePath).isSymbolicLink()) throw Error('invalid fixture store')
  lockStore(storePath)
  const store = readJson(storePath, { nextId: 1000, issues: {}, comments: {}, prs: {}, checkRuns: {}, branches: {}, rules: {}, events: [] })
  const logSeq = (store.events?.length ?? 0) + 1
  const finish = (decision, exitCode, payload, { method = 'CLI', apiPath = argv.join(' '), status = exitCode === 0 ? 200 : 400 } = {}) => {
    const entry = {
      seq: logSeq,
      at: new Date().toISOString(),
      actor: effectiveActor,
      profileLogin: profile.login,
      ghConfigDir: profile.cfgDir || null,
      hasAmbientToken,
      target: 'local-fixture',
      method,
      path: apiPath,
      status,
      exitCode,
      decision,
    }
    store.events = Array.isArray(store.events) ? store.events : []
    store.events.push(entry)
    writeJsonAtomic(storePath, store)
    appendLog(logPath, entry)
    if (exitCode !== 0) {
      process.stderr.write((typeof payload === 'string' ? payload : JSON.stringify(payload)) + '\n')
      process.exit(exitCode)
    }
    if (argv.includes('--slurp')) payload = [payload]
    fs.writeFileSync(1, typeof payload === 'string' ? payload : JSON.stringify(payload))
    process.exit(0)
  }

  if (argv.includes('--show-token')) {
    finish('refused-token-flag', 2, 'h217-fake-gh: --show-token is forbidden', { apiPath: argv[0] ?? '' })
  }

  if (argv[0] === 'auth' && argv[1] === 'status') {
    if (!profile.ok) {
      finish('refused-unregistered-profile', 4, 'h217-fake-gh: missing or unregistered GH_CONFIG_DIR profile', { apiPath: 'auth status', status: 401 })
    }
    finish('auth-status-synthetic', 0, `Logged in to github.com as ${effectiveActor} (synthetic local fixture)\n`, { apiPath: 'auth status' })
  }

  // gh issue view <number> --repo <host/owner/repo> --json <fields>
  if (argv[0] === 'issue' && argv[1] === 'view') {
    const parsedArgs = parseFlagMap(argv.slice(2))
    const slug = parseRepoSlug(parsedArgs.repo)
    if (!slug || slug.host !== ALLOWED_HOST) {
      finish('refused-non-fixture-host', 3, `h217-fake-gh: refused non-fixture host ${parsedArgs.repo ?? ''}`, { method: 'ISSUE_VIEW', apiPath: `issue view ${parsedArgs.repo ?? ''}`, status: 403 })
    }
    if (slug.owner !== ALLOWED_OWNER) {
      finish('refused-non-fixture-repo', 3, `h217-fake-gh: refused non-fixture repository ${slug.owner}/${slug.repo}`, { method: 'ISSUE_VIEW', apiPath: `issue view ${slug.owner}/${slug.repo}#${parsedArgs.positionals[0] ?? ''}`, status: 403 })
    }
    if (!profile.ok) {
      finish('refused-unregistered-profile', 4, 'h217-fake-gh: missing or unregistered GH_CONFIG_DIR profile', { method: 'ISSUE_VIEW', apiPath: `issue view ${slug.owner}/${slug.repo}#${parsedArgs.positionals[0] ?? ''}`, status: 401 })
    }
    const num = Number(parsedArgs.positionals[0])
    const fullRepo = `${slug.owner}/${slug.repo}`
    const issue = store.issues[`${fullRepo}#${num}`]
    if (!issue) {
      finish('issue-not-found', 1, { message: 'Not Found' }, { method: 'ISSUE_VIEW', apiPath: `${fullRepo}#${num}`, status: 404 })
    }
    finish('issue-view', 0, toGraphqlIssue(fullRepo, issue), { method: 'ISSUE_VIEW', apiPath: `${fullRepo}#${num}` })
  }

  // gh pr view <number> --repo <host/owner/repo> --json <fields>
  if (argv[0] === 'pr' && argv[1] === 'view') {
    const parsedArgs = parseFlagMap(argv.slice(2))
    const slug = parseRepoSlug(parsedArgs.repo)
    if (!slug || slug.host !== ALLOWED_HOST) {
      finish('refused-non-fixture-host', 3, `h217-fake-gh: refused non-fixture host ${parsedArgs.repo ?? ''}`, { method: 'PR_VIEW', apiPath: `pr view ${parsedArgs.repo ?? ''}`, status: 403 })
    }
    if (slug.owner !== ALLOWED_OWNER) {
      finish('refused-non-fixture-repo', 3, `h217-fake-gh: refused non-fixture repository ${slug.owner}/${slug.repo}`, { method: 'PR_VIEW', apiPath: `pr view ${slug.owner}/${slug.repo}#${parsedArgs.positionals[0] ?? ''}`, status: 403 })
    }
    if (!profile.ok) {
      finish('refused-unregistered-profile', 4, 'h217-fake-gh: missing or unregistered GH_CONFIG_DIR profile', { method: 'PR_VIEW', apiPath: `pr view ${slug.owner}/${slug.repo}#${parsedArgs.positionals[0] ?? ''}`, status: 401 })
    }
    const num = Number(parsedArgs.positionals[0])
    const fullRepo = `${slug.owner}/${slug.repo}`
    const pr = store.prs[`${fullRepo}#${num}`]
    if (!pr) {
      finish('pr-not-found', 1, { message: 'Not Found' }, { method: 'PR_VIEW', apiPath: `${fullRepo}#${num}`, status: 404 })
    }
    refreshChecks(root, bareMap, store, fullRepo, pr)
    finish('pr-view', 0, toGraphqlPr(fullRepo, pr, store), { method: 'PR_VIEW', apiPath: `${fullRepo}#${num}` })
  }

  const commentCli = argv[0] === 'issue' && argv[1] === 'comment'
  let bodyFile
  if (commentCli) {
    const slug = parseRepoSlug(parseFlagMap(argv.slice(2)).repo)
    const flag = argv.indexOf('--body-file')
    if (slug?.host !== ALLOWED_HOST || slug.owner !== ALLOWED_OWNER || !/^\d+$/.test(argv[2]) || flag < 0) {
      finish('invalid-comment', 2, 'Invalid fixture comment', { apiPath: 'issue comment' })
    }
    bodyFile = argv[flag + 1]
    argv.splice(0, argv.length, 'api', '-X', 'POST', `repos/${slug.owner}/${slug.repo}/issues/${argv[2]}/comments`)
  }
  if (argv[0] !== 'api') {
    finish('refused-unsupported-command', 2, `h217-fake-gh: unsupported command: ${argv.join(' ')}`)
  }

  let parsed
  try { parsed = parseFields(argv.slice(1), root) } catch { finish('invalid-payload', 2, 'Invalid local fixture input', { apiPath: 'input' }) }
  const { pathArg, method, fields, jq, hostname } = parsed
  if (hostname && hostname !== ALLOWED_HOST) {
    finish('refused-non-fixture-host', 3, `h217-fake-gh: refused non-fixture host ${hostname}`, { method, apiPath: `${hostname}:${pathArg}`, status: 403 })
  }
  if (pathArg === 'user' || pathArg === '/user') {
    if (!profile.ok) {
      finish('refused-unregistered-profile', 4, 'h217-fake-gh: missing or unregistered GH_CONFIG_DIR profile', { method, apiPath: 'user', status: 401 })
    }
    const out = jq === '.login' ? `${effectiveActor}\n` : { login: effectiveActor, id: 1, type: 'Bot' }
    finish('get-user-synthetic', 0, out, { method, apiPath: 'user' })
  }

  const [normalizedPath, query] = pathArg.replace(/^\/+/, '').split('?')
  const params = new URLSearchParams(query)
  const match = /^repos\/([^/]+)\/([^/]+)(?:\/(issues|pulls|branches|rules\/branches|commits)(?:\/(.+))?)?$/.exec(normalizedPath)
  if (!match) {
    finish('refused-unsupported-path', 2, `h217-fake-gh: unsupported REST path: ${pathArg}`, { method, apiPath: normalizedPath })
  }

  const [, owner, repo, kind, sub = ''] = match
  if (owner !== ALLOWED_OWNER) {
    finish('refused-non-fixture-repo', 3, `h217-fake-gh: refused non-fixture repository ${owner}/${repo}`, { method, apiPath: normalizedPath, status: 403 })
  }
  if (!profile.ok) {
    finish('refused-unregistered-profile', 4, 'h217-fake-gh: missing or unregistered GH_CONFIG_DIR profile', { method, apiPath: normalizedPath, status: 401 })
  }
  const fullRepo = `${owner}/${repo}`

  let local
  try { local = localRepo(root, bareMap, fullRepo) } catch {
    finish('invalid-bare', 3, 'Unmapped fixture repo', { method, apiPath: normalizedPath, status: 403 })
  }
  if (!kind && method === 'GET') {
    finish('get-repository', 0, { full_name: fullRepo, archived: false, has_issues: true,
      permissions: { pull: true, push: true, admin: false } }, { method, apiPath: normalizedPath })
  }
  // issues & comments
  if (kind === 'issues') {
    const eventMatch = /^(\d+)\/events$/.exec(sub)
    if (method === 'GET' && eventMatch) {
      const key = `${fullRepo}#${eventMatch[1]}`
      if (!store.issues[key]) finish('issue-not-found', 1, 'Not found', { method, apiPath: normalizedPath, status: 404 })
      finish('list-events', 0, store.issueEvents?.[key] ?? [], { method, apiPath: normalizedPath })
    }
    const byId = /^comments\/(\d+)$/.exec(sub)
    if (byId && method === 'GET') {
      const comment = Object.entries(store.comments).filter(([key]) => key.startsWith(fullRepo + '#'))
        .flatMap(([, rows]) => rows).find(row => row.id === Number(byId[1]))
      finish('get-comment', comment ? 0 : 1, comment ?? 'Not found', { method, apiPath: normalizedPath, status: comment ? 200 : 404 })
    }
    const commentMatch = /^(\d+)\/comments$/.exec(sub)
    if (commentMatch) {
      const issueKey = `${fullRepo}#${commentMatch[1]}`
      if (!store.issues[issueKey] && !store.prs[issueKey]) finish('issue-not-found', 1, 'Not found', { method, apiPath: normalizedPath, status: 404 })
      if (commentCli) {
        try { fields.body = readInput(root, bodyFile, true) } catch { finish('invalid-comment-file', 2, 'Invalid fixture comment path', { method, apiPath: normalizedPath }) }
      }
      store.comments[issueKey] = store.comments[issueKey] || []
      if (method === 'GET') {
        finish('list-comments', 0, store.comments[issueKey], { method, apiPath: normalizedPath })
      }
      if (method === 'POST') {
        const id = store.nextId++
        const comment = {
          id,
          body: String(fields.body ?? ''),
          user: { login: effectiveActor },
          created_at: new Date().toISOString(),
          html_url: `https://github.com/${fullRepo}/issues/${commentMatch[1]}#issuecomment-${id}`,
        }
        store.comments[issueKey].push(comment)
        finish('create-comment', 0, commentCli ? comment.html_url + '\n' : comment, { method, apiPath: normalizedPath, status: 201 })
      }
    }

    const issueMatch = /^(\d+)$/.exec(sub)
    if (issueMatch) {
      const num = Number(issueMatch[1])
      const issueKey = `${fullRepo}#${num}`
      const issue = store.issues[issueKey]
      if (!issue) {
        finish('issue-not-found', 1, { message: 'Not Found' }, { method, apiPath: normalizedPath, status: 404 })
      }
      if (method === 'GET') {
        finish('get-issue', 0, { ...issue, locked: issue.locked ?? false, comments: store.comments[issueKey]?.length ?? 0 }, { method, apiPath: normalizedPath })
      }
      if (method === 'PATCH') {
        if (fields.state !== undefined && fields.state !== issue.state) {
          if (!['open', 'closed'].includes(fields.state)) finish('invalid-state', 1, 'Invalid state', { method, apiPath: normalizedPath, status: 422 })
          const at = new Date().toISOString()
          const closing = fields.state === 'closed'
          issue.state = fields.state
          issue.closed_at = closing ? at : null
          store.issueEvents ??= {}
          store.issueEvents[issueKey] ??= []
          store.issueEvents[issueKey].push({ id: store.nextId++, event: closing ? 'closed' : 'reopened', actor: { login: effectiveActor }, created_at: at })
        }
        if (fields.title !== undefined) issue.title = fields.title
        if (fields.body !== undefined) issue.body = fields.body
        issue.updated_at = new Date().toISOString()
        store.issues[issueKey] = issue
        finish('update-issue', 0, issue, { method, apiPath: normalizedPath })
      }
    }

    if (sub === '' && method === 'GET') {
      const items = Object.entries(store.issues)
        .filter(([k]) => k.startsWith(`${fullRepo}#`))
        .map(([, v]) => v)
      finish('list-issues', 0, items, { method, apiPath: normalizedPath })
    }
  }

  // pulls & merge protection
  if (kind === 'pulls') {
    const comments = /^(\d+)\/(comments|reviews)$/.exec(sub)
    if (comments && method === 'GET') {
      const pr = store.prs[`${fullRepo}#${comments[1]}`]
      if (!pr) finish('pr-not-found', 1, 'Not found', { method, apiPath: normalizedPath, status: 404 })
      if (comments[2] === 'reviews') finish('list-reviews', 0, pr.reviews ?? [], { method, apiPath: normalizedPath })
      finish('list-review-comments', 0, pr.reviewComments ?? [], { method, apiPath: normalizedPath })
    }
    const mergeMatch = /^(\d+)\/merge$/.exec(sub)
    if (mergeMatch && method === 'PUT') {
      const prKey = `${fullRepo}#${mergeMatch[1]}`
      const pr = store.prs[prKey]
      if (!pr) finish('pr-not-found', 1, { message: 'Pull request not found' }, { method, apiPath: normalizedPath, status: 404 })

      refreshChecks(root, bareMap, store, fullRepo, pr)
      const checkKey = `${fullRepo}@${pr.head?.sha ?? ''}`
      const checks = store.checkRuns[checkKey] || []
      const failing = checks.filter(c => c.status !== 'completed' || c.conclusion !== 'success')
      if (checks.length > 0 && failing.length > 0) {
        finish('blocked-ci-failure', 1, {
          message: 'Required status check has not succeeded',
          failing: failing.map(c => ({ name: c.name, status: c.status, conclusion: c.conclusion })),
        }, { method, apiPath: normalizedPath, status: 405 })
      }

      if (fields.sha && pr.head?.sha && fields.sha !== pr.head.sha) {
        finish('blocked-sha-mismatch', 1, { message: 'Head branch was modified' }, { method, apiPath: normalizedPath, status: 409 })
      }

      const rules = store.rules[`${fullRepo}@${pr.base.ref}`] ?? []
      const protectedBase = store.branches[`${fullRepo}@${pr.base.ref}`]?.protected === true
      if (rules.some(rule => rule.type !== 'required_status_checks' || Object.keys(rule).length !== 1) || ((sourceChecks || protectedBase || rules.length) && !requiredChecks(fullRepo).every(name => checks.some(run => run.name === name)))) {
        finish('blocked-protection', 1, 'Missing check or unsupported rule', { method, apiPath: normalizedPath, status: 405 })
      }
      if (pr.merged || pr.state !== 'open' || fields.merge_method !== 'merge' || fields.sha !== pr.head.sha || repo === 'coord') {
        finish('blocked-merge', 1, 'Invalid merge request', { method, apiPath: normalizedPath, status: 409 })
      }
      let mergedCommit
      try {
        const { git, branch } = local
        const head = branch(pr.head.ref)
        const base = branch(pr.base.ref)
        if (head.sha !== fields.sha || base.sha !== pr.base.sha || head.sha === base.sha) throw Error('stale refs')
        const tree = git('merge-tree', '--write-tree', base.sha, head.sha)
        mergedCommit = git('commit-tree', tree, '-p', base.sha, '-p', head.sha, '-m', `Merge fixture PR #${pr.number}`)
        git('update-ref', `refs/heads/${base.ref}`, mergedCommit, base.sha)
        pr.parents = [base.sha, head.sha]
      } catch {
        finish('merge-conflict', 1, '409 Conflict or stale fixture ref', { method, apiPath: normalizedPath, status: 409 })
      }
      pr.merged = true
      pr.state = 'closed'
      pr.merged_at = new Date().toISOString()
      pr.merge_commit_sha = mergedCommit
      // A successful local merge advances the shared base of sibling PRs.
      // Keep their reviewed heads fixed and still verify both refs at merge.
      for (const sibling of Object.values(store.prs)) {
        if (sibling.state !== 'open' || sibling.base?.repo?.full_name !== fullRepo
          || sibling.base.ref !== pr.base.ref || sibling.base.sha !== pr.base.sha) continue
        sibling.base.sha = mergedCommit
        try {
          local.git('merge-tree', '--write-tree', mergedCommit, sibling.head.sha)
          sibling.mergeable = local.branch(sibling.head.ref).sha === sibling.head.sha
        } catch { sibling.mergeable = false }
      }
      store.prs[prKey] = pr
      finish('merge-pr', 0, { merged: true, sha: pr.merge_commit_sha, message: 'Pull Request successfully merged' }, { method, apiPath: normalizedPath })
    }

    const prMatch = /^(\d+)$/.exec(sub)
    if (prMatch) {
      const prKey = `${fullRepo}#${prMatch[1]}`
      const pr = store.prs[prKey]
      if (!pr) finish('pr-not-found', 1, { message: 'Not Found' }, { method, apiPath: normalizedPath, status: 404 })
      if (method === 'GET') finish('get-pr', 0, pr, { method, apiPath: normalizedPath })
      if (method === 'PATCH' && !pr.merged) {
        for (const key of ['title', 'body', 'state']) if (fields[key] !== undefined) pr[key] = fields[key]
        finish('update-pr', 0, pr, { method, apiPath: normalizedPath })
      }
    }

    if (sub === '' && method === 'POST') {
      const num = store.nextId++
      const prKey = `${fullRepo}#${num}`
      let head, base, mergeable
      try {
        head = local.branch(String(fields.head ?? '').replace(/^fixture-org:/, ''))
        base = local.branch(fields.base)
        if (head.ref === base.ref) throw Error('same branch')
      } catch { finish('invalid-pr-refs', 1, 'Invalid PR refs', { method, apiPath: normalizedPath, status: 422 }) }
      try { local.git('merge-tree', '--write-tree', base.sha, head.sha); mergeable = true } catch { mergeable = false }
      const pr = {
        number: num,
        title: String(fields.title ?? ''),
        body: String(fields.body ?? ''),
        state: 'open',
        merged: false,
        head, base, mergeable,
        html_url: `https://github.com/${fullRepo}/pull/${num}`,
        user: { login: effectiveActor },
      }
      store.prs[prKey] = pr
      refreshChecks(root, bareMap, store, fullRepo, pr)
      finish('create-pr', 0, pr, { method, apiPath: normalizedPath, status: 201 })
    }

    if (sub === '' && method === 'GET') {
      const items = Object.entries(store.prs)
        .filter(([k]) => k.startsWith(`${fullRepo}#`))
        .map(([, v]) => v)
      const state = params.get('state') ?? fields.state ?? 'open'
      const head = params.get('head') ?? fields.head
      const base = params.get('base') ?? fields.base
      const matches = items.filter(pr => (state === 'all' || pr.state === state) && (!base || base === pr.base.ref)
        && (!head || head === pr.head.ref || head === owner + ':' + pr.head.ref))
      finish('list-prs', 0, matches, { method, apiPath: normalizedPath })
    }
  }

  // commits check-runs & status
  if (kind === 'commits') {
    const crMatch = /^([^/]+)\/(check-runs|status)$/.exec(sub)
    if (crMatch && method === 'GET') {
      const [, ref, subKind] = crMatch
      const pr = Object.values(store.prs).find(p => p.head?.repo?.full_name === fullRepo && p.head.sha === ref && p.state === 'open')
      if (pr) refreshChecks(root, bareMap, store, fullRepo, pr)
      const runs = store.checkRuns[`${fullRepo}@${ref}`] || []
      if (subKind === 'check-runs') {
        finish('get-check-runs', 0, { total_count: runs.length, check_runs: runs }, { method, apiPath: normalizedPath })
      }
      const state = runs.length === 0
        ? 'pending'
        : runs.some(r => r.conclusion === 'failure' || r.conclusion === 'timed_out')
          ? 'failure'
          : runs.every(r => r.status === 'completed' && r.conclusion === 'success')
            ? 'success'
            : 'pending'
      finish('get-commit-status', 0, { state, statuses: runs }, { method, apiPath: normalizedPath })
    }
  }

  if (kind === 'branches' && method === 'GET') {
    const ref = decodeURIComponent(sub.replace(/\/protection$/, ''))
    const metadata = store.branches[`${fullRepo}@${ref}`]
    let branch
    try { branch = { name: ref, commit: { sha: local.branch(ref).sha }, protected: metadata?.protected === true } } catch { /* unknown ref */ }
    if (branch?.protected && sub.endsWith('/protection')) {
      finish('get-protection', 0, { required_status_checks: { strict: false, contexts: requiredChecks(fullRepo) } }, { method, apiPath: normalizedPath })
    }
    if (sub.endsWith('/protection')) branch = null
    if (!branch) finish('branch-not-found', 1, { message: 'Branch not found' }, { method, apiPath: normalizedPath, status: 404 })
    finish('get-branch', 0, branch, { method, apiPath: normalizedPath })
  }

  if (kind === 'rules/branches' && method === 'GET') {
    const rules = store.rules[`${fullRepo}@${decodeURIComponent(sub)}`] || []
    finish('get-branch-rules', 0, rules, { method, apiPath: normalizedPath })
  }

  finish('refused-unsupported-method-or-path', 2, `h217-fake-gh: unsupported ${method} ${normalizedPath}`, { method, apiPath: normalizedPath })
}

main()
