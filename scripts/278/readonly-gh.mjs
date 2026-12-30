#!/usr/bin/env node
// Zero-write read-only gh CLI shim for Ghost Hive #278 isolated read-only sessions.
// Reads exclusively from HIVE_278_RO_SNAPSHOT_PATH (read-only snapshot file).
// NEVER creates lock files, NEVER writes logs or state, NEVER proxies mutations.
import fs from 'node:fs'

const args = process.argv.slice(2)
const snapshotPath = process.env.HIVE_278_RO_SNAPSHOT_PATH
if (!snapshotPath) {
  process.stderr.write('readonly-gh: missing HIVE_278_RO_SNAPSHOT_PATH\n')
  process.exit(2)
}

function fail(msg, code = 2) {
  process.stderr.write('readonly-gh: ' + msg + '\n')
  process.exit(code)
}

function hasWriteFlags(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (/^(-[fF]|--(field|raw-field|input|body|body-file)(=|$))/.test(a)) return true
  }
  return false
}

function parseMethod(argv) {
  let method = 'GET'
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if ((a === '--method' || a === '-X') && i + 1 < argv.length) {
      method = String(argv[i + 1]).toUpperCase()
      i += 1
    } else if (a.startsWith('--method=')) {
      method = a.slice('--method='.length).toUpperCase()
    } else if (a.startsWith('-X') && a.length > 2) {
      method = a.slice(2).toUpperCase()
    }
  }
  return method
}

function flagValue(argv, name) {
  const prefix = name + '='
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name && i + 1 < argv.length) return argv[i + 1]
    if (argv[i].startsWith(prefix)) return argv[i].slice(prefix.length)
  }
  return null
}

function normalizeRepoArg(raw) {
  if (!raw) return null
  const cleaned = String(raw).trim().replace(/^https?:\/\//, '').replace(/^github\.com\//, '').replace(/\.git$/, '')
  return cleaned
}

if (hasWriteFlags(args)) fail('write flags are rejected in read-only gh shim')
const method = parseMethod(args)
if (method !== 'GET') fail('non-GET method rejected in read-only gh shim: ' + method)

let snap
try {
  snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'))
} catch (err) {
  fail('failed to read snapshot: ' + String(err?.message ?? err), 1)
}

const repoFull = String(snap?.repoFull ?? '')
const viewer = String(snap?.viewer ?? 'hive278-fixture')

function ensureIssueView(issue, comments) {
  const num = Number(issue.number)
  return {
    number: num,
    id: issue.id ?? ('I_' + num),
    title: issue.title ?? '',
    state: String(issue.state ?? 'OPEN').toUpperCase(),
    stateReason: issue.stateReason ?? null,
    labels: Array.isArray(issue.labels) ? issue.labels : [],
    body: issue.body ?? '',
    url: issue.url ?? ('https://github.com/' + repoFull + '/issues/' + num),
    createdAt: issue.createdAt ?? '2026-12-29T08:00:00Z',
    updatedAt: issue.updatedAt ?? '2026-12-29T08:00:00Z',
    closedAt: issue.closedAt ?? null,
    assignees: Array.isArray(issue.assignees) ? issue.assignees : [],
    comments: comments.map((c) => ({
      id: c.id,
      url: c.html_url ?? c.url ?? null,
      body: c.body ?? '',
      author: c.user ?? { login: viewer },
      createdAt: c.created_at ?? c.createdAt ?? null,
    })),
  }
}

// gh issue view <N> [--repo <owner/repo>] [--json fields]
if (args[0] === 'issue' && args[1] === 'view') {
  const num = Number(args[2])
  if (!Number.isSafeInteger(num) || num <= 0) fail('invalid issue number: ' + String(args[2] ?? ''))
  const requestedRepo = normalizeRepoArg(flagValue(args, '--repo') ?? flagValue(args, '-R'))
  if (requestedRepo && repoFull && requestedRepo !== repoFull) {
    fail('repository mismatch in read-only snapshot: ' + requestedRepo, 1)
  }
  const issue = snap?.issues?.[String(num)]
  if (!issue) fail('issue not found in snapshot: ' + num, 1)
  const comments = Array.isArray(snap?.commentsByIssue?.[String(num)]) ? snap.commentsByIssue[String(num)] : []
  const full = ensureIssueView(issue, comments)
  const jsonFieldsRaw = flagValue(args, '--json')
  if (jsonFieldsRaw !== null) {
    const fields = jsonFieldsRaw.split(',').map((s) => s.trim()).filter(Boolean)
    const filtered = {}
    for (const f of fields) {
      if (f in full) filtered[f] = full[f]
    }
    process.stdout.write(JSON.stringify(filtered) + '\n')
  } else {
    process.stdout.write(JSON.stringify(full, null, 2) + '\n')
  }
  process.exit(0)
}

// gh api --method GET ...
if (args[0] === 'api') {
  if (args[1] === 'graphql') fail('graphql is rejected in read-only gh shim')
  let target = null
  for (let i = args.length - 1; i >= 1; i -= 1) {
    const a = args[i]
    if (a === 'user' || a.startsWith('repos/')) { target = a; break }
  }
  if (!target) fail('unsupported read-only gh api target: ' + args.join(' '))
  if (target === 'user') {
    const jq = flagValue(args, '--jq')
    process.stdout.write(jq === '.login' ? viewer + '\n' : JSON.stringify({ login: viewer }) + '\n')
    process.exit(0)
  }
  if (target === 'repos/' + repoFull) {
    const [owner, name] = repoFull.split('/')
    process.stdout.write(JSON.stringify({
      full_name: repoFull,
      name,
      owner: { login: owner },
      private: true,
      default_branch: 'main',
      permissions: { pull: true, push: false, admin: false },
    }) + '\n')
    process.exit(0)
  }
  const escapedRepo = repoFull.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const commentsMatch = target.match(new RegExp('^repos/' + escapedRepo + '/issues/(\\d+)/comments(?:\\?.*)?$'))
  if (commentsMatch) {
    const numStr = commentsMatch[1]
    if (!snap?.issues?.[numStr]) fail('issue not found in snapshot: ' + numStr, 1)
    const comments = Array.isArray(snap?.commentsByIssue?.[numStr]) ? snap.commentsByIssue[numStr] : []
    const payload = args.includes('--slurp') ? [comments] : comments
    process.stdout.write(JSON.stringify(payload) + '\n')
    process.exit(0)
  }
  const issueMatch = target.match(new RegExp('^repos/' + escapedRepo + '/issues/(\\d+)(?:\\?.*)?$'))
  if (issueMatch) {
    const numStr = issueMatch[1]
    const issue = snap?.issues?.[numStr]
    if (!issue) fail('issue not found in snapshot: ' + numStr, 1)
    const comments = Array.isArray(snap?.commentsByIssue?.[numStr]) ? snap.commentsByIssue[numStr] : []
    const view = ensureIssueView(issue, comments)
    process.stdout.write(JSON.stringify({
      ...view,
      state: String(view.state).toLowerCase(),
      html_url: view.url,
      comments: comments.length,
    }) + '\n')
    process.exit(0)
  }
  fail('unsupported read-only gh api endpoint: ' + target)
}

fail('unsupported command in read-only gh shim: ' + args.join(' '))
