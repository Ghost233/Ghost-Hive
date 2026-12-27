#!/usr/bin/env node
// Synthetic loopback gh for the protected serial merge end-to-end check.
// Implements ONLY the official REST shapes the production adapters use:
//   gh api --method GET  --hostname github.com user [--jq .login]
//   gh api --method GET  --hostname github.com repos/<o>/<r>/pulls[/<n>] [--paginate --slurp] [-f ...]
//   gh api --method POST --hostname github.com repos/<o>/<r>/pulls --input <payload>
//   gh api --method POST --hostname github.com repos/<o>/<r>/pulls/<n>/merge --input <payload>
//   gh api --method GET  --hostname github.com repos/<o>/<r>/branches/<b>/protection
//   gh api --method GET  --hostname github.com repos/<o>/<r>/commits/<sha>/check-runs
// It validates argv (explicit --method, bound --hostname, no implicit POST), records every
// call to HIVE_FAKE_GH_LOG, persists PRs in HIVE_FAKE_GH_STORE, resolves refs from the bare
// remote at HIVE_FAKE_GH_BARE and performs REAL merges there via
// git merge-tree --write-tree + commit-tree + update-ref. Modes via HIVE_FAKE_GH_MODE:
//   ok | auth-mismatch | protection-approval | protection-unreadable | check-fail | checks-unreadable
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'

const argv = process.argv.slice(2)
const logPath = process.env.HIVE_FAKE_GH_LOG
const storePath = process.env.HIVE_FAKE_GH_STORE
const bare = process.env.HIVE_FAKE_GH_BARE
const mode = process.env.HIVE_FAKE_GH_MODE || 'ok'
const store = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, 'utf8')) : { prs: [] }
const save = () => fs.writeFileSync(storePath, JSON.stringify(store, null, 2))
// Parallel repositories merge concurrently in separate gh invocations; guard the
// read-modify-write of the shared PR store with a spin lock so one repository's
// landed-merge flag is never lost to a sibling's concurrent save.
const lockPath = storePath + '.lock'
function withStoreLock(fn) {
  const started = Date.now()
  for (;;) {
    try { fs.mkdirSync(lockPath); break } catch { /* contended */ }
    if (Date.now() - started > 10_000) fail('fake gh: store lock timeout')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
  }
  try { return fn() } finally { fs.rmdirSync(lockPath) }
}
const log = entry => fs.appendFileSync(logPath, JSON.stringify(entry) + '\n')
const fail = (message, code = 2) => { process.stderr.write(message + '\n'); process.exit(code) }

// #216 isolated work-record receipt path: support gh issue comment + REST comments/repo reads.
if (argv[0] === 'issue' && argv[1] === 'comment') {
  if (mode === 'comment-fail') { process.stderr.write('gh: comment endpoint unavailable (isolated fault)\n'); process.exit(1) }
  const issueNumber = Number(argv[2]);
  const repoIdx = argv.indexOf('--repo');
  const bodyIdx = argv.indexOf('--body-file');
  const repoFull = repoIdx >= 0 ? argv[repoIdx + 1] : '';
  const bodyFile = bodyIdx >= 0 ? argv[bodyIdx + 1] : '';
  const parts = repoFull.split('/');
  const issueStorePath = process.env.HIVE_FAKE_GH_ISSUE_STORE;
  if (!Number.isSafeInteger(issueNumber) || parts.length !== 3 || parts[0] !== 'github.com' || !bodyFile || !issueStorePath) fail('fake gh: invalid issue comment invocation: ' + argv.join(' '));
  const body = fs.readFileSync(bodyFile, 'utf8');
  const lock = issueStorePath + '.lock';
  const started = Date.now();
  for (;;) { try { fs.mkdirSync(lock); break } catch { if (Date.now() - started > 10_000) fail('fake gh: comment lock timeout'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5) } }
  let id, url;
  try {
    const doc = JSON.parse(fs.readFileSync(issueStorePath, 'utf8'));
    if (!doc.nextCommentId) doc.nextCommentId = 900000;
    const issue = doc.issues.find(item => item.number === issueNumber && item.repo === parts[2]);
    if (!issue) fail('fake gh: comment issue not found');
    if (!Array.isArray(issue.comments)) issue.comments = [];
    id = doc.nextCommentId++;
    const now = new Date().toISOString();
    url = 'https://github.com/' + parts[1] + '/' + parts[2] + '/issues/' + issueNumber + '#issuecomment-' + id;
    issue.comments.push({ id, body, user: { login: 'alice' }, html_url: url, created_at: now, updated_at: now });
    fs.writeFileSync(issueStorePath, JSON.stringify(doc, null, 2));
  } finally { try { fs.rmdirSync(lock) } catch {} }
  log({ api: 'issue-comment', repo: parts[2], number: issueNumber, id });
  process.stdout.write(url + '\n');
  process.exit(0);
}

function gitBare(args, allowFail = false) {
  try {
    return execFileSync('git', ['-C', bare, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (error) {
    if (allowFail) return null
    fail('fake gh: bare git failed: ' + args.join(' ') + ' :: ' + String(error.stderr ?? error.message).slice(0, 300))
  }
}

if (argv[0] !== 'api') fail('fake gh: only gh api REST paths are supported, got: ' + argv.join(' '))
const tokens = argv.slice(1)
const jqIndex = tokens.indexOf('--jq')
const jq = jqIndex >= 0 ? tokens[jqIndex + 1] : null
const rest = jqIndex >= 0 ? tokens.filter((_, index) => index !== jqIndex && index !== jqIndex + 1) : tokens

const pathIndexEarly = rest.findIndex(token => /^repos\//.test(token))
const flagTokens = pathIndexEarly >= 0 ? rest.filter((_, index) => index !== pathIndexEarly) : rest
let method = null
let hostname = null
let inputFile = null
let slurp = false
let paginate = false
const fields = {}
for (let i = 0; i < flagTokens.length; i += 1) {
  const flag = flagTokens[i]
  if (flag === '--input') inputFile = flagTokens[++i]
  else if (flag === '--method') method = flagTokens[++i]
  else if (flag === '--hostname') hostname = flagTokens[++i]
  else if (flag === '--slurp') slurp = true
  else if (flag === '--paginate' || flag === '--paginate=true') paginate = true
  else if (flag === '-f' || flag === '--raw-field') {
    const pair = flagTokens[++i] || ''
    const eq = pair.indexOf('=')
    if (eq <= 0) fail('fake gh: malformed -f: ' + pair)
    fields[pair.slice(0, eq)] = pair.slice(eq + 1)
  } else if (flag === 'user') {
    // the authenticated-user endpoint token; handled after flag parsing
  } else fail('fake gh: unsupported flag: ' + flag)
}
if (!method) fail('fake gh: implicit method inference is not accepted here; pass --method explicitly (gh api turns -f fields into an implicit POST)')
if (hostname !== 'github.com') fail('fake gh: --hostname must name the bound host, got: ' + hostname)

const pathIndex = rest.findIndex(token => /^repos\//.test(token))

// auth: gh api --method GET --hostname github.com user --jq .login
if (pathIndex < 0 && rest.includes('user')) {
  if (method !== 'GET' || inputFile || Object.keys(fields).length > 0) fail('fake gh: user endpoint is a plain read-only GET')
  const login = mode === 'auth-mismatch' ? 'mallory' : 'alice'
  log({ api: 'user', method, login, mode })
  if (jq === '.login') process.stdout.write(login + '\n')
  else process.stdout.write(JSON.stringify({ login }))
  process.exit(0)
}

if (pathIndex < 0) fail('fake gh: unsupported api invocation: ' + argv.join(' '))
const pathArg = rest[pathIndex].split('?')[0]
// Work-record receipt read: repository capability metadata.
if (/^repos\/[^/]+\/[^/]+$/.test(pathArg)) {
  if (method !== 'GET' || inputFile || Object.keys(fields).length > 0) fail('fake gh: repository metadata is a plain GET')
  const seg = pathArg.split('/')
  log({ api: 'repo-view', repo: seg[2], mode })
  process.stdout.write(JSON.stringify({ full_name: seg[1] + '/' + seg[2], archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } }))
  process.exit(0)
}
const match = /^repos\/([^/]+)\/([^/]+)\/(pulls(?:\/(\d+)(?:\/merge)?)?|branches\/([^/]+)\/protection|commits\/([0-9a-f]+)\/check-runs|rules\/branches\/([^/]+)|issues\/(\d+)(?:\/(events|comments))?)$/.exec(pathArg)
if (!match) fail('fake gh: unsupported REST path: ' + pathArg)
const baseOwner = match[1]
const baseRepo = match[2]
const prNumber = match[4] ? Number(match[4]) : null
const mergePath = /\/merge$/.test(pathArg)
const protectBranch = match[5] || null
const checkSha = match[6] || null
const rulesBranch = match[7] || null
const issueNumber = match[8] ? Number(match[8]) : null
const issueEventsPath = issueNumber !== null && /\/events$/.test(pathArg)
const issueCommentsPath = issueNumber !== null && /\/comments$/.test(pathArg)

if (rulesBranch) {
  if (method !== 'GET' || !paginate || !slurp || inputFile) fail('fake gh: active branch rules require paginated GET with slurp')
  const rules = mode === 'active-ruleset' ? [{ type: 'required_signatures', ruleset_id: 101 }] : []
  log({ api: 'branch-rules', branch: rulesBranch, count: rules.length, mode })
  process.stdout.write(JSON.stringify([rules]))
  process.exit(0)
}

const headShaOf = ref => gitBare(['rev-parse', '--verify', 'refs/heads/' + ref], true)
const restShape = pr => ({
  number: pr.number,
  html_url: pr.url,
  state: pr.state || 'open',
  merged: Boolean(pr.merged),
  merge_commit_sha: pr.mergeCommitSha || null,
  mergeable: pr.mergeable === undefined ? true : pr.mergeable,
  title: pr.title,
  base: { ref: pr.base, repo: { full_name: baseOwner + '/' + baseRepo } },
  head: { ref: pr.headRef, sha: headShaOf(pr.headRef), repo: { full_name: pr.headOwner + '/' + baseRepo } },
  body: pr.body === undefined ? null : pr.body,
})

// issues (T33c settle): gh api --method GET|PATCH repos/<o>/<r>/issues/<n>[ /events]
// Issue state carries a REAL event stream with stable incrementing ids (Q29 attribution
// watermark); PATCH close appends exactly one 'closed' event for the acting login.
if (issueNumber !== null) {
  const issueStorePath = process.env.HIVE_FAKE_GH_ISSUE_STORE
  if (!issueStorePath) fail('fake gh: HIVE_FAKE_GH_ISSUE_STORE is required for issue endpoints')
  const mainRef = String(process.env.HIVE_FAKE_GH_MAIN_REF || '')
  const isMainRefIssue = number => mainRef === ('github.com/' + baseOwner + '/' + baseRepo + '#' + number)
  const loadIssueDoc = () => {
    const doc = JSON.parse(fs.readFileSync(issueStorePath, 'utf8'))
    if (!doc.nextEventId) doc.nextEventId = 1
    for (const issue of doc.issues) { if (!Array.isArray(issue.events)) issue.events = []; if (!Array.isArray(issue.comments)) issue.comments = [] }
    return doc
  }
  const restIssue = issue => ({
    number: issue.number,
    html_url: 'https://github.com/' + baseOwner + '/' + baseRepo + '/issues/' + issue.number,
    state: issue.state,
    closed_at: issue.closedAt || null,
    locked: false,
    comments: Array.isArray(issue.comments) ? issue.comments.length : 0,
    title: issue.title || 'issue',
    // per-issue flag set by the check script to prove the adapter rejects PR-typed numbers
    ...(issue.isPullRequest ? { pull_request: { url: 'https://github.com/' + baseOwner + '/' + baseRepo + '/pull/' + issue.number } } : {}),
  })
  if (method === 'GET' && issueCommentsPath) {
    if (inputFile || Object.keys(fields).some(key => key !== 'per_page') || !paginate || !slurp) fail('fake gh: issue comments require paginated GET with slurp')
    const issue = loadIssueDoc().issues.find(item => item.number === issueNumber && item.repo === baseRepo)
    if (!issue) { process.stderr.write('gh: Not Found (HTTP 404)\n'); process.exit(1) }
    const comments = issue.comments ?? []
    log({ api: 'issue-comments', repo: baseRepo, number: issueNumber, count: comments.length, mode })
    process.stdout.write(JSON.stringify([comments]))
    process.exit(0)
  }
  if (method === 'GET' && !issueEventsPath) {
    if (inputFile || Object.keys(fields).length > 0) fail('fake gh: issue view requires an explicit GET without body or fields')
    const issue = loadIssueDoc().issues.find(item => item.number === issueNumber && item.repo === baseRepo)
    if (!issue) { process.stderr.write('gh: Not Found (HTTP 404)\n'); process.exit(1) }
    log({ api: 'issue-view', repo: baseRepo, number: issueNumber, state: issue.state, mode })
    process.stdout.write(JSON.stringify(restIssue(issue)))
    process.exit(0)
  }
  if (method === 'GET' && issueEventsPath) {
    if (inputFile || Object.keys(fields).some(key => key !== 'per_page')) fail('fake gh: issue events allow only the per_page field on an explicit GET without body')
    if (!paginate || !slurp) fail('fake gh: issue events require --paginate --slurp so later pages cannot hide the close/reopen')
    if (mode === 'issue-events-fail') { process.stderr.write('gh: Internal Server Error (HTTP 500)\n'); process.exit(1) }
    const issue = loadIssueDoc().issues.find(item => item.number === issueNumber && item.repo === baseRepo)
    if (!issue) { process.stderr.write('gh: Not Found (HTTP 404)\n'); process.exit(1) }
    // issue-events-fail-after-close: the write already landed (closed event exists) but the
    // event stream is momentarily unreadable — pre-write reads still succeed.
    if (mode === 'issue-events-fail-after-close' && issue.events.some(event => event.event === 'closed')) {
      process.stderr.write('gh: Internal Server Error (HTTP 500)\n')
      process.exit(1)
    }
    const shaped = issue.events.map(event => ({
      id: event.id,
      event: event.event,
      actor: { login: event.actor },
      created_at: event.at,
    }))
    // Paginate with a small page size so multi-page streams are the norm, not the exception.
    const pages = []
    for (let i = 0; i < shaped.length; i += 2) pages.push(shaped.slice(i, i + 2))
    if (pages.length === 0) pages.push([])
    if (mode === 'issue-events-corrupt') { process.stdout.write(JSON.stringify({ not: 'pages' })); process.exit(0) }
    // issue-events-hole: drop the oldest page, simulating a truncated paginated response —
    // the module detects this because its pre-write watermark event vanished from history.
    if (mode === 'issue-events-hole' && pages.length > 1) pages.shift()
    log({ api: 'issue-events', repo: baseRepo, number: issueNumber, pages: pages.length, events: shaped.length, mode })
    process.stdout.write(JSON.stringify(pages))
    process.exit(0)
  }
  if (method === 'PATCH') {
    // The single issue write this fixture allows: closing one pinned sub-issue. The main
    // issue is structurally unreachable here — any close attempt against it fails loudly.
    if (isMainRefIssue(issueNumber)) fail('fake gh: REFUSING to touch the main issue ' + mainRef + ' (main issue stays open)')
    if (!inputFile || Object.keys(fields).length > 0) fail('fake gh: issue close requires an explicit PATCH --input')
    let payload
    try { payload = JSON.parse(fs.readFileSync(inputFile, 'utf8')) } catch { fail('fake gh: unreadable --input payload') }
    const keys = Object.keys(payload).sort().join(',')
    if (keys !== 'state' || payload.state !== 'closed') fail('fake gh: unexpected issue payload keys: ' + keys + ' (only state=closed is exercised)')
    if (mode === 'close-fail') { process.stderr.write('gh: Internal Server Error (HTTP 500)\n'); process.exit(1) }
    withStoreLock(() => {
      const doc = loadIssueDoc()
      const target = doc.issues.find(item => item.number === issueNumber && item.repo === baseRepo)
      if (!target) { process.stderr.write('gh: Not Found (HTTP 404)\n'); process.exit(1) }
      target.state = 'closed'
      target.closedAt = new Date().toISOString()
      // close-by-other: simulate an operator with a different login behind the same CLI.
      const actor = mode === 'close-by-other' ? 'mallory' : 'alice'
      target.events.push({ id: doc.nextEventId++, event: 'closed', actor, at: target.closedAt })
      doc.nextEventId = doc.nextEventId
      fs.writeFileSync(issueStorePath, JSON.stringify(doc, null, 2))
    })
    const closed = loadIssueDoc().issues.find(item => item.number === issueNumber && item.repo === baseRepo)
    log({ api: 'issue-close', repo: baseRepo, number: issueNumber, state: closed.state, mode })
    // close-land-no-reply: the close really landed (issue store above) but the reply is lost,
    // simulating a process that died on the wire. Recovery must settle read-only with the
    // issue read-back AND the attributable event, and never send a second close.
    if (mode === 'close-land-no-reply') process.exit(124)
    process.stdout.write(JSON.stringify(restIssue(closed)))
    process.exit(0)
  }
  fail('fake gh: issue endpoint only supports explicit GET or PATCH, got method: ' + method)
}

// check-runs: gh api --method GET repos/<o>/<r>/commits/<sha>/check-runs
if (checkSha) {
  if (method !== 'GET' || inputFile || Object.keys(fields).length > 0) fail('fake gh: check-runs requires an explicit GET without body or fields')
  if (mode === 'checks-unreadable') { process.stderr.write('gh: Internal Server Error (HTTP 500)\n'); process.exit(1) }
  const conclusion = mode === 'check-fail' ? 'failure' : 'success'
  log({ api: 'check-runs', sha: checkSha, conclusion, mode })
  process.stdout.write(JSON.stringify({ total_count: 1, check_runs: [{ name: 'unit-tests', conclusion }] }))
  process.exit(0)
}

// branch protection: gh api --method GET repos/<o>/<r>/branches/<b>/protection
if (protectBranch) {
  if (method !== 'GET' || inputFile || Object.keys(fields).length > 0) fail('fake gh: protection requires an explicit GET without body or fields')
  if (mode === 'protection-unreadable') { process.stderr.write('gh: Internal Server Error (HTTP 500)\n'); process.exit(1) }
  // A 404 does NOT prove the branch is unprotected; the module treats it as an evidence gap.
  if (mode === 'protection-404' || protectBranch === 'main' || protectBranch === 'dev') { process.stderr.write('gh: Not Found (HTTP 404)\n'); process.exit(1) }
  const body = {
    required_status_checks: { contexts: ['unit-tests'], strict: mode === 'protection-strict' ? true : false },
    required_pull_request_reviews: mode === 'protection-approval' ? { dismissal_restrictions: {} } : null,
    required_signatures: mode === 'protection-unknown-rule' ? { enabled: true } : null,
    required_linear_history: false,
    required_conversation_resolution: false,
    enforce_admins: false,
    restrictions: null,
  }
  log({ api: 'protection', branch: protectBranch, requiresApproval: Boolean(body.required_pull_request_reviews), mode })
  process.stdout.write(JSON.stringify(body))
  process.exit(0)
}

// merge: gh api --method POST repos/<o>/<r>/pulls/<n>/merge --input <payload>
if (prNumber !== null && mergePath) {
  // GitHub documents PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge; the strict fixture
  // rejects the previously used POST outright.
  if (method !== 'PUT' || !inputFile || Object.keys(fields).length > 0) fail('fake gh: pull merge requires an explicit PUT --input (POST is rejected: the official REST method is PUT)')
  let payload
  try { payload = JSON.parse(fs.readFileSync(inputFile, 'utf8')) } catch { fail('fake gh: unreadable --input payload') }
  const keys = Object.keys(payload).sort().join(',')
  if (keys !== 'merge_method,sha') fail('fake gh: unexpected merge payload keys: ' + keys)
  if (payload.merge_method !== 'merge') fail('fake gh: only merge_method=merge is exercised here')
  const pr = store.prs.find(item => item.number === prNumber)
  if (!pr) { process.stderr.write('gh: Not Found (HTTP 404)\n'); process.exit(1) }
  const headSha = headShaOf(pr.headRef)
  if (headSha !== payload.sha) { process.stderr.write('gh: Conflict (HTTP 409): head sha moved\n'); process.exit(1) }
  const baseTip = gitBare(['rev-parse', 'refs/heads/' + pr.base])
  let mergeSha = null
  try {
    const out = execFileSync('git', ['-C', bare, 'merge-tree', '--write-tree', baseTip, payload.sha], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const tree = out.trim().split(/\s+/)[0]
    if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error('unexpected merge-tree output: ' + out.slice(0, 120))
    mergeSha = execFileSync('git', ['-C', bare, '-c', 'user.name=Hive Fixture', '-c', 'user.email=hive@example.test', 'commit-tree', tree, '-p', baseTip, '-p', payload.sha, '-m', 'Merge pull request #' + prNumber], { encoding: 'utf8' }).trim()
  } catch (error) {
    process.stderr.write('gh: Conflict (HTTP 409): ' + String(error.stderr ?? error.message).slice(0, 200) + '\n')
    process.exit(1)
  }
  gitBare(['update-ref', 'refs/heads/' + pr.base, mergeSha])
  withStoreLock(() => {
    const fresh = JSON.parse(fs.readFileSync(storePath, 'utf8'))
    const landed = fresh.prs.find(item => item.number === prNumber)
    if (landed) { landed.merged = true; landed.mergeCommitSha = mergeSha }
    fs.writeFileSync(storePath, JSON.stringify(fresh, null, 2))
  })
  log({ api: 'merge', number: prNumber, sha: payload.sha, mergeSha, base: pr.base, mode })
  // merge-land-no-reply: the merge really landed (ref + store above) but the reply is lost,
  // simulating a process that died on the wire. Recovery must settle read-only with parentage
  // proof and never send a second merge.
  if (mode === 'merge-land-no-reply') process.exit(124)
  process.stdout.write(JSON.stringify({ merged: true, sha: mergeSha }))
  process.exit(0)
}

// pull metadata update (T36 same-number body refresh): gh api --method PATCH repos/<o>/<r>/pulls/<n> --input <payload>
if (prNumber !== null && !issueNumber && method === 'PATCH' && inputFile) {
  if (Object.keys(fields).length > 0) fail('fake gh: pull update requires --input without fields')
  let payload
  try { payload = JSON.parse(fs.readFileSync(inputFile, 'utf8')) } catch { fail('fake gh: unreadable --input payload') }
  const keys = Object.keys(payload).sort().join(',')
  if (keys !== 'body' && keys !== 'title' && keys !== 'body,title') fail('fake gh: unexpected update payload keys: ' + keys)
  const pr = store.prs.find(item => item.number === prNumber)
  if (!pr) { process.stderr.write('gh: Not Found (HTTP 404)\n'); process.exit(1) }
  if (pr.merged) fail('fake gh: cannot update a merged pull')
  if (typeof payload.title === 'string') pr.title = payload.title
  if (typeof payload.body === 'string') pr.body = payload.body
  save()
  log({ api: 'update', number: prNumber, keys, mode })
  process.stdout.write(JSON.stringify(restShape(pr)))
  process.exit(0)
}

// pull view: gh api --method GET repos/<o>/<r>/pulls/<n>
if (prNumber !== null) {
  if (method !== 'GET' || inputFile || Object.keys(fields).length > 0) fail('fake gh: pull view requires an explicit GET without body or fields')
  const pr = store.prs.find(item => item.number === prNumber)
  if (!pr) { process.stderr.write('gh: Not Found (HTTP 404)\n'); process.exit(1) }
  if (!pr.merged) {
    const headSha = headShaOf(pr.headRef)
    const baseTip = gitBare(['rev-parse', 'refs/heads/' + pr.base])
    if (!headSha || !baseTip) {
      pr.mergeable = false
    } else {
      try {
        execFileSync('git', ['-C', bare, 'merge-tree', '--write-tree', baseTip, headSha], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
        pr.mergeable = true
      } catch {
        pr.mergeable = false
      }
    }
    // mergeable-null: the server has not finished computing mergeability; consumers must
    // treat it as pending verification, never as pass or conflict.
    if (mode === 'mergeable-null') pr.mergeable = null
  }
  log({ api: 'view', number: prNumber, merged: Boolean(pr.merged), mergeable: pr.mergeable, mode })
  process.stdout.write(JSON.stringify(restShape(pr)))
  process.exit(0)
}

// pull create (execution delivery from #40): gh api --method POST repos/<o>/<r>/pulls --input <payload>
if (inputFile) {
  if (method !== 'POST' || Object.keys(fields).length > 0) fail('fake gh: pull create requires an explicit POST --input')
  let payload
  try { payload = JSON.parse(fs.readFileSync(inputFile, 'utf8')) } catch { fail('fake gh: unreadable --input payload') }
  const keys = Object.keys(payload).sort().join(',')
  if (keys !== 'base,body,head,title') fail('fake gh: unexpected create payload keys: ' + keys)
  const headMatch = /^([^:]+):(.+)$/.exec(payload.head || '')
  if (!headMatch) fail('fake gh: head must be owner:branch')
  if (headMatch[1] !== baseOwner) fail('fake gh: cross-repository head would fork: ' + payload.head)
  const number = 1000 + store.prs.length
  const pr = {
    number,
    url: 'https://github.com/' + baseOwner + '/' + baseRepo + '/pull/' + number,
    title: payload.title,
    headOwner: headMatch[1],
    headRef: headMatch[2],
    base: payload.base,
    body: String(payload.body ?? ''),
    bodyLength: String(payload.body ?? '').length,
  }
  store.prs.push(pr)
  save()
  log({ api: 'create', number, head: payload.head, base: payload.base, mode })
  process.stdout.write(JSON.stringify(restShape(pr)))
  process.exit(0)
}

// filtered pulls listing (read-only recovery): explicit GET with --paginate --slurp
if (method !== 'GET') fail('fake gh: filtered pulls listing must be an explicit GET; an implicit POST here would write, not read')
if (!paginate || !slurp) fail('fake gh: pulls listing requires --paginate --slurp so pages can be verified')
const headFilter = fields.head || null
const baseFilter = fields.base || null
const matched = store.prs.filter(item => (!headFilter || item.headOwner + ':' + item.headRef === headFilter) && (!baseFilter || item.base === baseFilter))
const shaped = matched.map(restShape)
const pages = []
for (let i = 0; i < shaped.length; i += 1) pages.push(shaped.slice(i, i + 1))
log({ api: 'list', head: headFilter, base: baseFilter, matched: matched.length, mode })
process.stdout.write(JSON.stringify(pages))
process.exit(0)
