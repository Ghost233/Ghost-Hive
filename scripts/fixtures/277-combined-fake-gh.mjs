#!/usr/bin/env node
// Recording fake gh CLI for Ghost Hive #249 / #277 combined single-handoff host check.
// Supports atomic locking plus deterministic, one-shot fault injections configured via
// GH_FIXTURE_STATE_PATH.faults so receipt-lost writes and offline readbacks exercise
// the real plugin deduplication and recovery paths.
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
  let method = mi >= 0 ? String(argv[mi + 1] ?? '').toUpperCase() : 'GET'
  let target = null
  if (argv[0] === 'issue' && argv[1] === 'view') target = 'issue-view/' + String(argv[2] ?? '')
  else if (argv[0] === 'issue' && argv[1] === 'comment') { method = 'POST'; target = 'issue-comment/' + String(argv[2] ?? '') }
  else if (argv[0] === 'issue' && argv[1] === 'create') { method = 'POST'; target = 'issue-create' }
  else if (argv[0] === 'issue' && argv[1] === 'close') { method = 'POST'; target = 'issue-close/' + String(argv[2] ?? '') }
  else if (argv[0] === 'api' && argv[1] === 'graphql') { method = 'GRAPHQL'; target = 'graphql' }
  else {
    for (let i = argv.length - 1; i >= 0; i -= 1) {
      const a = argv[i]
      if (a === 'user' || a.startsWith('repos/')) { target = a; break }
    }
  }
  return { method, target }
}

function flagValue(argv, name) {
  const idx = argv.indexOf(name)
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null
}

function gqlField(argv, key) {
  const prefix = key + '='
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a.startsWith(prefix)) return a.slice(prefix.length)
    if ((a === '-f' || a === '-F') && i + 1 < argv.length && argv[i + 1].startsWith(prefix)) {
      return argv[i + 1].slice(prefix.length)
    }
  }
  return null
}

function ensureIssueDefaults(st, numStr, issue, repoFull) {
  const num = Number(numStr)
  issue.number ??= num
  issue.id ??= 'I_' + num
  issue.url ??= 'https://github.com/' + repoFull + '/issues/' + num
  issue.state ??= 'OPEN'
  issue.stateReason ??= null
  issue.labels ??= []
  issue.body ??= ''
  issue.createdAt ??= '2026-12-29T08:00:00Z'
  issue.updatedAt ??= '2026-12-29T08:00:00Z'
  issue.closedAt ??= null
  issue.subIssues ??= []
  issue.parent ??= null
  issue.blockedBy ??= []
  issue.blocking ??= []
  issue.assignees ??= []
  issue.closedByPullRequestsReferences ??= []
  return issue
}

function linkedRef(st, num, repoFull) {
  const iss = st.issues?.[String(num)]
  if (!iss) return null
  ensureIssueDefaults(st, String(num), iss, repoFull)
  return {
    number: iss.number,
    url: iss.url,
    title: iss.title,
    state: String(iss.state ?? 'OPEN').toUpperCase(),
    createdAt: iss.createdAt,
  }
}

function appendLog(entry) {
  fs.appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n')
}

function run() {
  return withLock(() => {
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    const seq = (st.callSeq ?? 0) + 1
    st.callSeq = seq
    st.faults ??= {}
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
      ensureIssueDefaults(st, String(num), issue, repoFull)
      const comments = st.commentsByIssue?.[String(num)] ?? []
      const subNodes = issue.subIssues.map(n => linkedRef(st, n, repoFull)).filter(Boolean)
      const blockedNodes = issue.blockedBy.map(n => linkedRef(st, n, repoFull)).filter(Boolean)
      finish(0, JSON.stringify({
        number: num,
        title: issue.title,
        state: String(issue.state ?? 'OPEN').toUpperCase(),
        stateReason: issue.stateReason ?? null,
        labels: issue.labels ?? [],
        body: issue.body ?? '',
        comments: [],
        url: issue.url,
        createdAt: issue.createdAt,
        updatedAt: issue.updatedAt ?? '2026-12-29T08:00:00Z',
        closedAt: issue.closedAt ?? null,
        author: { login: issue.author ?? viewer },
        subIssues: { totalCount: subNodes.length, nodes: subNodes, pageInfo: { hasNextPage: false, endCursor: null } },
        parent: issue.parent ? linkedRef(st, issue.parent, repoFull) : null,
        blockedBy: { totalCount: blockedNodes.length, nodes: blockedNodes, pageInfo: { hasNextPage: false, endCursor: null } },
        closedByPullRequestsReferences: issue.closedByPullRequestsReferences ?? [],
      }) + '\n', '', { issueNumber: num, commentCount: comments.length })
      return
    }

    // gh issue create --repo <owner/repo> --title <t> --body <b>|--body-file <f>
    if (args[0] === 'issue' && args[1] === 'create') {
      const existingNums = Object.keys(st.issues ?? {}).map(Number).filter(Number.isFinite)
      const num = Number.isInteger(st.nextIssueNumber) ? st.nextIssueNumber : (Math.max(12, ...existingNums) + 1)
      st.nextIssueNumber = num + 1
      const title = flagValue(args, '--title') ?? ''
      const bodyFile = flagValue(args, '--body-file')
      const body = bodyFile ? fs.readFileSync(bodyFile, 'utf8') : (flagValue(args, '--body') ?? '')
      const url = 'https://github.com/' + repoFull + '/issues/' + num
      const nowIso = new Date().toISOString()
      st.issues ??= {}
      st.issues[String(num)] = {
        id: 'I_' + num,
        number: num,
        title,
        body,
        state: 'OPEN',
        stateReason: null,
        labels: [],
        url,
        author: viewer,
        createdAt: nowIso,
        updatedAt: nowIso,
        closedAt: null,
        subIssues: [],
        parent: null,
        blockedBy: [],
        blocking: [],
        assignees: [],
        closedByPullRequestsReferences: [],
      }
      st.commentsByIssue ??= {}
      st.commentsByIssue[String(num)] = []
      finish(0, url + '\n', '', {
        issueNumber: num,
        title,
        bodyDigest: sha256(body),
        bodyLength: body.length,
      })
      return
    }

    // gh issue close <N> --repo <owner/repo> [--reason <reason>]
    if (args[0] === 'issue' && args[1] === 'close') {
      const numStr = String(args[2] ?? '')
      const issue = st.issues?.[numStr]
      if (!issue) {
        finish(1, '', 'issue not found: ' + numStr + '\n', { unexpected: true })
        return
      }
      ensureIssueDefaults(st, numStr, issue, repoFull)
      const reason = flagValue(args, '--reason')
      issue.state = 'CLOSED'
      issue.stateReason = reason === 'not planned' ? 'NOT_PLANNED' : 'COMPLETED'
      issue.closedAt = new Date().toISOString()
      issue.updatedAt = issue.closedAt
      finish(0, 'Closed issue #' + issue.number + '\n', '', {
        issueNumber: issue.number,
        reason: reason ?? null,
        stateReason: issue.stateReason,
      })
      return
    }

    // gh api graphql ...
    if (args[0] === 'api' && args[1] === 'graphql') {
      const query = gqlField(args, 'query') ?? ''
      const allIssues = () => Object.entries(st.issues ?? {}).map(([k, v]) => ensureIssueDefaults(st, k, v, repoFull))
      const findById = id => allIssues().find(x => x.id === id) ?? null

      if (query.includes('addSubIssue')) {
        const issueId = gqlField(args, 'issueId')
        const subIssueId = gqlField(args, 'subIssueId')
        const p = findById(issueId)
        const c = findById(subIssueId)
        if (!p || !c) {
          finish(1, '', 'missing node for addSubIssue\n', { graphqlOp: 'addSubIssue', unexpected: true })
          return
        }
        if (!p.subIssues.includes(c.number)) p.subIssues.push(c.number)
        c.parent = p.number
        finish(0, JSON.stringify({ data: { addSubIssue: { issue: { number: p.number, subIssues: { totalCount: p.subIssues.length } } } } }) + '\n', '', {
          graphqlOp: 'addSubIssue',
          parentNumber: p.number,
          subIssueNumber: c.number,
        })
        return
      }
      if (query.includes('removeBlockedBy')) {
        const issueId = gqlField(args, 'issueId')
        const blockingIssueId = gqlField(args, 'blockingIssueId')
        const iss = findById(issueId)
        const blocker = findById(blockingIssueId)
        if (!iss || !blocker) {
          finish(1, '', 'missing node for removeBlockedBy\n', { graphqlOp: 'removeBlockedBy', unexpected: true })
          return
        }
        iss.blockedBy = iss.blockedBy.filter(n => n !== blocker.number)
        blocker.blocking = blocker.blocking.filter(n => n !== iss.number)
        finish(0, JSON.stringify({ data: { removeBlockedBy: { issue: { number: iss.number, blockedBy: { totalCount: iss.blockedBy.length } }, blockingIssue: { number: blocker.number } } } }) + '\n', '', {
          graphqlOp: 'removeBlockedBy',
          issueNumber: iss.number,
          blockingNumber: blocker.number,
        })
        return
      }
      if (query.includes('addBlockedBy')) {
        const issueId = gqlField(args, 'issueId')
        const blockingIssueId = gqlField(args, 'blockingIssueId')
        const iss = findById(issueId)
        const blocker = findById(blockingIssueId)
        if (!iss || !blocker) {
          finish(1, '', 'missing node for addBlockedBy\n', { graphqlOp: 'addBlockedBy', unexpected: true })
          return
        }
        if (!iss.blockedBy.includes(blocker.number)) iss.blockedBy.push(blocker.number)
        if (!blocker.blocking.includes(iss.number)) blocker.blocking.push(iss.number)
        finish(0, JSON.stringify({ data: { addBlockedBy: { issue: { number: iss.number, blockedBy: { totalCount: iss.blockedBy.length } }, blockingIssue: { number: blocker.number } } } }) + '\n', '', {
          graphqlOp: 'addBlockedBy',
          issueNumber: iss.number,
          blockingNumber: blocker.number,
        })
        return
      }
      if (query.includes('parent:issue') && query.includes('child:issue')) {
        const pNum = String(gqlField(args, 'issue') ?? '')
        const cNum = String(gqlField(args, 'sub') ?? '')
        const p = st.issues?.[pNum] ? ensureIssueDefaults(st, pNum, st.issues[pNum], repoFull) : null
        const c = st.issues?.[cNum] ? ensureIssueDefaults(st, cNum, st.issues[cNum], repoFull) : null
        if (!p || !c) {
          finish(1, '', 'missing issue for parent/child id query\n', { graphqlOp: 'query-ids', unexpected: true })
          return
        }
        finish(0, JSON.stringify({ data: { repository: { parent: { id: p.id }, child: { id: c.id } } } }) + '\n', '', {
          graphqlOp: 'query-ids',
          parentNumber: p.number,
          subIssueNumber: c.number,
        })
        return
      }
      if (query.includes('orderBy:{field:CREATED_AT,direction:DESC}')) {
        const sorted = allIssues().sort((a, b) => b.number - a.number)
        finish(0, JSON.stringify({
          data: {
            repository: {
              issues: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: sorted.map(x => ({
                  number: x.number,
                  title: x.title,
                  state: String(x.state ?? 'OPEN').toUpperCase(),
                  url: x.url,
                  body: x.body ?? '',
                  createdAt: x.createdAt,
                  parent: x.parent ? linkedRef(st, x.parent, repoFull) : null,
                })),
              },
            },
          },
        }) + '\n', '', { graphqlOp: 'query-repo-issues', count: sorted.length })
        return
      }
      const numStr = String(gqlField(args, 'number') ?? '')
      const iss = st.issues?.[numStr] ? ensureIssueDefaults(st, numStr, st.issues[numStr], repoFull) : null
      if (!iss) {
        finish(1, '', 'issue not found for graphql query: ' + numStr + '\n', { graphqlOp: 'query-issue', unexpected: true })
        return
      }
      if (query.includes('blocking(')) {
        const nodes = iss.blocking.map(n => linkedRef(st, n, repoFull)).filter(Boolean)
        finish(0, JSON.stringify({
          data: {
            repository: {
              issue: {
                number: iss.number,
                updatedAt: iss.updatedAt,
                blocking: { totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes },
              },
            },
          },
        }) + '\n', '', { graphqlOp: 'query-blocking', issueNumber: iss.number, count: nodes.length })
        return
      }
      if (query.includes('subIssues(')) {
        const nodes = iss.subIssues.map(n => linkedRef(st, n, repoFull)).filter(Boolean)
        finish(0, JSON.stringify({
          data: {
            repository: {
              issue: {
                number: iss.number,
                updatedAt: iss.updatedAt,
                subIssues: { totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes },
                timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          },
        }) + '\n', '', { graphqlOp: 'query-subIssues', issueNumber: iss.number, count: nodes.length })
        return
      }
      if (query.includes('timelineItems(')) {
        finish(0, JSON.stringify({
          data: {
            repository: {
              issue: {
                number: iss.number,
                timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          },
        }) + '\n', '', { graphqlOp: 'query-timelineItems', issueNumber: iss.number })
        return
      }
      finish(0, JSON.stringify({ data: { repository: { issue: { id: iss.id } } } }) + '\n', '', {
        graphqlOp: 'query-issue-id',
        issueNumber: iss.number,
      })
      return
    }

    // gh api --method GET repos/acme/repo
    if (args[0] === 'api' && method === 'GET' && target === 'repos/' + repoFull) {
      finish(0, JSON.stringify({
        full_name: repoFull,
        private: false,
        archived: false,
        disabled: false,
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
      ensureIssueDefaults(st, numStr, issue, repoFull)
      const comments = st.commentsByIssue?.[numStr] ?? []
      finish(0, JSON.stringify({
        number: num,
        html_url: issue.url,
        state: String(issue.state ?? 'open').toLowerCase(),
        title: issue.title,
        body: issue.body ?? '',
        locked: false,
        comments: comments.length,
        assignees: (issue.assignees ?? []).map(a => typeof a === 'string' ? { login: a } : a),
        state_reason: issue.stateReason ? String(issue.stateReason).toLowerCase() : null,
      }) + '\n', '', { issueNumber: num, commentCount: comments.length })
      return
    }

    // gh api --hostname github.com repos/acme/repo/pulls?...
    const pullsMatch = args[0] === 'api' && method === 'GET' && target
      ? target.match(new RegExp('^repos/' + repoFull.replace('/', '\\/') + '/pulls(\\?.*)?$'))
      : null
    if (pullsMatch) {
      finish(0, JSON.stringify([]) + '\n', '', { pullListEmpty: true })
      return
    }

    // gh api --method GET --paginate --slurp repos/acme/repo/issues/<N>/comments?per_page=100
    const commentsMatch = args[0] === 'api' && method === 'GET' && target
      ? target.match(new RegExp('^repos/' + repoFull.replace('/', '\\/') + '/issues/(\\d+)/comments'))
      : null
    if (commentsMatch) {
      const numStr = commentsMatch[1]
      if ((st.faults.failNextCommentsReadCount ?? 0) > 0) {
        st.faults.failNextCommentsReadCount -= 1
        finish(1, '', 'read ETIMEDOUT: simulated readback disconnect\n', {
          issueNumber: Number(numStr),
          injectedFault: 'comments-read-timeout',
        })
        return
      }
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
      const isPlanComment = body.includes('ghost-hive-issue-plan') || body.includes('执行计划')
      if (isPlanComment && st.faults.loseNextCreateReceipt) {
        st.faults.loseNextCreateReceipt = false
        if (st.faults.failReadbackAfterCreateLoss) {
          st.faults.failReadbackAfterCreateLoss = false
          st.faults.failNextCommentsReadCount = (st.faults.failNextCommentsReadCount ?? 0) + 1
        }
        finish(1, '', 'read ECONNRESET: simulated lost receipt after comment create\n', {
          issueNumber: Number(numStr),
          commentId: id,
          bodyDigest: sha256(body),
          bodyLength: body.length,
          isPlanComment,
          wroteDespiteFailure: true,
          injectedFault: 'create-receipt-lost',
        })
        return
      }
      finish(0, url + '\n', '', {
        issueNumber: Number(numStr),
        commentId: id,
        bodyDigest: sha256(body),
        bodyLength: body.length,
        isPlanComment,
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
      if (st.faults.loseNextPatchReceipt) {
        st.faults.loseNextPatchReceipt = false
        finish(1, '', 'read ECONNRESET: simulated lost receipt after comment patch\n', {
          issueNumber: matchedIssue,
          commentId: id,
          bodyDigest: sha256(body),
          bodyLength: body.length,
          wroteDespiteFailure: true,
          injectedFault: 'patch-receipt-lost',
        })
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
