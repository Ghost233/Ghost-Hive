#!/usr/bin/env node
// Recording fake gh CLI for Ghost Hive #249 / #277 isolated 4-seat participant host check.
// Uses an atomic file lock so concurrent participant gh calls never corrupt state or logs.
import fs from 'node:fs'
import crypto from 'node:crypto'

const statePath = process.env.GH_FIXTURE_STATE_PATH
const logPath = process.env.GH_FIXTURE_LOG_PATH
const lockPath = process.env.GH_FIXTURE_LOCK_PATH
if (!statePath || !logPath || !lockPath) {
  console.error('Missing GH_FIXTURE_* env vars')
  process.exit(2)
}

const args = process.argv.slice(2)
const sleepBuf = new Int32Array(new SharedArrayBuffer(4))
function sleepSync(ms) {
  Atomics.wait(sleepBuf, 0, 0, ms)
}

function withLock(fn) {
  const deadline = Date.now() + 15000
  let fd = null
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600)
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      if (Date.now() > deadline) throw new Error('fake-gh lock timeout')
      sleepSync(15)
    }
  }
  try {
    return fn()
  } finally {
    try { fs.closeSync(fd) } catch {}
    try { fs.rmSync(lockPath, { force: true }) } catch {}
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text ?? '')).digest('hex')
}

function parseMethodAndTarget(argv) {
  const mi = argv.indexOf('--method')
  const method = mi >= 0 ? String(argv[mi + 1] ?? '').toUpperCase() : (argv[0] === 'issue' && argv[1] === 'comment' ? 'POST' : 'GET')
  let target = null
  if (argv[0] === 'issue' && argv[1] === 'view') target = 'issue-view/' + String(argv[2] ?? '')
  else if (argv[0] === 'issue' && argv[1] === 'comment') target = 'issue-comment/' + String(argv[2] ?? '')
  else {
    for (let i = argv.length - 1; i >= 0; i -= 1) {
      const a = argv[i]
      if (a === 'user' || a.startsWith('repos/')) { target = a; break }
    }
  }
  return { method, target }
}

function appendLog(entry) {
  fs.appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n')
}

function run() {
  return withLock(() => {
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    const seq = (st.callSeq ?? 0) + 1
    st.callSeq = seq
    const { method, target } = parseMethodAndTarget(args)
    const viewer = st.viewer ?? 'fixture'
    const repoFull = st.repoFull ?? 'acme/repo'

    const finish = (exitCode, stdout, stderr, extra = {}) => {
      fs.writeFileSync(statePath, JSON.stringify(st))
      appendLog({ seq, method, target, argv: args.map(a => a.includes('/tmp/') ? '<tmp-file>' : a), exitCode, ...extra })
      if (stdout) process.stdout.write(stdout)
      if (stderr) process.stderr.write(stderr)
      process.exitCode = exitCode
    }

    if (st.offline) {
      finish(1, '', 'connect ECONNREFUSED\n', { offline: true })
      return
    }

    // gh api --method GET --hostname github.com user --jq .login
    if (args[0] === 'api' && method === 'GET' && target === 'user') {
      finish(0, viewer + '\n', '')
      return
    }

    // gh issue view <N> ...
    if (args[0] === 'issue' && args[1] === 'view') {
      const num = Number(args[2])
      const issue = st.issues?.[String(num)]
      if (!issue) {
        finish(1, '', 'issue not found: ' + args[2] + '\n', { unexpected: true })
        return
      }
      const comments = st.commentsByIssue?.[String(num)] ?? []
      finish(0, JSON.stringify({
        number: num,
        title: issue.title,
        state: issue.state ?? 'OPEN',
        labels: issue.labels ?? [],
        body: issue.body ?? '',
        comments: [],
        url: 'https://github.com/' + repoFull + '/issues/' + num,
        updatedAt: issue.updatedAt ?? '2026-12-29T08:00:00Z',
        author: { login: viewer },
      }) + '\n', '', { issueNumber: num, commentCount: comments.length })
      return
    }

    // gh api --method GET repos/acme/repo
    if (args[0] === 'api' && method === 'GET' && target === 'repos/' + repoFull) {
      finish(0, JSON.stringify({
        full_name: repoFull,
        archived: false,
        has_issues: true,
        permissions: { pull: true, push: true, admin: false },
      }) + '\n', '')
      return
    }

    // gh api --method GET repos/acme/repo/issues/<N>
    const issueMatch = args[0] === 'api' && method === 'GET' && target
      ? target.match(new RegExp('^repos/' + repoFull.replace('/', '\\/') + '/issues/(\\d+)$'))
      : null
    if (issueMatch) {
      const numStr = issueMatch[1]
      const num = Number(numStr)
      const issue = st.issues?.[numStr]
      if (!issue) {
        finish(1, '', 'issue not found: ' + numStr + '\n', { unexpected: true })
        return
      }
      const comments = st.commentsByIssue?.[numStr] ?? []
      finish(0, JSON.stringify({
        number: num,
        html_url: 'https://github.com/' + repoFull + '/issues/' + num,
        state: issue.state ?? 'open',
        title: issue.title,
        locked: false,
        comments: comments.length,
        assignees: [],
        state_reason: null,
      }) + '\n', '', { issueNumber: num, commentCount: comments.length })
      return
    }

    // gh api --method GET --paginate --slurp repos/acme/repo/issues/<N>/comments?per_page=100
    const commentsMatch = args[0] === 'api' && method === 'GET' && target
      ? target.match(new RegExp('^repos/' + repoFull.replace('/', '\\/') + '/issues/(\\d+)/comments'))
      : null
    if (commentsMatch) {
      const numStr = commentsMatch[1]
      const comments = st.commentsByIssue?.[numStr] ?? []
      const payload = args.includes('--slurp') ? [comments] : comments
      finish(0, JSON.stringify(payload) + '\n', '', { issueNumber: Number(numStr), commentCount: comments.length })
      return
    }

    // gh issue comment <N> --repo ... --body-file <file>
    if (args[0] === 'issue' && args[1] === 'comment') {
      const numStr = String(args[2] ?? '')
      const bi = args.indexOf('--body-file')
      if (bi < 0 || !args[bi + 1]) {
        finish(2, '', 'missing --body-file\n', { unexpected: true })
        return
      }
      const body = fs.readFileSync(args[bi + 1], 'utf8')
      const id = st.nextCommentId++
      const url = 'https://github.com/' + repoFull + '/issues/' + numStr + '#issuecomment-' + id
      const createdAt = new Date().toISOString()
      const item = { id, html_url: url, body, user: { login: viewer }, created_at: createdAt }
      st.commentsByIssue[numStr] = [...(st.commentsByIssue[numStr] ?? []), item]
      finish(0, url + '\n', '', {
        issueNumber: Number(numStr),
        commentId: id,
        bodyDigest: sha256(body),
        bodyLength: body.length,
        isPlanComment: body.includes('ghost-hive-plan') || body.includes('执行计划'),
      })
      return
    }

    // gh api --method PATCH --input <file> repos/acme/repo/issues/comments/<id>
    const patchMatch = args[0] === 'api' && method === 'PATCH' && target
      ? target.match(new RegExp('^repos/' + repoFull.replace('/', '\\/') + '/issues/comments/(\\d+)$'))
      : null
    if (patchMatch) {
      const id = Number(patchMatch[1])
      const ii = args.indexOf('--input')
      if (ii < 0 || !args[ii + 1]) {
        finish(2, '', 'missing --input\n', { unexpected: true })
        return
      }
      const payload = JSON.parse(fs.readFileSync(args[ii + 1], 'utf8'))
      const body = String(payload?.body ?? '')
      let updated = null
      let matchedIssue = null
      for (const [numStr, list] of Object.entries(st.commentsByIssue ?? {})) {
        const idx = list.findIndex(c => Number(c.id) === id)
        if (idx >= 0) {
          list[idx] = { ...list[idx], body, updated_at: new Date().toISOString() }
          updated = list[idx]
          matchedIssue = Number(numStr)
          break
        }
      }
      if (!updated) {
        finish(1, '', 'comment not found: ' + id + '\n', { commentId: id, unexpected: true })
        return
      }
      finish(0, JSON.stringify(updated) + '\n', '', {
        issueNumber: matchedIssue,
        commentId: id,
        bodyDigest: sha256(body),
        bodyLength: body.length,
      })
      return
    }

    finish(2, '', 'Unexpected fixture gh action: ' + args.join(' ') + '\n', { unexpected: true })
  })
}

run()
