import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openOwnerArrangementStore } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement-store.js'
import { openLifecycleGate } from '../../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { createOwnerArrangement } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement.js'
import { parseIssueReference, linkGitHubSubIssue, addGitHubIssueDependency, listGitHubRepoIssuesPage } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { executeExecutorSplitIssue } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { prepareIssuePlan } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'

const execFileAsync = promisify(execFile)
const OWNER = 'acme-org'
const REPO = 'service-alpha'
const REPO_KEY = 'github.com/acme-org/service-alpha'
const PARENT_REF = 'acme-org/service-alpha#50'
const DEP_REF = 'acme-org/service-alpha#40'
const EXISTING_CHILD_REF = 'acme-org/service-alpha#51'
const EXEC_SESSION = 'session-exec-1'
const OWNER_SESSION = 'session-owner-1'
const MAIN_SESSION = 'session-main-1'

const FAKE_GH_LINES = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs')",
  'const stateFile = process.env.HIVE_FAKE_GH_STATE',
  "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
  'const args = process.argv.slice(2)',
  "const save = () => { const tmp = stateFile + '.' + process.pid + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(state, null, 2)); fs.renameSync(tmp, stateFile) }",
  'const argVal = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined }',
  'const fieldVal = (prefix) => { const hit = args.find(v => v.startsWith(prefix)); return hit ? hit.slice(prefix.length) : undefined }',
  'const issueByNum = (n) => state.issues[String(n)]',
  "const linkedNode = (iss) => ({ number: iss.number, title: iss.title, state: iss.state, url: iss.url, repository: { nameWithOwner: state.owner + '/' + state.repo } })",
  "const out = (obj) => { process.stdout.write(JSON.stringify(obj) + '\\n'); process.exit(0) }",
  "if (args[0] !== 'api' || args.includes('PATCH') || args.includes('POST') || args.includes('graphql')) { state.calls.push(args.slice(0, 4)); save() }",
  "if (args[0] === 'issue' && args[1] === 'edit') { state.bodyEdits += 1; save(); process.exit(9) }",
  "if (args[0] === 'api' && args.includes('user')) { process.stdout.write(state.viewer + '\\n'); process.exit(0) }",
  "if (args[0] === 'issue' && args[1] === 'view') {",
  '  const num = Number(args[2])',
  '  if (Array.isArray(state.failViewIssues) && state.failViewIssues.includes(num)) { process.stderr.write("simulated read failure\\n"); process.exit(1) }',
  '  const iss = issueByNum(num)',
  "  if (!iss) { process.stderr.write('not found\\n'); process.exit(1) }",
  '  const subs = (iss.subIssues || []).map(n => issueByNum(n)).filter(Boolean).map(linkedNode)',
  '  const blocked = (iss.blockedBy || []).map(n => issueByNum(n)).filter(Boolean).map(linkedNode)',
  '  const parent = iss.parent ? issueByNum(iss.parent) : null',
  '  const truncatedNoCursor = state.truncateSubIssuesNoCursor === num',
  '  out({',
  '    number: iss.number, title: iss.title, body: iss.body, state: iss.state, stateReason: null,',
  '    labels: iss.labels || [], url: iss.url, author: { login: iss.author || state.viewer },',
  '    createdAt: iss.createdAt, updatedAt: iss.updatedAt, closedAt: null,',
  '    subIssues: { nodes: subs, totalCount: truncatedNoCursor ? subs.length + 1 : subs.length, pageInfo: { hasNextPage: truncatedNoCursor, endCursor: null } },',
  '    parent: parent ? linkedNode(parent) : null,',
  '    blockedBy: { nodes: blocked, totalCount: blocked.length, pageInfo: { hasNextPage: false, endCursor: null } },',
  '    closedByPullRequestsReferences: [],',
  '  })',
  '}',
  "if (args[0] === 'issue' && args[1] === 'create') {",
  "  const title = argVal('--title') || ''",
  "  const body = argVal('--body') || ''",
  '  const num = state.nextIssue++',
  "  const url = 'https://github.com/' + state.owner + '/' + state.repo + '/issues/' + num",
  '  state.issues[String(num)] = {',
  "    id: 'ISSUE_NODE_' + num, number: num, title, body, state: 'OPEN', url,",
  "    author: state.viewer, labels: [], createdAt: '2026-12-29T05:00:00Z', updatedAt: '2026-12-29T05:00:00Z',",
  '    parent: null, subIssues: [], blockedBy: [], comments: [],',
  '  }',
  '  state.createdIssues.push(num)',
  '  if (state.pauseLifecycleAfterCreate) {',
  '    const lf = state.pauseLifecycleAfterCreate',
  '    state.pauseLifecycleAfterCreate = null',
  "    const cur = JSON.parse(fs.readFileSync(lf, 'utf8'))",
  "    cur.phase = 'disabled'; cur.generation = (cur.generation || 1) + 1; cur.disabledAt = '2026-12-29T05:05:00Z'",
  '    fs.writeFileSync(lf, JSON.stringify(cur, null, 2))',
  '    const next = new Date(Date.now() + 5000)',
    '    fs.utimesSync(lf, next, next)',
  '  }',
  '  if (state.dropCreateUrlOnce) {',
  '    state.dropCreateUrlOnce = false',
  '    save()',
  "    process.stdout.write('timeout: receipt lost\\n')",
  '    process.exit(0)',
  '  }',
  '  save()',
  "  process.stdout.write(url + '\\n')",
  '  process.exit(0)',
  '}',
  "if (args[0] === 'api' && args[1] === 'graphql') {",
  "  const query = fieldVal('query=') || ''",
  "  if (query.includes('addSubIssue')) {",
  "    const parentId = fieldVal('issueId=')",
  "    const childId = fieldVal('subIssueId=')",
  '    const parent = Object.values(state.issues).find(x => x.id === parentId)',
  '    const child = Object.values(state.issues).find(x => x.id === childId)',
  "    if (!parent || !child) { process.stderr.write('missing node\\n'); process.exit(1) }",
  '    if (state.failAddSubIssueOnce) { state.failAddSubIssueOnce = false; save(); out({ errors: [{ message: "Maximum sub-issue depth exceeded" }] }) }',
  '    if (!parent.subIssues.includes(child.number)) parent.subIssues.push(child.number)',
    '    child.parent = parent.number',
    '    state.subIssueLinks.push([parent.number, child.number])',
    '    save()',
    '    out({ data: { addSubIssue: { issue: { number: parent.number, subIssues: { totalCount: parent.subIssues.length } } } } })',
  '  }',
  "  if (query.includes('addBlockedBy')) {",
  "    const issueId = fieldVal('issueId=')",
  "    const blockingId = fieldVal('blockingIssueId=')",
  '    const iss = Object.values(state.issues).find(x => x.id === issueId)',
  '    const blocker = Object.values(state.issues).find(x => x.id === blockingId)',
  "    if (!iss || !blocker) { process.stderr.write('missing node\\n'); process.exit(1) }",
  '    if (state.omitBlockedByOnLink) { out({ data: { addBlockedBy: { issue: { number: iss.number }, blockingIssue: { number: blocker.number } } } }) }',
  '    if (!iss.blockedBy.includes(blocker.number)) iss.blockedBy.push(blocker.number)',
  '    state.dependencyLinks.push([iss.number, blocker.number])',
  '    save()',
  '    out({ data: { addBlockedBy: { issue: { number: iss.number, blockedBy: { totalCount: iss.blockedBy.length } }, blockingIssue: { number: blocker.number } } } })',
  '  }',
  "  if (query.includes('parent:issue') && query.includes('child:issue')) {",
  "    const pNum = Number(fieldVal('issue='))",
  "    const cNum = Number(fieldVal('sub='))",
  '    const parent = issueByNum(pNum)',
  '    const child = issueByNum(cNum)',
  "    if (!parent || !child) { process.stderr.write('missing issue\\n'); process.exit(1) }",
  '    out({ data: { repository: { parent: { id: parent.id }, child: { id: child.id } } } })',
  '  }',
  "  if (query.includes('orderBy:{field:CREATED_AT,direction:DESC}')) {",
  "    if (state.failListIssues) { out({ errors: [{ message: 'simulated list issues failure' }] }) }",
  "    const first = Number(fieldVal('first=') || 50)",
  "    const afterCursor = fieldVal('after=') || null",
  "    const all = Object.values(state.issues).sort((a, b) => (String(b.createdAt || '').localeCompare(String(a.createdAt || ''))) || (b.number - a.number))",
  "    const start = afterCursor ? Number(afterCursor) : 0",
  "    const slice = all.slice(start, start + first)",
  "    const hasNextPage = start + first < all.length",
  "    const nodes = slice.map(iss => {",
  "      const p = iss.parent ? issueByNum(iss.parent) : null",
  "      return { number: iss.number, title: iss.title, state: iss.state, url: iss.url, body: iss.body, createdAt: iss.createdAt, parent: p ? linkedNode(p) : null }",
  "    })",
  "    out({ data: { repository: { issues: { pageInfo: { hasNextPage, endCursor: hasNextPage ? String(start + first) : null }, nodes } } } })",
  '  }',
  "  const num = Number(fieldVal('number=') || fieldVal('issue=') || 0)",
  '  const iss = issueByNum(num)',
  "  if (!iss) { process.stderr.write('not found\\n'); process.exit(1) }",
  '  const comments = (iss.comments || []).map(c => ({ id: c.nodeId, databaseId: c.id, url: c.url, body: c.body, author: { login: c.author }, createdAt: c.createdAt, updatedAt: c.updatedAt }))',
  '  out({',
  '    data: {',
  '      viewer: { login: state.viewer },',
  '      repository: {',
  "        viewerPermission: state.viewerPermission || 'WRITE',",
  '        isArchived: false, isDisabled: false, isLocked: false,',
  '        issue: {',
  '          number: iss.number, url: iss.url, state: iss.state, locked: false,',
  '          comments: { totalCount: comments.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: comments },',
  '        },',
  '      },',
  '    },',
  '  })',
  '}',
  "if (args[0] === 'api' && args.includes('PATCH')) {",
  "  const endpoint = String(args.find(v => v.startsWith('repos/')) || '')",
  "  const m = /^repos\\/([^/]+\\/[^/]+)\\/issues\\/comments\\/(\\d+)$/.exec(endpoint)",
  "  if (!m) { state.bodyEdits += 1; save(); process.exit(9) }",
  "  const cid = Number(m[2])",
  "  const inputIdx = args.indexOf('--input')",
  "  const body = inputIdx >= 0 ? JSON.parse(fs.readFileSync(args[inputIdx + 1], 'utf8')).body : (fieldVal('body=') || '')",
  "  for (const iss of Object.values(state.issues)) {",
  "    const hit = (iss.comments || []).find(c => c.id === cid)",
  "    if (hit) { hit.body = body; hit.updatedAt = '2026-12-29T05:10:00Z'; state.commentPatches.push({ issue: iss.number, id: cid }); save(); out({ id: cid, node_id: hit.nodeId, html_url: hit.url, body, user: { login: hit.author } }) }",
  "  }",
  "  process.exit(1)",
  "}",
  "if (args[0] === 'api' && args.includes('POST')) {",
  "  const endpoint = String(args.find(v => v.startsWith('repos/')) || '')",
  "  const m = /^repos\\/([^/]+\\/[^/]+)\\/issues\\/(\\d+)\\/comments$/.exec(endpoint)",
  "  if (!m) { state.bodyEdits += 1; save(); process.exit(9) }",
  "  const iss = issueByNum(Number(m[2]))",
  "  if (!iss) process.exit(1)",
  "  const cid = state.nextComment++",
  "  const inputIdx = args.indexOf('--input')",
  "  const body = inputIdx >= 0 ? JSON.parse(fs.readFileSync(args[inputIdx + 1], 'utf8')).body : (fieldVal('body=') || '')",
  "  const url = iss.url + '#issuecomment-' + cid",
  "  const entry = { id: cid, nodeId: 'IC_' + cid, url, body, author: state.viewer, createdAt: '2026-12-29T05:10:00Z', updatedAt: '2026-12-29T05:10:00Z' }",
  "  iss.comments.push(entry)",
  "  state.commentPosts.push({ issue: iss.number, id: cid })",
  "  save()",
  "  out({ id: cid, node_id: entry.nodeId, html_url: url, body, user: { login: state.viewer } })",
  "}",
  "if (args[0] === 'issue' && args[1] === 'comment') {",
  "  const iss = issueByNum(Number(args[2]))",
  "  if (!iss) process.exit(1)",
  "  const bf = argVal('--body-file')",
  "  const body = bf ? fs.readFileSync(bf, 'utf8') : (argVal('--body') || '')",
  "  const cid = state.nextComment++",
  "  const url = iss.url + '#issuecomment-' + cid",
  "  const entry = { id: cid, nodeId: 'IC_' + cid, url, body, author: state.viewer, createdAt: '2026-12-29T05:10:00Z', updatedAt: '2026-12-29T05:10:00Z' }",
  "  iss.comments.push(entry)",
  "  state.commentPosts.push({ issue: iss.number, id: cid })",
  "  save()",
  "  process.stdout.write(url + '\\n')",
  "  process.exit(0)",
  "}",
  "if (args[0] === 'api') {",
  "  const endpoint = String(args.find(v => v.startsWith('repos/')) || '')",
  "  const slug = state.owner + '/' + state.repo",
  "  const tail = endpoint.startsWith('repos/' + slug) ? endpoint.slice(('repos/' + slug).length) : null",
  "  if (tail === null) { process.exit(4) }",
  "  if (tail === '') { out({ permissions: { pull: true, push: state.viewerPermission !== 'READ', maintain: state.viewerPermission === 'ADMIN', admin: state.viewerPermission === 'ADMIN' }, has_issues: true, archived: false, disabled: false, full_name: slug }) }",
  "  const m = /^\\/issues\\/(\\d+)(\\/comments)?(?:\\?.*)?$/.exec(tail)",
  "  if (m) {",
  "    const iss = issueByNum(Number(m[1]))",
  "    if (!iss) process.exit(4)",
  "    if (m[2]) {",
  "      const all = (iss.comments || []).map(c => ({ id: c.id, node_id: c.nodeId, url: 'https://api.github.com/repos/' + slug + '/issues/comments/' + c.id, html_url: c.url, user: { login: c.author }, body: c.body, created_at: c.createdAt, updated_at: c.updatedAt }))",
  "      out([all])",
  "    }",
  "    out({ number: iss.number, url: 'https://api.github.com/repos/' + slug + '/issues/' + iss.number, html_url: iss.url, state: String(iss.state || 'OPEN').toLowerCase(), title: iss.title, locked: false, body: iss.body, comments: (iss.comments || []).length })",
  "  }",
  "}",
  "process.stderr.write('unexpected gh args: ' + JSON.stringify(args) + '\\n')",
  'process.exit(1)',
]

function makeFakeGh(t, initialState) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-exec-split-gh-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const stateFile = path.join(dir, 'state.json')
  const ghPath = path.join(dir, 'gh')
  fs.writeFileSync(stateFile, JSON.stringify(initialState, null, 2))
  fs.writeFileSync(ghPath, FAKE_GH_LINES.join('\n'), { mode: 0o755 })
  const binDir = path.join(dir, 'bin')
  fs.mkdirSync(binDir)
  fs.symlinkSync(ghPath, path.join(binDir, 'gh'))
  return {
    ghPath,
    binDir,
    stateFile,
    readState: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')),
    env: () => ({ ...process.env, HIVE_FAKE_GH_STATE: stateFile, HOME: dir, XDG_CONFIG_HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', PATH: binDir + path.delimiter + (process.env.PATH || '') }),
  }
}

function makeBaseState({ planComment = true, parentBody = '原单范围：实现适配与接口校验。', extraIssues = {} } = {}) {
  const ref = parseIssueReference(PARENT_REF)
  const plan = prepareIssuePlan(ref, {
    goal: '完成服务适配',
    explicitOrder: ['step-1', 'step-2'],
    steps: [
      { id: 'step-1', title: '先完成前置核对', status: 'completed' },
      { id: 'step-2', title: '拆分独立适配器', status: 'in_progress', dependsOn: ['step-1'] },
      { id: 'step-3', title: '原单继续集成', status: 'pending', dependsOn: ['step-2'] },
    ],
  })
  return {
    viewer: 'alice',
    owner: OWNER,
    repo: REPO,
    viewerPermission: 'WRITE',
    nextIssue: 60,
    nextComment: 900,
    bodyEdits: 0,
    createdIssues: [],
    subIssueLinks: [],
    dependencyLinks: [],
    commentPosts: [],
    commentPatches: [],
    calls: [],
    issues: {
      40: {
        id: 'ISSUE_NODE_40', number: 40, title: '前置依赖工单', body: '前置输出', state: 'OPEN',
        url: 'https://github.com/acme-org/service-alpha/issues/40', author: 'alice', labels: [],
        createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z', parent: null, subIssues: [], blockedBy: [], comments: [],
      },
      50: {
        id: 'ISSUE_NODE_50', number: 50, title: '实现服务适配', body: parentBody, state: 'OPEN',
        url: 'https://github.com/acme-org/service-alpha/issues/50', author: 'alice', labels: [],
        createdAt: '2026-12-21T00:00:00Z', updatedAt: '2026-12-21T00:00:00Z', parent: null, subIssues: [], blockedBy: [],
        comments: planComment ? [{ id: 101, nodeId: 'IC_101', url: 'https://github.com/acme-org/service-alpha/issues/50#issuecomment-101', body: plan.markdown, author: 'alice', createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z' }] : [],
      },
      ...extraIssues,
    },
  }
}

function bootEnv(t, { gh, lifecycle = 'active', ownerOnline = true, workRecordPolicy = undefined, repoProhibitions = null, started = true, holdTicket = false, afterTicket = null, intakeHold = false, pollEnabled = false } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-exec-split-state-'))
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-exec-split-repo-'))
  const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-exec-split-wt-'))
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true })
    fs.rmSync(repoDir, { recursive: true, force: true })
    fs.rmSync(wtDir, { recursive: true, force: true })
  })
  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hiveStore.createSpace({ name: 'Alpha', multiRepoMode: false })
  const workspace = { id: 'ws-alpha', path: repoDir, title: REPO, sessionIds: [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION] }
  const workspaceRegistry = { get: id => id === 'ws-alpha' ? workspace : undefined, list: () => [workspace] }
  hiveStore.bindWorkspace({
    spaceId: created.id, workspace,
    repoFacts: {
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: OWNER, repo: REPO },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      repoName: REPO, gitRoot: repoDir,
    },
  })
  hiveStore.setOwnerSession({ spaceId: created.id, sessionId: OWNER_SESSION })
  if (lifecycle !== 'active') hiveStore.setSpaceLifecycle({ spaceId: created.id, state: lifecycle, reason: 'test' })
  if (repoProhibitions) {
    const spacesFile = path.join(stateDir, 'spaces.json')
    const raw = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
    raw.spaces[0].repo.prohibitions = repoProhibitions
    fs.writeFileSync(spacesFile, JSON.stringify(raw, null, 2))
  }
  const space = hiveStore.getSpace(created.id)
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const ref = parseIssueReference(PARENT_REF)
  const initialBody = gh?.readState?.()?.issues?.[50]?.body ?? ''
  intakeStore.takeOver({
    space, ref,
    issue: { key: ref.key, repoKey: REPO_KEY, owner: OWNER, repo: REPO, number: 50, title: '实现服务适配', state: 'OPEN', url: ref.url, labels: [], bodyExcerpt: initialBody, bodyTruncated: false, createdAt: '2026-12-21T00:00:00Z', updatedAt: '2026-12-21T00:00:00Z' },
    sessionId: MAIN_SESSION, model: null, startRequested: started,
    startSource: started ? { userSeq: 2, turnSeq: 1, turn: 1 } : null,
    startSessionId: started ? MAIN_SESSION : null,
    queue: { ready: started, readyAt: started ? '2026-12-28T00:00:00Z' : null, blockers: [], manualPriority: 0, unlockCount: 0, resume: false, ...(intakeHold ? { hold: 'manual-hold' } : {}) },
    claimMainSession: true,
  })
  if (intakeHold) {
    const intakesFile = path.join(stateDir, 'intakes.json')
    const raw = JSON.parse(fs.readFileSync(intakesFile, 'utf8'))
    raw.intakes[0].hold = { active: true, code: 'user-hold', reason: '用户暂停', at: '2026-12-28T00:00:00Z' }
    fs.writeFileSync(intakesFile, JSON.stringify(raw, null, 2))
  }
  if (started) {
    const execFile = path.join(stateDir, 'executions.json')
    fs.writeFileSync(execFile, JSON.stringify({
      version: 1,
      executions: [{
        id: 'exec-50', spaceId: space.id, repoKey: REPO_KEY, issueKey: ref.key, owner: OWNER, repo: REPO, number: 50,
        dispatchId: 'disp-50', originalSessionId: EXEC_SESSION, sessionId: EXEC_SESSION,
        sessions: [{ sessionId: EXEC_SESSION, replaces: null, reason: 'initial', at: '2026-12-28T00:00:00Z' }],
        status: 'active', worktreePath: wtDir, branch: 'issue/50-adapter',
        manualGate: null, deliveries: [], compaction: { count: 0 }, createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z',
        seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: '2026-12-28T00:00:00Z', deliveryId: null, releasedAt: null, releaseCount: 0 }],
      }],
    }, null, 2))
  }
  if (holdTicket || afterTicket) {
    const arrStore = openOwnerArrangementStore(path.join(stateDir, 'owner-arrangements.json'))
    const tickets = [{ reference: PARENT_REF, hold: holdTicket, after: afterTicket ? afterTicket.map(r => parseIssueReference(r).key) : [] }]
    if (afterTicket) for (const r of afterTicket) tickets.push({ reference: r })
    const arr = createOwnerArrangement({
      spaceId: space.id, repoKey: REPO_KEY, rootKey: REPO_KEY + '#1', rootTitle: '汇总单',
      ownerId: space.repo.owner.id, ownerSessionId: OWNER_SESSION, managerSessionId: MAIN_SESSION,
      tickets,
      now: '2026-12-28T00:00:00Z',
    })
    arrStore.put(arr)
  }
  const notices = []
  const captured = []
  const noop = () => {}
  const workingDirectory = { get: () => wtDir }
  const agents = {
    get: (sid) => (sid === OWNER_SESSION && ownerOnline) ? {
      status: 'idle',
      inject: (msg) => notices.push({ sid, msg }),
    } : undefined,
  }
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry, workingDirectory, agents,
    sessionController: {}, sessions: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: noop }, userQuestions: {},
  }
  const disposers = []
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect: (fn) => {
      try {
        const res = typeof fn === 'function' ? fn() : null
        if (typeof res === 'function') disposers.push(res)
        return res
      } catch { return undefined }
    },
    reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    workspaceRegistry, agents: stubs.agents, inject: (_deps, cb) => cb(ctx),
  }
  const prevPath = process.env.PATH
  const prevState = process.env.HIVE_FAKE_GH_STATE
  const prevHome = process.env.HOME
  const prevXdg = process.env.XDG_CONFIG_HOME
  const prevGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const prevGitNoSystem = process.env.GIT_CONFIG_NOSYSTEM
  process.env.HOME = stateDir
  process.env.XDG_CONFIG_HOME = stateDir
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg
    if (prevGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prevGitGlobal
    if (prevGitNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = prevGitNoSystem
  })
  if (gh) {
    process.env.PATH = gh.binDir + path.delimiter + (prevPath || '')
    process.env.HIVE_FAKE_GH_STATE = gh.stateFile
    t.after(() => { process.env.PATH = prevPath; if (prevState === undefined) delete process.env.HIVE_FAKE_GH_STATE; else process.env.HIVE_FAKE_GH_STATE = prevState })
  }
  const dispose = () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose() } catch {}
    }
  }
  // Split-only cases drive fake GitHub directly. The poll contract case drives its ticks explicitly.
  const app = apply(ctx, { stateDir, pollEnabled, pollStartupDelayMs: 60_000, ...(workRecordPolicy ? { workRecordPolicy } : {}) })
  t.after(dispose)
  const lifecycleFile = path.join(stateDir, 'lifecycle.json')
  const gate = openLifecycleGate(lifecycleFile)
  gate.recordReconciliation({ report: { entries: [] } })
  gate.manualResume()
  const nextTime = new Date(Date.now() + 2000)
  fs.utimesSync(lifecycleFile, nextTime, nextTime)
  const execAgent = (sid = EXEC_SESSION, cwd = wtDir, extraHeader = {}) => ({
    session: { id: sid, header: { id: sid, cwd, ...extraHeader }, readEvents: async () => [] },
    model: { current: () => ({ provider: 'mock', model: 'mock' }) },
  })
  return { stateDir, repoDir, wtDir, spaceId: space.id, notices, app, dispose, effect: ctx.effect, tool: name => captured.find(d => d.name === name), execAgent }
}

test('拆单真实工具入口：巡检发现外部验收变更后保留 hold 并阻止写入', async t => {
  const gh = makeFakeGh(t, makeBaseState())
  const env = bootEnv(t, { gh, pollEnabled: true })
  const intakesFile = path.join(env.stateDir, 'intakes.json')
  const readIntake = () => JSON.parse(fs.readFileSync(intakesFile, 'utf8')).intakes.find(row => row.number === 50)
  assert.equal(env.app.managedPoll.config.enabled, true)
  assert.equal((await env.app.managedPoll.tick()).checked, 1)
  assert.equal(readIntake().hold ?? null, null)

  const state = gh.readState()
  assert.equal(readIntake().bodyExcerpt, state.issues[50].body)
  state.issues[50].body += '\n\n## 验收标准\n\n- [ ] 新增真实设备连续工作验收'
  fs.writeFileSync(gh.stateFile, JSON.stringify(state, null, 2))
  const poll = await env.app.managedPoll.tick()
  assert.equal(poll.checked, 1)
  const held = readIntake()
  assert.equal(held.hold?.active, true)
  assert.equal(held.hold?.code, 'external-change-confirm')
  assert.ok(held.externalReview.items.some(item => item.kind === 'acceptance-added'))

  await assert.rejects(() => env.tool('hive_executor_split_issue').execute({
    reference: PARENT_REF, stepId: 'step-2',
    children: [{ title: '独立模块', scope: '拆分接口适配', acceptance: '通过接口验证' }],
  }, { agent: env.execAgent() }), { code: 'WORK_RECORD_AUTHORIZATION_REVOKED' })
  assert.deepEqual(gh.readState().createdIssues, [])
  assert.deepEqual(gh.readState().subIssueLinks, [])
})

test('linkGitHubSubIssue 与 addGitHubIssueDependency 通过 GraphQL 建立原生父子与真实阻塞关系', async t => {
  const gh = makeFakeGh(t, makeBaseState({
    extraIssues: {
      51: { id: 'ISSUE_NODE_51', number: 51, title: '已有子单', body: '承接部分逻辑', state: 'OPEN', url: 'https://github.com/acme-org/service-alpha/issues/51', author: 'alice', labels: [], createdAt: '2026-12-22T00:00:00Z', updatedAt: '2026-12-22T00:00:00Z', parent: null, subIssues: [], blockedBy: [], comments: [] },
    },
  }))
  const parentRef = parseIssueReference(PARENT_REF)
  const childRef = parseIssueReference(EXISTING_CHILD_REF)
  const depRef = parseIssueReference(DEP_REF)
  const isolatedExec = async (file, args, opts) => (file === 'git' && args.includes('config')) ? { code: 1, stdout: '', stderr: '' } : execFileAsync(file, args, opts)
  const linked = await linkGitHubSubIssue({ exec: isolatedExec, repoPath: os.tmpdir(), parentRef, childRef, env: gh.env(), ghPath: gh.ghPath })
  assert.equal(linked.linked, true)
  assert.equal(linked.parentKey, parentRef.key)
  const dep = await addGitHubIssueDependency({ exec: isolatedExec, repoPath: os.tmpdir(), issueRef: childRef, blockingRef: depRef, env: gh.env(), ghPath: gh.ghPath })
  assert.equal(dep.linked, true)
  assert.equal(dep.blockingKey, depRef.key)
  const state = gh.readState()
  assert.deepEqual(state.subIssueLinks, [[50, 51]])
  assert.deepEqual(state.dependencyLinks, [[51, 40]])
  assert.equal(state.bodyEdits, 0)
})

test('hive_executor_split_issue 端到端拆出同仓子单：保留原单执行资格、建立父子与依赖、同步唯一计划评论并通知负责人', async t => {
  const gh = makeFakeGh(t, makeBaseState())
  const env = bootEnv(t, { gh, ownerOnline: true, afterTicket: [DEP_REF] })
  const tool = env.tool('hive_executor_split_issue')
  assert.ok(tool, 'hive_executor_split_issue must be registered by plugin entry')
  const result = await tool.execute({
    reference: PARENT_REF,
    stepId: 'step-2',
    reason: '将适配器拆为独立交付子单',
    children: [{
      title: '实现独立适配器',
      scope: '仅完成 HTTP 适配器封装与单测',
      acceptance: '适配器通过既有接口测试，不改变原单验收',
      existingOutcomes: ['已完成接口调研，token=sk-1234567890abcdef'],
      dependsOn: [DEP_REF],
    }],
  }, { agent: env.execAgent() })
  assert.equal(result.verified, true)
  assert.equal(result.added.length, 1)
  assert.equal(result.reused.length, 0)
  assert.equal(result.constraints.keepParentExecutable, true)
  assert.equal(result.constraints.publishAllowed, false)
  assert.equal(result.constraints.deployAllowed, false)
  assert.equal(result.constraints.explicitOrderPreserved, true)
  assert.equal(result.ownerNotification.status, 'delivered')
  assert.equal(env.notices.length, 1)
  const noticeBody = JSON.stringify(env.notices[0].msg)
  assert.match(noticeBody, /step-2/)
  assert.match(noticeBody, /适配器通过既有接口测试/)
  assert.match(noticeBody, /#40/)
  assert.match(noticeBody, /已完成接口调研/)
  assert.doesNotMatch(noticeBody, /sk-1234567890abcdef/)
  assert.match(noticeBody, /不授予发布或部署权限/)
  const ghState = gh.readState()
  assert.equal(ghState.bodyEdits, 0)
  assert.deepEqual(ghState.createdIssues, [60])
  assert.deepEqual(ghState.subIssueLinks, [[50, 60]])
  assert.deepEqual(ghState.dependencyLinks, [[60, 40]])
  assert.equal(result.planSync?.verified, true, 'planSync: ' + JSON.stringify(result.planSync))
  assert.equal(ghState.commentPatches.length, 1)
  assert.doesNotMatch(ghState.issues['60'].body, /sk-1234567890abcdef/)
  assert.match(ghState.issues['60'].body, /step-2/)
  assert.match(ghState.issues['50'].comments[0].body, /\[已拆分\]/)
  const intakes = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'intakes.json'), 'utf8')).intakes
  const parentRecord = intakes.find(r => r.number === 50)
  assert.notEqual(parentRecord.role, 'summary')
  assert.equal(parentRecord.queue.ready, true)
  const second = await tool.execute({
    reference: PARENT_REF,
    stepId: 'step-2',
    children: [{
      title: '实现独立适配器',
      scope: '仅完成 HTTP 适配器封装与单测',
      acceptance: '适配器通过既有接口测试，不改变原单验收',
      dependsOn: [DEP_REF],
    }],
  }, { agent: env.execAgent() })
  assert.equal(second.added.length, 0)
  assert.equal(second.reused.length, 1)
  assert.deepEqual(gh.readState().createdIssues, [60])
})

test('hive_executor_split_issue 拒绝越权/暂停/禁令/保持完整/跨仓/扩权/发布请求，且不写 GitHub', async t => {
  {
    const gh = makeFakeGh(t, makeBaseState())
    const env = bootEnv(t, { gh, lifecycle: 'paused' })
    await assert.rejects(() => env.tool('hive_executor_split_issue').execute({ reference: PARENT_REF, stepId: 'step-2', children: [{ title: '子单', scope: 's', acceptance: 'a' }] }, { agent: env.execAgent() }), e => e.code === 'SPACE_PAUSED')
    assert.deepEqual(gh.readState().createdIssues, [])
  }
  {
    const gh = makeFakeGh(t, makeBaseState())
    const env = bootEnv(t, { gh, repoProhibitions: ['禁止拆分'] })
    const res = await env.tool('hive_executor_split_issue').execute({ reference: PARENT_REF, stepId: 'step-2', children: [{ title: '子单', scope: 's', acceptance: 'a' }] }, { agent: env.execAgent() })
    assert.equal(res.status, 'prohibited')
    assert.equal(res.wrote, false)
    assert.deepEqual(gh.readState().createdIssues, [])
  }
  {
    const gh = makeFakeGh(t, makeBaseState({ parentBody: '本单必须保持完整交付，不要拆分。' }))
    const env = bootEnv(t, { gh })
    await assert.rejects(() => env.tool('hive_executor_split_issue').execute({ reference: PARENT_REF, stepId: 'step-2', children: [{ title: '子单', scope: 's', acceptance: 'a' }] }, { agent: env.execAgent() }), e => e.code === 'OWNER_SPLIT_KEEP_INTACT')
    assert.deepEqual(gh.readState().createdIssues, [])
  }
  {
    const gh = makeFakeGh(t, makeBaseState())
    const env = bootEnv(t, { gh })
    await assert.rejects(() => env.tool('hive_executor_split_issue').execute({ reference: PARENT_REF, stepId: 'step-2', children: [{ title: '顺便发布到生产', scope: '授予发布权限并部署生产', acceptance: '完成上线' }] }, { agent: env.execAgent() }), e => e.code === 'EXECUTOR_SPLIT_PRIVILEGE_EXPANSION')
    await assert.rejects(() => env.tool('hive_executor_split_issue').execute({ reference: PARENT_REF, stepId: 'step-2', children: [{ title: '改需求', scope: '修改原单验收标准', acceptance: '放宽验收' }] }, { agent: env.execAgent() }), e => e.code === 'OWNER_SPLIT_OUTER_CONTRACT_CHANGED')
    await assert.rejects(() => env.tool('hive_executor_split_issue').execute({ reference: PARENT_REF, stepId: 'step-2', children: [{ reference: 'other-org/other-repo#9' }] }, { agent: env.execAgent() }), e => e.code === 'OWNER_SPLIT_CROSS_REPO_FORBIDDEN')
    assert.deepEqual(gh.readState().createdIssues, [])
  }
  {
    const gh = makeFakeGh(t, makeBaseState())
    const env = bootEnv(t, { gh, holdTicket: true })
    await assert.rejects(() => env.tool('hive_executor_split_issue').execute({ reference: PARENT_REF, stepId: 'step-2', children: [{ title: '子单', scope: 's', acceptance: 'a' }] }, { agent: env.execAgent() }), e => e.code === 'EXECUTOR_SPLIT_HELD')
    await assert.rejects(() => env.tool('hive_executor_split_issue').execute({ reference: PARENT_REF, stepId: 'step-2', children: [{ title: '子单', scope: 's', acceptance: 'a' }] }, { agent: env.execAgent(EXEC_SESSION, env.wtDir, { origin: 'subagent' }) }), e => e.code === 'WORK_RECORD_SESSION_REQUIRED')
    assert.deepEqual(gh.readState().createdIssues, [])
  }
  {
    const state = makeBaseState()
    state.omitBlockedByOnLink = true
    const gh = makeFakeGh(t, state)
    const env = bootEnv(t, { gh, ownerOnline: false })
    await assert.rejects(() => env.tool('hive_executor_split_issue').execute({ reference: PARENT_REF, stepId: 'step-2', children: [{ title: '子单', scope: '独立模块', acceptance: '独立验收', dependsOn: [DEP_REF] }] }, { agent: env.execAgent() }), e => e.code === 'EXECUTOR_SPLIT_READBACK_MISMATCH')
  }
})

test('hive_executor_split_issue 负责人离线如实报告 pending，并支持同范围收敛再拆分', async t => {
  const gh = makeFakeGh(t, makeBaseState())
  const env = bootEnv(t, { gh, ownerOnline: false })
  const tool = env.tool('hive_executor_split_issue')
  const first = await tool.execute({
    reference: PARENT_REF,
    stepId: 'step-2',
    children: [{
      title: '适配层子单',
      scope: '完成适配层基础封装',
      acceptance: '通过基础接口测试',
      dependsOn: [DEP_REF],
    }],
  }, { agent: env.execAgent() })
  assert.equal(first.verified, true)
  assert.equal(first.ownerNotification.status, 'pending')
  assert.equal(env.notices.length, 0)
})

test('hive_executor_split_issue 支持关联已有同仓未归属子单与丢回执远端去重，且不重复建单', async t => {
  // 关联已有同仓未归属子单 #51
  {
    const gh = makeFakeGh(t, makeBaseState({
      extraIssues: {
        51: { id: 'ISSUE_NODE_51', number: 51, title: '已有独立子模块', body: '承接解析逻辑，保持原单范围。', state: 'OPEN', url: 'https://github.com/acme-org/service-alpha/issues/51', author: 'alice', labels: [], createdAt: '2026-12-22T00:00:00Z', updatedAt: '2026-12-22T00:00:00Z', parent: null, subIssues: [], blockedBy: [], comments: [] },
      },
    }))
    const env = bootEnv(t, { gh, ownerOnline: true })
    const res = await env.tool('hive_executor_split_issue').execute({
      reference: PARENT_REF,
      stepId: 'step-2',
      children: [{ reference: EXISTING_CHILD_REF, dependsOn: [DEP_REF] }],
    }, { agent: env.execAgent() })
    assert.equal(res.verified, true)
    assert.equal(res.added.length, 1)
    assert.equal(res.added[0].key, REPO_KEY + '#51')
    assert.equal(res.added[0].created, false)
    assert.deepEqual(gh.readState().createdIssues, [])
    assert.deepEqual(gh.readState().subIssueLinks, [[50, 51]])
    assert.deepEqual(gh.readState().dependencyLinks, [[51, 40]])
    assert.equal(gh.readState().bodyEdits, 0)
    const intakes = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'intakes.json'), 'utf8')).intakes
    assert.equal(intakes.find(row => row.number === 51).bodyExcerpt, gh.readState().issues[51].body)
  }
  // 丢回执远端去重：远端父单下已存在带隐藏拆分标记的子单，本地尚未落账
  {
    const gh1 = makeFakeGh(t, makeBaseState())
    const env1 = bootEnv(t, { gh: gh1, ownerOnline: false })
    const spec = { title: '可去重适配器', scope: '仅封装 HTTP 客户端', acceptance: '单测通过', dependsOn: [DEP_REF] }
    const created = await env1.tool('hive_executor_split_issue').execute({ reference: PARENT_REF, stepId: 'step-2', children: [spec] }, { agent: env1.execAgent() })
    assert.equal(created.added.length, 1)
    // Simulate a fresh local state (lost receipt before local persistence) while keeping the same remote GitHub state
    const gh2State = gh1.readState()
    const gh2 = makeFakeGh(t, gh2State)
    const env2 = bootEnv(t, { gh: gh2, ownerOnline: false })
    const retried = await env2.tool('hive_executor_split_issue').execute({ reference: PARENT_REF, stepId: 'step-2', children: [spec] }, { agent: env2.execAgent() })
    assert.equal(retried.verified, true)
    assert.equal(retried.added.length, 0)
    assert.equal(retried.reused.length, 1)
    assert.equal(retried.reused[0].key, REPO_KEY + '#60')
    assert.deepEqual(gh2.readState().createdIssues, [60])
  }
})

test('hive_executor_split_issue 支持同范围收敛二级拆分并拒绝同名空转拆分', async t => {
  const gh = makeFakeGh(t, makeBaseState())
  const env = bootEnv(t, { gh, ownerOnline: true })
  const tool = env.tool('hive_executor_split_issue')
  const first = await tool.execute({
    reference: PARENT_REF,
    stepId: 'step-2',
    children: [{ title: '适配层子单', scope: '完成适配层基础封装', acceptance: '通过基础接口测试', dependsOn: [DEP_REF] }],
  }, { agent: env.execAgent() })
  assert.equal(first.verified, true)
  assert.equal(first.added[0].splitDepth, 1)

  // Seed child #60 unique plan comment and active execution record for convergent depth-2 split
  const childRef = parseIssueReference('acme-org/service-alpha#60')
  const childPlan = prepareIssuePlan(childRef, {
    goal: '拆解适配层子步骤',
    steps: [{ id: 'c-step-1', title: '独立校验器', status: 'in_progress' }],
  })
  const st = gh.readState()
  st.issues['60'].comments.push({
    id: 201, nodeId: 'IC_201', url: 'https://github.com/acme-org/service-alpha/issues/60#issuecomment-201',
    body: childPlan.markdown, author: 'alice', createdAt: '2026-12-29T05:05:00Z', updatedAt: '2026-12-29T05:05:00Z',
  })
  fs.writeFileSync(gh.stateFile, JSON.stringify(st, null, 2))
  // Reload plugin against the same stateDir after persisting child #60 execution record (realistic child session start)
  const execPath = path.join(env.stateDir, 'executions.json')
  const execDoc = JSON.parse(fs.readFileSync(execPath, 'utf8'))
  const childExecSession = 'session-exec-60'
  execDoc.executions.push({
    id: 'exec-60', spaceId: env.spaceId, repoKey: REPO_KEY, issueKey: childRef.key, owner: OWNER, repo: REPO, number: 60,
    dispatchId: 'disp-60', originalSessionId: childExecSession, sessionId: childExecSession,
    sessions: [{ sessionId: childExecSession, replaces: null, reason: 'initial', at: '2026-12-29T05:05:00Z' }],
    status: 'active', worktreePath: env.wtDir, branch: 'issue/60-sub',
    manualGate: null, deliveries: [], compaction: { count: 0 }, createdAt: '2026-12-29T05:05:00Z', updatedAt: '2026-12-29T05:05:00Z',
    seats: [{ id: 'seat-60', slotId: 'slot-60', status: 'held', acquiredAt: '2026-12-29T05:05:00Z', deliveryId: null, releasedAt: null, releaseCount: 0 }],
  })
  fs.writeFileSync(execPath, JSON.stringify(execDoc, null, 2))
  const tool2 = reloadPlugin(env, [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION, childExecSession])

  // Reject identical non-convergent title at depth >= 1
  await assert.rejects(
    () => tool2.execute({
      reference: 'acme-org/service-alpha#60',
      stepId: 'c-step-1',
      children: [{ title: '适配层子单', scope: '空转', acceptance: '无变化' }],
    }, { agent: env.execAgent(childExecSession) }),
    e => e.code === 'EXECUTOR_SPLIT_NOT_CONVERGENT',
  )

  // Allow convergent narrower split at depth 2 without re-approval
  const second = await tool2.execute({
    reference: 'acme-org/service-alpha#60',
    stepId: 'c-step-1',
    children: [{ title: '独立参数校验器', scope: '仅拆出参数校验纯函数', acceptance: '校验单测通过' }],
  }, { agent: env.execAgent(childExecSession) })
  assert.equal(second.verified, true)
  assert.equal(second.added.length, 1)
  assert.equal(second.added[0].splitDepth, 2)
  assert.deepEqual(gh.readState().createdIssues, [60, 61])
  assert.deepEqual(gh.readState().subIssueLinks, [[50, 60], [60, 61]])
  const intakes = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'intakes.json'), 'utf8')).intakes
  const child60Record = intakes.find(r => r.number === 60)
  assert.notEqual(child60Record.role, 'summary')
  assert.equal(child60Record.bodyExcerpt, gh.readState().issues[60].body)
})

test('hive_executor_split_issue 缺失或歧义计划评论均拒绝写入，且忽略模型传入的策略覆盖参数', async t => {
  // Missing plan comment
  {
    const gh = makeFakeGh(t, makeBaseState({ planComment: false }))
    const env = bootEnv(t, { gh })
    await assert.rejects(
      () => env.tool('hive_executor_split_issue').execute({
        reference: PARENT_REF, stepId: 'step-2', children: [{ title: '子单', scope: 's', acceptance: 'a' }],
      }, { agent: env.execAgent() }),
      e => e.code === 'PLAN_NOT_FOUND',
    )
    assert.deepEqual(gh.readState().createdIssues, [])
  }
  // Ambiguous duplicate plan comments
  {
    const st = makeBaseState({ planComment: true })
    st.issues['50'].comments.push({ ...st.issues['50'].comments[0], id: 102, nodeId: 'IC_102', url: 'https://github.com/acme-org/service-alpha/issues/50#issuecomment-102' })
    const gh = makeFakeGh(t, st)
    const env = bootEnv(t, { gh })
    await assert.rejects(
      () => env.tool('hive_executor_split_issue').execute({
        reference: PARENT_REF, stepId: 'step-2', children: [{ title: '子单', scope: 's', acceptance: 'a' }],
      }, { agent: env.execAgent() }),
      e => e.code === 'PLAN_AMBIGUOUS',
    )
    assert.deepEqual(gh.readState().createdIssues, [])
  }
  // Model-supplied policy/authorized overrides cannot bypass host workRecordPolicy prohibition
  {
    const gh = makeFakeGh(t, makeBaseState())
    const env = bootEnv(t, {
      gh,
      workRecordPolicy: { prohibitions: [{ scope: 'issue', target: 'acme-org/service-alpha#50', action: 'work-comment', reason: '策略禁止写操作' }] },
    })
    const res = await env.tool('hive_executor_split_issue').execute({
      reference: PARENT_REF, stepId: 'step-2',
      policy: { prohibitions: [] },
      authorized: true,
      publishAllowed: true,
      children: [{ title: '子单', scope: 's', acceptance: 'a' }],
    }, { agent: env.execAgent() })
    assert.equal(res.status, 'prohibited')
    assert.equal(res.wrote, false)
    assert.deepEqual(gh.readState().createdIssues, [])
  }
})

function reloadPlugin(env, sessionIds = [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION], bumpMs = 4000) {
  env.dispose()
  const captured = []
  const noop = () => {}
  const workspace = { id: 'ws-alpha', path: env.repoDir, title: REPO, sessionIds }
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { get: id => id === 'ws-alpha' ? workspace : undefined, list: () => [workspace] },
    workingDirectory: { get: () => env.wtDir },
    agents: { get: sid => sid === OWNER_SESSION ? { status: 'idle', inject: msg => env.notices.push({ sid, msg }) } : undefined },
    sessionController: {}, sessions: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: noop }, userQuestions: {},
  }
  const ctx = { get: name => stubs[name], on: noop, emit: noop, effect: env.effect, reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, workspaceRegistry: stubs.workspaceRegistry, agents: stubs.agents, inject: (_deps, cb) => cb(ctx) }
  apply(ctx, { stateDir: env.stateDir, pollEnabled: false })
  const lf = path.join(env.stateDir, 'lifecycle.json')
  const gate = openLifecycleGate(lf)
  gate.recordReconciliation({ report: { entries: [] } })
  gate.manualResume()
  const next = new Date(Date.now() + bumpMs)
  fs.utimesSync(lf, next, next)
  return captured.find(d => d.name === 'hive_executor_split_issue')
}

test('Q42：不附加本地拆单层级上限，支持深于三层的收敛拆分，并拒绝同范围空转', async t => {
  const gh = makeFakeGh(t, makeBaseState())
  const env = bootEnv(t, { gh, ownerOnline: true })
  const levels = [
    { parentNum: 50, session: EXEC_SESSION, stepId: 'step-2', title: '一级适配层', scope: '完成 HTTP 适配层封装', acceptance: '适配层单测通过', expectedDepth: 1 },
    { parentNum: 60, session: 'session-exec-60', stepId: 'd1-s1', title: '二级请求编解码', scope: '拆出请求编解码模块', acceptance: '编解码单测通过', expectedDepth: 2 },
    { parentNum: 61, session: 'session-exec-61', stepId: 'd2-s1', title: '三级头字段校验', scope: '拆出头字段校验纯函数', acceptance: '头校验单测通过', expectedDepth: 3 },
    { parentNum: 62, session: 'session-exec-62', stepId: 'd3-s1', title: '四级超时值归一化', scope: '拆出超时值归一化边界函数', acceptance: '超时归一化单测通过', expectedDepth: 4 },
  ]
  const allSessions = [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION]
  for (let i = 0; i < levels.length; i += 1) {
    const lv = levels[i]
    let tool = env.tool('hive_executor_split_issue')
    if (i > 0) {
      allSessions.push(lv.session)
      const pRef = parseIssueReference(OWNER + '/' + REPO + '#' + lv.parentNum)
      const pPlan = prepareIssuePlan(pRef, { goal: '收敛子单', steps: [{ id: lv.stepId, title: lv.title, status: 'in_progress' }] })
      const st = gh.readState()
      st.issues[String(lv.parentNum)].comments.push({
        id: 300 + i, nodeId: 'IC_' + (300 + i), url: pRef.url + '#issuecomment-' + (300 + i),
        body: pPlan.markdown, author: 'alice', createdAt: '2026-12-29T05:05:00Z', updatedAt: '2026-12-29T05:05:00Z',
      })
      fs.writeFileSync(gh.stateFile, JSON.stringify(st, null, 2))
      const execPath = path.join(env.stateDir, 'executions.json')
      const execDoc = JSON.parse(fs.readFileSync(execPath, 'utf8'))
      execDoc.executions.push({
        id: 'exec-' + lv.parentNum, spaceId: env.spaceId, repoKey: REPO_KEY, issueKey: pRef.key, owner: OWNER, repo: REPO, number: lv.parentNum,
        dispatchId: 'disp-' + lv.parentNum, originalSessionId: lv.session, sessionId: lv.session,
        sessions: [{ sessionId: lv.session, replaces: null, reason: 'initial', at: '2026-12-29T05:05:00Z' }],
        status: 'active', worktreePath: env.wtDir, branch: 'issue/' + lv.parentNum + '-sub',
        manualGate: null, deliveries: [], compaction: { count: 0 }, createdAt: '2026-12-29T05:05:00Z', updatedAt: '2026-12-29T05:05:00Z',
        seats: [{ id: 'seat-' + lv.parentNum, slotId: 'slot-' + lv.parentNum, status: 'held', acquiredAt: '2026-12-29T05:05:00Z', deliveryId: null, releasedAt: null, releaseCount: 0 }],
      })
      fs.writeFileSync(execPath, JSON.stringify(execDoc, null, 2))
      tool = reloadPlugin(env, allSessions, 4000 + i * 2000)
      if (i === 3) {
        // Reject same-scope non-convergent split at depth 3 before allowing narrower depth 4 split
        await assert.rejects(
          () => tool.execute({
            reference: OWNER + '/' + REPO + '#' + lv.parentNum,
            stepId: lv.stepId,
            children: [{ title: '换名但同范围', scope: levels[i - 1].scope, acceptance: '空转' }],
          }, { agent: env.execAgent(lv.session) }),
          e => e.code === 'EXECUTOR_SPLIT_NOT_CONVERGENT',
        )
      }
    }
    const res = await tool.execute({
      reference: OWNER + '/' + REPO + '#' + lv.parentNum,
      stepId: lv.stepId,
      children: [{ title: lv.title, scope: lv.scope, acceptance: lv.acceptance }],
    }, { agent: env.execAgent(lv.session) })
    assert.equal(res.verified, true)
    assert.equal(res.added.length, 1)
    assert.equal(res.added[0].splitDepth, lv.expectedDepth)
  }
  assert.deepEqual(gh.readState().createdIssues, [60, 61, 62, 63])
  assert.deepEqual(gh.readState().subIssueLinks, [[50, 60], [60, 61], [61, 62], [62, 63]])
})

test('GitHub 限制导致建单成功但挂父失败时保留已建单记录，重试不重复建单并完成挂父', async t => {
  const st = makeBaseState()
  st.failAddSubIssueOnce = true
  const gh = makeFakeGh(t, st)
  const env = bootEnv(t, { gh, ownerOnline: true })
  const tool = env.tool('hive_executor_split_issue')
  const payload = {
    reference: PARENT_REF,
    stepId: 'step-2',
    children: [{ title: '受限挂父子单', scope: '仅拆出限流重试工具', acceptance: '重试单测通过', dependsOn: [DEP_REF] }],
  }
  await assert.rejects(
    () => tool.execute(payload, { agent: env.execAgent() }),
    e => {
      assert.equal(e.code, 'ISSUE_SUBISSUE_LINK_FAILED')
      assert.match(e.message, /Maximum sub-issue depth exceeded/)
      assert.equal(e.createdIssue?.ref?.key, REPO_KEY + '#60')
      assert.deepEqual(e.createdIssues, [REPO_KEY + '#60'])
      return true
    },
  )
  const intakesAfterFail = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'intakes.json'), 'utf8')).intakes
  const rootAfterFail = intakesAfterFail.find(r => r.number === 50)
  const pendingEntries = (rootAfterFail.activity || []).filter(a => a.type === 'executor-split-pending')
  assert.ok(pendingEntries.some(a => a.detail.stage === 'create-intent' && a.detail.childKey === null), 'must persist pre-create intent before calling gh issue create')
  const pendingEntry = pendingEntries.find(a => a.detail.stage === 'created-unlinked')
  assert.ok(pendingEntry, 'must persist created-unlinked child record on failure')
  assert.equal(pendingEntry.detail.childKey, REPO_KEY + '#60')
  assert.deepEqual(gh.readState().createdIssues, [60])
  assert.deepEqual(gh.readState().subIssueLinks, [])

  // Retry: must NOT create issue #61; must reuse #60, link parent/child + dep, and pass bidirectional readback
  const retried = await tool.execute(payload, { agent: env.execAgent() })
  assert.equal(retried.verified, true)
  assert.equal(retried.added.length, 0)
  assert.equal(retried.reused.length, 1)
  assert.equal(retried.reused[0].key, REPO_KEY + '#60')
  assert.deepEqual(gh.readState().createdIssues, [60])
  assert.deepEqual(gh.readState().subIssueLinks, [[50, 60]])
  assert.deepEqual(gh.readState().dependencyLinks, [[60, 40]])
})

test('读取既有子单失败或分页截断缺少游标时 fail-closed 不建单；同批重复子单拒绝写入', async t => {
  // Existing sub-issue read failure must NOT be treated as absent
  {
    const st = makeBaseState({
      extraIssues: {
        51: { id: 'ISSUE_NODE_51', number: 51, title: '已有子单', body: '已有子单正文', state: 'OPEN', url: 'https://github.com/acme-org/service-alpha/issues/51', author: 'alice', labels: [], createdAt: '2026-12-22T00:00:00Z', updatedAt: '2026-12-22T00:00:00Z', parent: 50, subIssues: [], blockedBy: [], comments: [] },
      },
    })
    st.issues['50'].subIssues = [51]
    st.failViewIssues = [51]
    const gh = makeFakeGh(t, st)
    const env = bootEnv(t, { gh })
    await assert.rejects(
      () => env.tool('hive_executor_split_issue').execute({
        reference: PARENT_REF, stepId: 'step-2',
        children: [{ title: '新子单', scope: '独立范围', acceptance: '独立验收' }],
      }, { agent: env.execAgent() }),
      e => e.code === 'EXECUTOR_SPLIT_READ_FAILED',
    )
    assert.deepEqual(gh.readState().createdIssues, [])
  }
  // Truncated sub-issues without cursor must fail closed
  {
    const st = makeBaseState()
    st.truncateSubIssuesNoCursor = 50
    const gh = makeFakeGh(t, st)
    const env = bootEnv(t, { gh })
    await assert.rejects(
      () => env.tool('hive_executor_split_issue').execute({
        reference: PARENT_REF, stepId: 'step-2',
        children: [{ title: '新子单', scope: '独立范围', acceptance: '独立验收' }],
      }, { agent: env.execAgent() }),
      e => e.code === 'EXECUTOR_SPLIT_READ_FAILED',
    )
    assert.deepEqual(gh.readState().createdIssues, [])
  }
  // Same-batch dedupe: identical title+scope even with different explicit dedupeKey
  {
    const gh = makeFakeGh(t, makeBaseState())
    const env = bootEnv(t, { gh })
    await assert.rejects(
      () => env.tool('hive_executor_split_issue').execute({
        reference: PARENT_REF, stepId: 'step-2',
        children: [
          { title: '重复模块', scope: '相同范围', acceptance: 'a', dedupeKey: 'k1' },
          { title: '重复模块', scope: '相同范围', acceptance: 'b', dedupeKey: 'k2' },
        ],
      }, { agent: env.execAgent() }),
      e => e.code === 'OWNER_SPLIT_DUPLICATE_CHILD',
    )
    assert.deepEqual(gh.readState().createdIssues, [])
  }
})

test('继承授权走真实 verifyStartAuthorization：批次交办无证明、根单撤销或暂停、未开工均拒绝且不写 GitHub', async t => {
  // Batch handoff record with startIntent.requested=true but NO valid transient WeakMap proof -> BATCH_PROOF_REQUIRED
  {
    const gh = makeFakeGh(t, makeBaseState())
    const env = bootEnv(t, { gh })
    const intakesFile = path.join(env.stateDir, 'intakes.json')
    const raw = JSON.parse(fs.readFileSync(intakesFile, 'utf8'))
    raw.planHandoffs = [{
      planId: 'plan-1', spaceId: env.spaceId, mainSessionId: MAIN_SESSION,
      registeredAt: '2026-12-28T00:00:00Z',
      plan: { version: 1, items: [{ key: REPO_KEY + '#50' }] },
      issueKeys: [REPO_KEY + '#50'],
    }]
    fs.writeFileSync(intakesFile, JSON.stringify(raw, null, 2))
    const tool = reloadPlugin(env, [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION], 6000)
    await assert.rejects(
      () => tool.execute({
        reference: PARENT_REF, stepId: 'step-2',
        children: [{ title: '无证明子单', scope: '独立模块', acceptance: '独立验收' }],
      }, { agent: env.execAgent() }),
      e => e.code === 'BATCH_PROOF_REQUIRED',
    )
    assert.deepEqual(gh.readState().createdIssues, [])
  }
  // Parent start revoked -> rejected before any GitHub write
  {
    const gh = makeFakeGh(t, makeBaseState())
    const env = bootEnv(t, { gh })
    const intakesFile = path.join(env.stateDir, 'intakes.json')
    const raw = JSON.parse(fs.readFileSync(intakesFile, 'utf8'))
    raw.intakes[0].startIntent.revoked = true
    fs.writeFileSync(intakesFile, JSON.stringify(raw, null, 2))
    const tool = reloadPlugin(env, [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION], 8000)
    await assert.rejects(
      () => tool.execute({
        reference: PARENT_REF, stepId: 'step-2',
        children: [{ title: '已撤销子单', scope: '独立模块', acceptance: '独立验收' }],
      }, { agent: env.execAgent() }),
      e => e.code === 'WORK_RECORD_AUTHORIZATION_REVOKED',
    )
    assert.deepEqual(gh.readState().createdIssues, [])
  }
  // Parent intake hold -> rejected before any GitHub write
  {
    const gh = makeFakeGh(t, makeBaseState())
    const env = bootEnv(t, { gh, intakeHold: true })
    await assert.rejects(
      () => env.tool('hive_executor_split_issue').execute({
        reference: PARENT_REF, stepId: 'step-2',
        children: [{ title: '已暂停子单', scope: '独立模块', acceptance: '独立验收' }],
      }, { agent: env.execAgent() }),
      e => e.code === 'WORK_RECORD_AUTHORIZATION_REVOKED',
    )
    assert.deepEqual(gh.readState().createdIssues, [])
  }
})

test('建单回执完全丢失（已建单但无 URL）时保留意图与不确定状态，跨重启重试先核对回填且创建次数仍为 1', async t => {
  const st = makeBaseState()
  st.dropCreateUrlOnce = true
  const gh = makeFakeGh(t, st)
  const env = bootEnv(t, { gh, ownerOnline: true })
  const tool = env.tool('hive_executor_split_issue')
  const payload = {
    reference: PARENT_REF,
    stepId: 'step-2',
    children: [{ title: '丢回执适配子单', scope: '仅拆出丢回执测试适配器', acceptance: '适配器单测通过', dependsOn: [DEP_REF] }],
  }
  await assert.rejects(
    () => tool.execute(payload, { agent: env.execAgent() }),
    e => e.code === 'ISSUE_CREATE_INVALID',
  )
  const afterFail = gh.readState()
  assert.deepEqual(afterFail.createdIssues, [60], 'fake gh must have actually created #60 before dropping URL')
  assert.deepEqual(afterFail.subIssueLinks, [], '#60 must not be linked to parent yet')
  const intakesAfterFail = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'intakes.json'), 'utf8')).intakes
  const rootAfterFail = intakesAfterFail.find(r => r.number === 50)
  const pendings = (rootAfterFail.activity || []).filter(a => a.type === 'executor-split-pending')
  assert.ok(pendings.some(a => a.detail.stage === 'create-intent' && a.detail.childKey === null), 'must persist pre-create intent without childKey')
  assert.ok(pendings.some(a => a.detail.stage === 'create-uncertain' && a.detail.childKey === null), 'must persist create-uncertain without childKey')

  // Simulate full process restart: reload plugin against the same stateDir
  const toolAfterRestart = reloadPlugin(env, [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION], 6000)
  const retried = await toolAfterRestart.execute(payload, { agent: env.execAgent() })
  assert.equal(retried.verified, true)
  assert.equal(retried.added.length, 0)
  assert.equal(retried.reused.length, 1)
  assert.equal(retried.reused[0].key, REPO_KEY + '#60')
  const afterRetry = gh.readState()
  assert.deepEqual(afterRetry.createdIssues, [60], 'must NOT create a duplicate issue after restart')
  assert.deepEqual(afterRetry.subIssueLinks, [[50, 60]])
  assert.deepEqual(afterRetry.dependencyLinks, [[60, 40]])
  assert.equal(afterRetry.commentPatches.length, 1)
  const intakesAfterRetry = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'intakes.json'), 'utf8')).intakes
  const rootAfterRetry = intakesAfterRetry.find(r => r.number === 50)
  assert.ok((rootAfterRetry.activity || []).some(a => a.type === 'executor-split-pending' && a.detail.stage === 'reconciled-from-marker' && a.detail.childKey === REPO_KEY + '#60'))
})

test('create-uncertain 核对未果、存在歧义或查询失败时均保持待核实且不可重发建单', async t => {
  const payload = {
    reference: PARENT_REF,
    stepId: 'step-2',
    children: [{ title: '结果不明子单', scope: '仅拆出未知状态模块', acceptance: '单测通过' }],
  }
  const seedUncertain = (env, title, scope, dedupeKeyOverride = null) => {
    const intakesFile = path.join(env.stateDir, 'intakes.json')
    const raw = JSON.parse(fs.readFileSync(intakesFile, 'utf8'))
    const root = raw.intakes.find(r => r.number === 50)
    const digest = dedupeKeyOverride
    root.activity.push({
      type: 'executor-split-pending',
      at: '2026-12-29T05:00:00Z',
      sessionId: EXEC_SESSION,
      detail: {
        parentKey: REPO_KEY + '#50', stepId: 'step-2', dedupeKey: digest,
        childKey: null, childUrl: null, stage: 'create-uncertain',
        intentAt: '2026-12-29T05:00:00Z', title,
        marker: { parentKey: REPO_KEY + '#50', stepId: 'step-2', dedupeKey: digest },
        reason: 'timeout',
      },
    })
    fs.writeFileSync(intakesFile, JSON.stringify(raw, null, 2))
  }
  const cryptoMod = await import('node:crypto')
  const dk = 'dk-' + cryptoMod.createHash('sha256').update(JSON.stringify({
    parentKey: REPO_KEY + '#50', stepId: 'step-2', title: '结果不明子单', scope: '仅拆出未知状态模块',
  })).digest('hex').slice(0, 16)

  // A: 0 matches found -> EXECUTOR_SPLIT_RECONCILE_PENDING, no create
  {
    const gh = makeFakeGh(t, makeBaseState())
    const env = bootEnv(t, { gh })
    seedUncertain(env, '结果不明子单', '仅拆出未知状态模块', dk)
    const tool = reloadPlugin(env, [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION], 6000)
    await assert.rejects(
      () => tool.execute(payload, { agent: env.execAgent() }),
      e => e.code === 'EXECUTOR_SPLIT_RECONCILE_PENDING',
    )
    assert.deepEqual(gh.readState().createdIssues, [])
  }
  // B: 2 ambiguous matches with identical marker -> EXECUTOR_SPLIT_RECONCILE_AMBIGUOUS, no create
  {
    const markerBody = '<!-- ghost-hive-executor-split v1 parent=' + REPO_KEY + '#50 step=step-2 key=' + dk + ' depth=1 -->'
    const gh = makeFakeGh(t, makeBaseState({
      extraIssues: {
        51: { id: 'ISSUE_NODE_51', number: 51, title: '候选A', body: markerBody, state: 'OPEN', url: 'https://github.com/acme-org/service-alpha/issues/51', author: 'alice', labels: [], createdAt: '2026-12-29T05:01:00Z', updatedAt: '2026-12-29T05:01:00Z', parent: null, subIssues: [], blockedBy: [], comments: [] },
        52: { id: 'ISSUE_NODE_52', number: 52, title: '候选B', body: markerBody, state: 'OPEN', url: 'https://github.com/acme-org/service-alpha/issues/52', author: 'alice', labels: [], createdAt: '2026-12-29T05:02:00Z', updatedAt: '2026-12-29T05:02:00Z', parent: null, subIssues: [], blockedBy: [], comments: [] },
      },
    }))
    const env = bootEnv(t, { gh })
    seedUncertain(env, '结果不明子单', '仅拆出未知状态模块', dk)
    const tool = reloadPlugin(env, [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION], 8000)
    await assert.rejects(
      () => tool.execute(payload, { agent: env.execAgent() }),
      e => e.code === 'EXECUTOR_SPLIT_RECONCILE_AMBIGUOUS',
    )
    assert.deepEqual(gh.readState().createdIssues, [])
  }
  // C: repository.issues GraphQL read failure -> EXECUTOR_SPLIT_RECONCILE_PENDING, no create
  {
    const st = makeBaseState()
    st.failListIssues = true
    const gh = makeFakeGh(t, st)
    const env = bootEnv(t, { gh })
    seedUncertain(env, '结果不明子单', '仅拆出未知状态模块', dk)
    const tool = reloadPlugin(env, [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION], 10000)
    await assert.rejects(
      () => tool.execute(payload, { agent: env.execAgent() }),
      e => e.code === 'EXECUTOR_SPLIT_RECONCILE_PENDING',
    )
    assert.deepEqual(gh.readState().createdIssues, [])
  }
})

test('创建前无法持久化意图则不发建单请求；preWrite 失败标记 create-not-sent 可安全重试', async t => {
  const makeDirectOptions = (env, gh, overrides = {}) => {
    const hiveStore = openHiveStore(path.join(env.stateDir, 'spaces.json'))
    const intakeStore = openIntakeStore(path.join(env.stateDir, 'intakes.json'))
    const execDoc = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'executions.json'), 'utf8'))
    const executionStore = { getByIssue: (rk, num) => execDoc.executions.find(e => e.repoKey === rk && e.number === num) ?? null }
    const ws = { id: 'ws-alpha', path: env.repoDir, title: REPO, sessionIds: [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION] }
    return {
      listSpaces: () => hiveStore.listSpaces({ includeArchived: true }),
      workspaceRegistry: { get: id => id === 'ws-alpha' ? ws : undefined, list: () => [ws] },
      workingDirectory: { get: () => env.wtDir },
      intakeStore,
      executionStore,
      exec: execFileAsync,
      env: gh.env(),
      ghPath: gh.ghPath,
      agent: env.execAgent(),
      reference: PARENT_REF,
      stepId: 'step-2',
      children: [{ title: '意图持久化校验子单', scope: '仅校验创建前写意图', acceptance: '单测通过' }],
      ...overrides,
    }
  }
  // Persist failure before create -> EXECUTOR_SPLIT_PERSIST_FAILED, createSubIssue never called
  {
    const gh = makeFakeGh(t, makeBaseState())
    const env = bootEnv(t, { gh })
    let createCalls = 0
    const base = makeDirectOptions(env, gh)
    const brokenStore = { ...base.intakeStore, recordActivity: () => { throw new Error('disk full') } }
    await assert.rejects(
      () => executeExecutorSplitIssue({
        ...base,
        intakeStore: brokenStore,
        createSubIssue: async () => { createCalls += 1; throw new Error('should never run') },
      }),
      e => e.code === 'EXECUTOR_SPLIT_PERSIST_FAILED',
    )
    assert.equal(createCalls, 0)
    assert.deepEqual(gh.readState().createdIssues, [])
  }
  // preWrite=true (e.g. AUTH_ROUTE_UNSUPPORTED before spawning gh) -> create-not-sent, next retry succeeds once
  {
    const gh = makeFakeGh(t, makeBaseState())
    const env = bootEnv(t, { gh })
    let attempt = 0
    const base = makeDirectOptions(env, gh)
    const createSubIssue = async args => {
      attempt += 1
      if (attempt === 1) {
        const err = new Error('auth route unsupported')
        err.code = 'AUTH_ROUTE_UNSUPPORTED'
        err.preWrite = true
        throw err
      }
      const ref = parseIssueReference(PARENT_REF)
      const st = gh.readState()
      const num = st.nextIssue++
      const url = 'https://github.com/' + OWNER + '/' + REPO + '/issues/' + num
      st.issues[String(num)] = { id: 'ISSUE_NODE_' + num, number: num, title: args.title, body: args.body, state: 'OPEN', url, author: 'alice', labels: [], createdAt: '2026-12-29T05:00:00Z', updatedAt: '2026-12-29T05:00:00Z', parent: ref.number, subIssues: [], blockedBy: [], comments: [] }
      st.issues['50'].subIssues.push(num)
      st.createdIssues.push(num)
      st.subIssueLinks.push([50, num])
      fs.writeFileSync(gh.stateFile, JSON.stringify(st, null, 2))
      return { ref: parseIssueReference(url), url, linked: true, parentKey: ref.key }
    }
    await assert.rejects(
      () => executeExecutorSplitIssue({ ...base, createSubIssue }),
      e => e.code === 'AUTH_ROUTE_UNSUPPORTED',
    )
    const intakes1 = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'intakes.json'), 'utf8')).intakes
    assert.equal(intakes1.find(r => r.number === 50).activity.at(-1).detail.stage, 'create-not-sent')
    const ok = await executeExecutorSplitIssue({ ...base, createSubIssue })
    assert.equal(ok.verified, true)
    assert.equal(ok.added.length, 1)
    assert.deepEqual(gh.readState().createdIssues, [60])
  }
})

test('批内后续写前发生暂停或撤销时立即停止，不再继续创建下一子单或追加依赖', async t => {
  // Real public tool: lifecycle paused by subprocess after creating child #60
  {
    const st = makeBaseState()
    const gh = makeFakeGh(t, st)
    const env = bootEnv(t, { gh })
    const saved = gh.readState()
    saved.pauseLifecycleAfterCreate = path.join(env.stateDir, 'lifecycle.json')
    fs.writeFileSync(gh.stateFile, JSON.stringify(saved, null, 2))
    await assert.rejects(
      () => env.tool('hive_executor_split_issue').execute({
        reference: PARENT_REF,
        stepId: 'step-2',
        children: [
          { title: '批内第一子单', scope: '模块 A', acceptance: 'A 单测通过', dependsOn: [DEP_REF] },
          { title: '批内第二子单', scope: '模块 B', acceptance: 'B 单测通过' },
        ],
      }, { agent: env.execAgent() }),
      e => {
        assert.equal(e.code, 'EXECUTOR_SPLIT_CONTEXT_CHANGED')
        assert.deepEqual(e.createdIssues, [REPO_KEY + '#60'])
        return true
      },
    )
    const after = gh.readState()
    assert.deepEqual(after.createdIssues, [60], 'child #61 must NOT be created after pause')
    assert.deepEqual(after.dependencyLinks, [], 'dep link on #60 must NOT be executed after pause')
  }
  // In-process revocation between child #60 create and subsequent dependency/child #61 writes
  {
    const gh = makeFakeGh(t, makeBaseState())
    const env = bootEnv(t, { gh })
    const hiveStore = openHiveStore(path.join(env.stateDir, 'spaces.json'))
    const intakeStore = openIntakeStore(path.join(env.stateDir, 'intakes.json'))
    const execDoc = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'executions.json'), 'utf8'))
    const executionStore = { getByIssue: (rk, num) => execDoc.executions.find(e => e.repoKey === rk && e.number === num) ?? null }
    const ws = { id: 'ws-alpha', path: env.repoDir, title: REPO, sessionIds: [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION] }
    let revoked = false
    const wrappedIntake = {
      ...intakeStore,
      getTakeover: r => {
        const rec = intakeStore.getTakeover(r)
        if (rec && revoked && rec.number === 50) return { ...rec, startIntent: { ...(rec.startIntent ?? {}), requested: true, revoked: true } }
        return rec
      },
    }
    let createdCount = 0
    let depCount = 0
    await assert.rejects(
      () => executeExecutorSplitIssue({
        listSpaces: () => hiveStore.listSpaces({ includeArchived: true }),
        workspaceRegistry: { get: id => id === 'ws-alpha' ? ws : undefined, list: () => [ws] },
        workingDirectory: { get: () => env.wtDir },
        intakeStore: wrappedIntake,
        executionStore,
        exec: execFileAsync,
        env: gh.env(),
        ghPath: gh.ghPath,
        agent: env.execAgent(),
        reference: PARENT_REF,
        stepId: 'step-2',
        children: [
          { title: '撤销前第一子单', scope: '模块 A', acceptance: 'A 单测通过', dependsOn: [DEP_REF] },
          { title: '撤销后第二子单', scope: '模块 B', acceptance: 'B 单测通过' },
        ],
        createSubIssue: async args => {
          createdCount += 1
          revoked = true
          const url = 'https://github.com/' + OWNER + '/' + REPO + '/issues/60'
          return { ref: parseIssueReference(url), url, linked: true, parentKey: REPO_KEY + '#50' }
        },
        addIssueDependency: async () => { depCount += 1; throw new Error('must not add dependency after revoke') },
      }),
      e => {
        assert.equal(e.code, 'WORK_RECORD_AUTHORIZATION_REVOKED')
        assert.deepEqual(e.createdIssues, [REPO_KEY + '#60'])
        return true
      },
    )
    assert.equal(createdCount, 1)
    assert.equal(depCount, 0)
  }
})
