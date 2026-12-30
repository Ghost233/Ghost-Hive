import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
const execFileAsync = promisify(execFile)
import {
  readGitHubBlockingIssuesPage,
  removeGitHubIssueDependency,
  closeGitHubIssue,
} from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openOwnerArrangementStore } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement-store.js'
import { createOwnerArrangement } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement.js'
import { openExecutionPrStore } from '../../plugin/dsh-ghost-hive/lib/execution-pr-store.js'
import {
  openWorkRecordStore,
  prepareIssuePlan,
  executeExecutorSplitIssue,
  executeReplaceSplitIssue,
  renderReplaceSplitResult,
} from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'

const OWNER = 'acme'
const REPO_NAME = 'widgets'
const REPO = OWNER + '/' + REPO_NAME
const REPO_KEY = 'github.com/' + REPO
const issueUrl = n => `https://github.com/${REPO}/issues/${n}`
const refOf = n => ({ host: 'github.com', owner: OWNER, repo: REPO_NAME, repoKey: REPO_KEY, number: n, key: `${REPO_KEY}#${n}`, url: issueUrl(n) })

const FAKE_GH = [
  "const fs = require('node:fs')",
  "const path = require('node:path')",
  "const stateFile = process.env.FAKE_GH_STATE || path.join(__dirname, 'gh-state.json')",
  "const lockDir = stateFile + '.lock'",
  "const acquireLock = () => { const deadline = Date.now() + 3000; while (true) { try { fs.mkdirSync(lockDir); return } catch (e) { if (e.code !== 'EEXIST' || Date.now() > deadline) throw e; const t = Date.now() + 5; while (Date.now() < t) {} } } }",
  "const releaseLock = () => { try { fs.rmdirSync(lockDir) } catch {} }",
  "const loadState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
  "const saveState = s => { const tmp = stateFile + '.' + process.pid + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(s, null, 2)); fs.renameSync(tmp, stateFile) }",
  "acquireLock()",
  "process.on('exit', releaseLock)",
  "const state = loadState()",
  "const save = () => { saveState(state); releaseLock() }",
  "const args = process.argv.slice(2)",
  "state.calls.push(args)",
  "const out = v => { save(); process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v)); process.exit(0) }",
  "const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null }",
  "if (args[0] === 'auth' && args[1] === 'status') out('')",
  "if (args[0] === 'api' && args.includes('user')) out(args.includes('--jq') ? (state.viewer || 'bot-dev') : { login: state.viewer || 'bot-dev' })",
  "if (args[0] === 'api' && args.includes('repos/' + state.repo)) out({ full_name: state.repo, private: false, archived: false, disabled: false, permissions: state.permissions || { pull: true, push: true, triage: true, maintain: true } })",
  "if (args[0] === 'api' && args[1] === 'graphql') {",
  "  const query = args.find(a => a.startsWith('query='))?.slice(6) || ''",
  "  const fieldVal = prefix => { const f = args.find(a => a.startsWith(prefix)); return f ? f.slice(prefix.length) : null }",
  "  if (query.includes('addSubIssue')) {",
  "    const issueId = fieldVal('issueId=')",
  "    const subId = fieldVal('subIssueId=')",
  "    const p = Object.values(state.issues).find(x => x.id === issueId)",
  "    const c = Object.values(state.issues).find(x => x.id === subId)",
  "    if (!p || !c) { process.stderr.write('missing node\\n'); process.exit(1) }",
  "    if (!p.subIssues.includes(c.number)) p.subIssues.push(c.number)",
  "    c.parent = p.number",
  "    state.subLinks.push([p.number, c.number])",
  "    out({ data: { addSubIssue: { issue: { number: p.number, subIssues: { totalCount: p.subIssues.length } } } } })",
  "  }",
  "  if (query.includes('removeBlockedBy')) {",
  "    const issueId = fieldVal('issueId=')",
  "    const blockingId = fieldVal('blockingIssueId=')",
  "    const iss = Object.values(state.issues).find(x => x.id === issueId)",
  "    const blocker = Object.values(state.issues).find(x => x.id === blockingId)",
  "    if (!iss || !blocker) { process.stderr.write('missing node\\n'); process.exit(1) }",
  "    if (state.failRemoveBlockedByOnce) { state.failRemoveBlockedByOnce = false; save(); process.stderr.write('simulated removeBlockedBy failure\\n'); process.exit(1) }",
  "    if (!state.skipRemoveBlockedByMutation) {",
  "      iss.blockedBy = iss.blockedBy.filter(n => n !== blocker.number)",
  "      blocker.blocking = (blocker.blocking || []).filter(n => n !== iss.number)",
  "    }",
  "    state.removedDependencyLinks.push([iss.number, blocker.number])",
  "    out({ data: { removeBlockedBy: { issue: { number: iss.number, blockedBy: { totalCount: iss.blockedBy.length } }, blockingIssue: { number: blocker.number } } } })",
  "  }",
  "  if (query.includes('addBlockedBy')) {",
  "    const issueId = fieldVal('issueId=')",
  "    const blockingId = fieldVal('blockingIssueId=')",
  "    const iss = Object.values(state.issues).find(x => x.id === issueId)",
  "    const blocker = Object.values(state.issues).find(x => x.id === blockingId)",
  "    if (!iss || !blocker) { process.stderr.write('missing node\\n'); process.exit(1) }",
  "    if (state.failAddBlockedByOnce) { state.failAddBlockedByOnce = false; save(); process.stderr.write('simulated addBlockedBy failure\\n'); process.exit(1) }",
  "    if (!iss.blockedBy.includes(blocker.number)) iss.blockedBy.push(blocker.number)",
  "    blocker.blocking = blocker.blocking || []",
  "    if (!blocker.blocking.includes(iss.number)) blocker.blocking.push(iss.number)",
  "    state.dependencyLinks.push([iss.number, blocker.number])",
  "    out({ data: { addBlockedBy: { issue: { number: iss.number, blockedBy: { totalCount: iss.blockedBy.length } }, blockingIssue: { number: blocker.number } } } })",
  "  }",
  "  if (query.includes('parent:issue') && query.includes('child:issue')) {",
  "    const pNum = Number(fieldVal('issue='))",
  "    const cNum = Number(fieldVal('sub='))",
  "    const p = state.issues[pNum]; const c = state.issues[cNum]",
  "    if (!p || !c) { process.stderr.write('missing issue\\n'); process.exit(1) }",
  "    out({ data: { repository: { parent: { id: p.id }, child: { id: c.id } } } })",
  "  }",
  "  if (query.includes('blocking(')) {",
  "    if (state.failBlockingRead) { process.stderr.write('blocking read failed\\n'); process.exit(1) }",
  "    const num = Number(fieldVal('number='))",
  "    const iss = state.issues[num]",
  "    const after = fieldVal('after=')",
  "    const first = Number(fieldVal('first=') || 50)",
  "    const all = (iss.blocking || []).map(n => state.issues[n]).filter(Boolean)",
  "    const start = after ? Number(after) : 0",
  "    const pageSize = state.blockingPageSize || first",
  "    const slice = all.slice(start, start + pageSize)",
  "    const next = start + slice.length",
  "    const hasNext = next < all.length",
  "    out({ data: { repository: { issue: { number: iss.number, updatedAt: iss.updatedAt, blocking: { totalCount: all.length, pageInfo: { hasNextPage: hasNext, endCursor: hasNext ? String(next) : null }, nodes: slice.map(x => ({ number: x.number, title: x.title, state: x.state, url: x.url, createdAt: x.createdAt })) } } } } })",
  "  }",
  "  if (query.includes('subIssues(')) {",
  "    const num = Number(fieldVal('number='))",
  "    const iss = state.issues[num]",
  "    out({ data: { repository: { issue: { number: iss.number, updatedAt: iss.updatedAt, subIssues: { totalCount: iss.subIssues.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: iss.subIssues.map(n => { const x = state.issues[n]; return { number: x.number, title: x.title, state: x.state, url: x.url, createdAt: x.createdAt } }) }, timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } })",
  "  }",
  "  if (query.includes('orderBy:{field:CREATED_AT,direction:DESC}')) {",
  "    const all = Object.values(state.issues).sort((a, b) => b.number - a.number)",
  "    out({ data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: all.map(x => ({ number: x.number, title: x.title, state: x.state, url: x.url, body: x.body, createdAt: x.createdAt, parent: x.parent ? { number: x.parent, url: state.issues[x.parent].url, title: state.issues[x.parent].title, state: state.issues[x.parent].state } : null })) } } } })",
  "  }",
  "}",
  "if (args[0] === 'api' && args.includes('GET')) {",
  "  const apiPath = args[args.length - 1]",
  "  const issueMatch = /^repos\\/([^/]+\\/[^/]+)\\/issues\\/(\\d+)$/.exec(apiPath)",
  "  if (issueMatch) {",
  "    const iss = state.issues[Number(issueMatch[2])]",
  "    if (!iss) { process.stderr.write('not found\\n'); process.exit(1) }",
  "    out({ number: iss.number, html_url: iss.url, state: iss.state.toLowerCase(), state_reason: iss.stateReason ? iss.stateReason.toLowerCase() : null, title: iss.title, body: iss.body, locked: Boolean(iss.locked), comments: iss.comments.length, assignees: (iss.assignees || []).map(login => ({ login })) })",
  "  }",
  "  const commentsMatch = /^repos\\/([^/]+\\/[^/]+)\\/issues\\/(\\d+)\\/comments/.exec(apiPath)",
  "  if (commentsMatch) {",
  "    const iss = state.issues[Number(commentsMatch[2])]",
  "    out([iss.comments.map(c => ({ id: c.id, html_url: c.url, user: { login: c.author }, body: c.body, created_at: c.createdAt }))])",
  "  }",
  "}",
  "if (args[0] === 'api' && args.includes('PATCH')) {",
  "  const apiPath = args[args.length - 1]",
  "  const cMatch = /^repos\\/([^/]+\\/[^/]+)\\/issues\\/comments\\/(\\d+)$/.exec(apiPath)",
  "  if (cMatch) {",
  "    const cid = Number(cMatch[2])",
  "    const payload = JSON.parse(fs.readFileSync(flag('--input'), 'utf8'))",
  "    for (const iss of Object.values(state.issues)) {",
  "      const found = iss.comments.find(c => c.id === cid)",
  "      if (found) { found.body = payload.body; out({ id: found.id, html_url: found.url, user: { login: found.author }, body: found.body, created_at: found.createdAt }) }",
  "    }",
  "    process.stderr.write('comment not found\\n'); process.exit(1)",
  "  }",
  "}",
  "if (args[0] === 'issue' && args[1] === 'view') {",
  "  const num = Number(args[2])",
  "  const iss = state.issues[num]",
  "  if (!iss) { process.stderr.write('issue not found\\n'); process.exit(1) }",
  "  const mapRef = n => { const x = state.issues[n]; return { number: x.number, url: x.url, title: x.title, state: x.state } }",
  "  out({",
  "    number: iss.number, title: iss.title, body: iss.body, state: iss.state, stateReason: iss.stateReason || null,",
  "    labels: iss.labels || [], url: iss.url, author: { login: iss.author || 'bot-dev' },",
  "    createdAt: iss.createdAt, updatedAt: iss.updatedAt, closedAt: iss.closedAt || null,",
  "    subIssues: { totalCount: iss.subIssues.length, nodes: iss.subIssues.map(mapRef), pageInfo: { hasNextPage: false, endCursor: null } },",
  "    parent: iss.parent ? mapRef(iss.parent) : null,",
  "    blockedBy: { totalCount: iss.blockedBy.length, nodes: iss.blockedBy.map(mapRef), pageInfo: { hasNextPage: false, endCursor: null } },",
  "    closedByPullRequestsReferences: iss.closedByPullRequestsReferences || [],",
  "  })",
  "}",
  "if (args[0] === 'issue' && args[1] === 'create') {",
  "  const num = state.nextNumber++",
  "  const id = 'I_' + num",
  "  const url = 'https://github.com/' + state.repo + '/issues/' + num",
  "  state.issues[num] = {",
  "    id, number: num, title: flag('--title'), body: flag('--body') || '', state: 'OPEN', stateReason: null,",
  "    labels: [], url, author: state.viewer || 'bot-dev', createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z',",
  "    subIssues: [], parent: null, blockedBy: [], blocking: [], comments: [], assignees: [], closedByPullRequestsReferences: [],",
  "  }",
  "  state.created.push(num)",
  "  if (state.loseCreateReceiptOnce) { state.loseCreateReceiptOnce = false; save(); process.stderr.write('network timeout after create\\n'); process.exit(1) }",
  "  out(url + '\\n')",
  "}",
  "if (args[0] === 'issue' && args[1] === 'comment') {",
  "  const num = Number(args[2])",
  "  const iss = state.issues[num]",
  "  const body = fs.readFileSync(flag('--body-file'), 'utf8')",
  "  const id = state.nextCommentId++",
  "  const url = iss.url + '#issuecomment-' + id",
  "  iss.comments.push({ id, url, author: state.viewer || 'bot-dev', body, createdAt: '2026-12-29T00:01:00Z' })",
  "  state.commentWrites.push({ number: num, id, body })",
  "  out(url + '\\n')",
  "}",
  "if (args[0] === 'issue' && args[1] === 'close') {",
  "  const num = Number(args[2])",
  "  const iss = state.issues[num]",
  "  const reason = flag('--reason')",
  "  if (state.failCloseOnce) { state.failCloseOnce = false; save(); process.stderr.write('simulated close failure\\n'); process.exit(1) }",
  "  state.closeCalls.push({ number: num, reason })",
  "  if (!state.skipCloseMutation) {",
  "    iss.state = 'CLOSED'",
  "    iss.stateReason = reason === 'not planned' ? 'NOT_PLANNED' : 'COMPLETED'",
  "    iss.closedAt = '2026-12-29T00:05:00Z'",
  "  }",
  "  out('Closed issue #' + num + '\\n')",
  "}",
  "process.stderr.write('unexpected gh args: ' + JSON.stringify(args) + '\\n'); process.exit(1)",
].join('\n')

function setupRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-split-replace-'))
  const repoDir = path.join(dir, 'widgets')
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${REPO}.git`], { cwd: repoDir })
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# widgets\n')
  const ghCfgDir = path.join(dir, 'gh-cfg')
  fs.mkdirSync(ghCfgDir, { recursive: true })
  execFileSync('git', ['config', '--local', 'credential.helper', ''], { cwd: repoDir })
  execFileSync('git', ['config', '--local', '--add', 'credential.helper', `!env GH_CONFIG_DIR=${ghCfgDir} gh auth git-credential`], { cwd: repoDir })
  fs.writeFileSync(path.join(repoDir, '.ghswitch'), 'bot-dev\n')
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

  const ghPath = path.join(dir, 'fake-gh')
  fs.writeFileSync(ghPath, '#!/usr/bin/env node\n' + FAKE_GH, { mode: 0o755 })
  const binDir = path.join(dir, 'bin')
  fs.mkdirSync(binDir)
  fs.symlinkSync(ghPath, path.join(binDir, 'gh'))
  const ghStatePath = path.join(dir, 'gh-state.json')
  const parentRef = refOf(10)
  const planBody = prepareIssuePlan(parentRef, {
    goal: '交付拆分与替换测试场景',
    explicitOrder: ['s1', 's2'],
    steps: [
      { id: 's1', title: '实现核心模块', status: 'in_progress' },
      { id: 's2', title: '联调下游依赖', status: 'pending', dependsOn: ['s1'] },
    ],
  }).markdown
  const ghState = {
    repo: REPO,
    viewer: 'bot-dev',
    nextNumber: 20,
    nextCommentId: 1001,
    calls: [],
    created: [],
    subLinks: [],
    dependencyLinks: [],
    removedDependencyLinks: [],
    commentWrites: [],
    closeCalls: [],
    issues: {
      10: {
        id: 'I_10', number: 10, title: '主任务', body: '主任务范围与验收', state: 'OPEN', stateReason: null,
        labels: [], url: issueUrl(10), author: 'bot-dev', createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z',
        subIssues: [15], parent: null, blockedBy: [], blocking: [], assignees: [], closedByPullRequestsReferences: [],
        comments: [{ id: 100, url: issueUrl(10) + '#issuecomment-100', author: 'bot-dev', body: planBody, createdAt: '2026-12-28T00:00:00Z' }],
      },
      15: {
        id: 'I_15', number: 15, title: '下游等待子单', body: '等待前置子单完成', state: 'OPEN', stateReason: null,
        labels: [], url: issueUrl(15), author: 'bot-dev', createdAt: '2026-12-28T01:00:00Z', updatedAt: '2026-12-28T01:00:00Z',
        subIssues: [], parent: 10, blockedBy: [], blocking: [], assignees: [], closedByPullRequestsReferences: [],
        comments: [],
      },
    },
  }
  fs.writeFileSync(ghStatePath, JSON.stringify(ghState, null, 2))
  const readGhState = () => JSON.parse(fs.readFileSync(ghStatePath, 'utf8'))
  const writeGhState = fn => { const s = readGhState(); fn(s); fs.writeFileSync(ghStatePath, JSON.stringify(s, null, 2)) }

  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hiveStore.createSpace({ name: 'widgets', multiRepoMode: false })
  const workspace = { id: 'ws-widgets', path: repoDir, title: REPO_NAME, sessionIds: ['mgr-1', 'owner-1', 'exec-1'] }
  const workspaceRegistry = { get: id => id === 'ws-widgets' ? workspace : undefined, list: () => [workspace] }
  hiveStore.bindWorkspace({
    spaceId: created.id, workspace,
    repoFacts: {
      remote: { name: 'origin', url: `https://github.com/${REPO}.git`, host: 'github.com', owner: OWNER, repo: REPO_NAME },
      account: { status: 'verified', login: 'bot-dev', host: 'github.com' },
      devBranch: { name: 'origin/main', source: 'remote', ref: 'refs/remotes/origin/main', remote: 'origin' },
      repoName: REPO_NAME, gitRoot: repoDir,
    },
  })
  hiveStore.setOwnerSession({ spaceId: created.id, sessionId: 'owner-1' })
  const space = hiveStore.getSpace(created.id)

  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const arrangementStore = openOwnerArrangementStore(path.join(stateDir, 'arrangements.json'))
  const executionPrStore = openExecutionPrStore(path.join(stateDir, 'prs.json'))
  const workRecordStore = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
  const reviews = []
  const adjudications = []
  const reviewStore = { list: () => structuredClone(reviews), push: r => reviews.push(r) }
  const adjudicateStore = { list: () => structuredClone(adjudications), push: a => adjudications.push(a) }

  intakeStore.takeOver({
    space, ref: parentRef,
    issue: { key: parentRef.key, repoKey: REPO_KEY, owner: OWNER, repo: REPO_NAME, number: 10, title: '主任务', state: 'OPEN', url: issueUrl(10), labels: [], bodyExcerpt: '', bodyTruncated: false, createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z' },
    sessionId: 'mgr-1', model: null, startRequested: true,
    startSource: { userSeq: 2, turnSeq: 1, turn: 1 }, startSessionId: 'mgr-1',
    queue: { ready: true, readyAt: '2026-12-28T00:00:00Z', blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
    claimMainSession: true,
  })
  const execFile = path.join(stateDir, 'executions.json')
  fs.writeFileSync(execFile, JSON.stringify({
    version: 1,
    executions: [{
      id: 'exec-10', spaceId: space.id, repoKey: REPO_KEY, issueKey: parentRef.key, owner: OWNER, repo: REPO_NAME, number: 10,
      dispatchId: 'disp-10', originalSessionId: 'exec-1', sessionId: 'exec-1',
      sessions: [{ sessionId: 'exec-1', replaces: null, reason: 'initial', at: '2026-12-28T00:00:00Z' }],
      status: 'active', worktreePath: repoDir, branch: 'main',
      manualGate: null, deliveries: [], compaction: { count: 0 }, createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z',
      seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: '2026-12-28T00:00:00Z', deliveryId: null, releasedAt: null, releaseCount: 0 }],
    }],
  }, null, 2))
  const executionStore = openExecutionStore(execFile)

  const env = { ...process.env, FAKE_GH_STATE: ghStatePath, HOME: dir, XDG_CONFIG_HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', PATH: binDir + path.delimiter + (process.env.PATH || '') }
  const notices = []
  const ctx = {
    dir, repoDir, stateDir, space, hiveStore, intakeStore, executionStore,
    reviewStore, adjudicateStore, executionPrStore, workRecordStore, arrangementStore,
    notices, ghPath, env, readGhState, writeGhState,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  }
  ctx.baseOpts = (sessionId) => ({
    workingDirectory: repoDir,
    canAct: () => true,
    listSpaces: () => hiveStore.listSpaces({ includeArchived: true }),
    workspaceRegistry,
    intakeStore: ctx.intakeStore,
    executionStore: ctx.executionStore,
    reviewStore: ctx.reviewStore,
    adjudicateStore: ctx.adjudicateStore,
    executionPrStore: ctx.executionPrStore,
    workRecordStore: ctx.workRecordStore,
    arrangementStore: ctx.arrangementStore,
    notifyOwner: async payload => { notices.push(payload); return { accepted: true, noticeId: payload.noticeId } },
    exec: execFileAsync, ghPath, env,
    agent: { session: { id: sessionId, header: { cwd: repoDir } }, model: { current: () => 'test-model' } },
  })
  return ctx
}

async function splitWrongChild(ctx) {
  const res = await executeExecutorSplitIssue({
    ...ctx.baseOpts('exec-1'),
    reference: REPO + '#10',
    stepId: 's1',
    reason: '拆出独立步骤',
    children: [{ title: '错误拆分项', scope: '旧范围', acceptance: '旧验收' }],
  })
  assert.equal(res.status, 'split', 'splitWrongChild failed: ' + JSON.stringify(res))
  const oldNumber = Number(res.added[0].key.split('#')[1])
  // Wire downstream #15 -> oldNumber on fake GitHub + intake plan + owner arrangement
  ctx.writeGhState(s => {
    if (!s.issues[15].blockedBy.includes(oldNumber)) s.issues[15].blockedBy.push(oldNumber)
    s.issues[oldNumber].blocking = [15]
  })
  const intakesPath = path.join(ctx.stateDir, 'intakes.json')
  const rawIntakes = JSON.parse(fs.readFileSync(intakesPath, 'utf8'))
  const rootRaw = rawIntakes.intakes.find(r => r.number === 10)
  rootRaw.plan.items.push({
    key: REPO_KEY + '#15', repoKey: REPO_KEY, owner: OWNER, repo: REPO_NAME, number: 15,
    relation: 'sub-issue', role: 'child', summary: false, parentKey: REPO_KEY + '#10', included: true,
    title: '下游等待子单', state: 'OPEN', url: issueUrl(15),
    dependencies: [REPO_KEY + '#' + oldNumber], dependenciesMissing: [],
    dependencyDetails: [{ key: REPO_KEY + '#' + oldNumber }],
    dependencyBlockers: [REPO_KEY + '#' + oldNumber],
    artifactRequirements: [], dependencyConditions: [], baseBlockers: [], missing: [],
    queue: { ready: false, readyAt: null, blockers: [REPO_KEY + '#' + oldNumber], manualPriority: 0, unlockCount: 0, resume: false },
  })
  fs.writeFileSync(intakesPath, JSON.stringify(rawIntakes, null, 2))
  // Reopen intakeStore to load updated disk state
  ctx.intakeStore = openIntakeStore(intakesPath)
  const arr = createOwnerArrangement({
    spaceId: ctx.space.id, repoKey: REPO_KEY, rootKey: REPO_KEY + '#10', rootTitle: '主任务',
    ownerId: ctx.space.repo.owner.id, ownerSessionId: 'owner-1', managerSessionId: 'mgr-1',
    tickets: [
      { reference: REPO + '#' + oldNumber, after: [] },
      { reference: REPO + '#15', after: [REPO + '#' + oldNumber] },
    ],
  })
  ctx.arrangementStore.put(arr)
  return oldNumber
}

test('github-issue: readGitHubBlockingIssuesPage 分页读取阻塞下游, removeGitHubIssueDependency 与 closeGitHubIssue(--reason)', async () => {
  const ctx = setupRepo()
  try {
    ctx.writeGhState(s => {
      s.blockingPageSize = 1
      s.issues[20] = { id: 'I_20', number: 20, title: 'old', body: '', state: 'OPEN', stateReason: null, url: issueUrl(20), createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z', subIssues: [], parent: 10, blockedBy: [], blocking: [15, 16], comments: [] }
      s.issues[16] = { id: 'I_16', number: 16, title: 'd2', body: '', state: 'OPEN', stateReason: null, url: issueUrl(16), createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z', subIssues: [], parent: 10, blockedBy: [20], blocking: [], comments: [] }
      s.issues[15].blockedBy = [20]
    })
    const p1 = await readGitHubBlockingIssuesPage({ repoPath: ctx.repoDir, ref: refOf(20), env: ctx.env, ghPath: ctx.ghPath, first: 1 })
    assert.equal(p1.items.length, 1)
    assert.equal(p1.items[0].number, 15)
    assert.equal(p1.pageInfo.hasNextPage, true)
    const p2 = await readGitHubBlockingIssuesPage({ repoPath: ctx.repoDir, ref: refOf(20), env: ctx.env, ghPath: ctx.ghPath, after: p1.pageInfo.endCursor, first: 1 })
    assert.equal(p2.items[0].number, 16)
    assert.equal(p2.pageInfo.hasNextPage, false)
    await removeGitHubIssueDependency({ repoPath: ctx.repoDir, issueRef: refOf(15), blockingRef: refOf(20), env: ctx.env, ghPath: ctx.ghPath })
    assert.deepEqual(ctx.readGhState().issues[15].blockedBy, [])
    await closeGitHubIssue({ repoPath: ctx.repoDir, ref: refOf(20), reason: 'not planned', env: ctx.env, ghPath: ctx.ghPath })
    const st = ctx.readGhState()
    assert.equal(st.issues[20].state, 'CLOSED')
    assert.equal(st.issues[20].stateReason, 'NOT_PLANNED')
    assert.deepEqual(st.closeCalls[0], { number: 20, reason: 'not planned' })
  } finally { ctx.cleanup() }
})

test('创建者可自主替换未交办未开工无重要成果子单：先加新依赖再删旧依赖、互链评论、NOT_PLANNED 关闭、原单保持可执行', async () => {
  const ctx = setupRepo()
  try {
    const oldNumber = await splitWrongChild(ctx)
    const res = await executeReplaceSplitIssue({
      ...ctx.baseOpts('exec-1'),
      reference: REPO + '#10',
      oldReference: REPO + '#' + oldNumber,
      reason: '旧范围拆分过粗，替换为准确子单',
      replacement: { title: '正确拆分项', scope: '准确新范围', acceptance: '准确验收标准' },
    })
    assert.equal(res.status, 'replaced')
    assert.equal(res.verified, true)
    assert.equal(res.escalated, false)
    assert.equal(res.oldChild.state, 'CLOSED')
    assert.equal(res.oldChild.stateReason, 'NOT_PLANNED')
    assert.equal(res.oldChild.countedAsCompleted, false)
    assert.equal(res.constraints.keepParentExecutable, true)
    const newNumber = Number(res.newChild.key.split('#')[1])
    assert.notEqual(newNumber, oldNumber)

    const st = ctx.readGhState()
    assert.deepEqual(st.issues[15].blockedBy, [newNumber])
    const addIdx = st.calls.findIndex(c => c.some(a => a.includes('addBlockedBy')) && c.includes('issueId=I_15') && c.includes('blockingIssueId=I_' + newNumber))
    const remIdx = st.calls.findIndex(c => c.some(a => a.includes('removeBlockedBy')) && c.includes('issueId=I_15') && c.includes('blockingIssueId=I_' + oldNumber))
    assert.ok(addIdx >= 0 && remIdx > addIdx, 'must add new blocker before removing old blocker')

    assert.equal(st.issues[oldNumber].state, 'CLOSED')
    assert.equal(st.issues[oldNumber].stateReason, 'NOT_PLANNED')
    assert.ok(st.issues[oldNumber].comments.some(c => c.body.includes('ghost-hive-split-replace-note v1') && c.body.includes('#' + newNumber)))
    assert.ok(st.issues[newNumber].comments.some(c => c.body.includes('ghost-hive-split-replace-note v1') && c.body.includes('#' + oldNumber)))
    const rootAfter = ctx.intakeStore.getTakeover(refOf(10))
    const parentItem = rootAfter.plan.items.find(x => x.number === 10)
    assert.equal(parentItem.summary, false)
    assert.equal(parentItem.role, 'root')
    const oldItem = rootAfter.plan.items.find(x => x.number === oldNumber)
    assert.equal(oldItem.cancelled, true)
    assert.equal(oldItem.replacementKey, REPO_KEY + '#' + newNumber)
    assert.equal(oldItem.replacedByKey, undefined)
    assert.equal(oldItem.closeReason, 'NOT_PLANNED')
    assert.equal(oldItem.countedAsCompleted, false)
    const d15 = rootAfter.plan.items.find(x => x.number === 15)
    assert.deepEqual(d15.dependencies, [REPO_KEY + '#' + newNumber])
    assert.equal(d15.queue.ready, false)
    const arrAfter = ctx.arrangementStore.getByRoot(REPO_KEY + '#10')
    assert.deepEqual(arrAfter.tickets.find(t => t.key === REPO_KEY + '#15').after, [REPO_KEY + '#' + newNumber])
    assert.match(renderReplaceSplitResult(res), /NOT_PLANNED/)
  } finally { ctx.cleanup() }
})

test('已交办、已开工、有重要成果或非创建者均转交负责人且零 GitHub 写入', async () => {
  const scenarios = [
    ['remote assignee', (ctx, oldNum) => ctx.writeGhState(s => { s.issues[oldNum].assignees = ['alice'] })],
    ['execution started', (ctx, oldNum) => {
      const execPath = path.join(ctx.stateDir, 'executions.json')
      const raw = JSON.parse(fs.readFileSync(execPath, 'utf8'))
      raw.executions.push({
        id: 'exec-' + oldNum, spaceId: ctx.space.id, repoKey: REPO_KEY, issueKey: REPO_KEY + '#' + oldNum, owner: OWNER, repo: REPO_NAME, number: oldNum,
        dispatchId: 'disp-' + oldNum, originalSessionId: 'child-exec', sessionId: 'child-exec',
        sessions: [{ sessionId: 'child-exec', replaces: null, reason: 'initial', at: '2026-12-28T00:00:00Z' }],
        status: 'active', worktreePath: ctx.repoDir, branch: 'main',
        manualGate: null, deliveries: [], compaction: { count: 0 }, createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z',
        seats: [{ id: 'seat-' + oldNum, slotId: 'slot-' + oldNum, status: 'held', acquiredAt: '2026-12-28T00:00:00Z', deliveryId: null, releasedAt: null, releaseCount: 0 }],
      })
      fs.writeFileSync(execPath, JSON.stringify(raw, null, 2))
      ctx.executionStore = openExecutionStore(execPath)
    }],
    ['work record outcome', (ctx, oldNum) => ctx.workRecordStore.save({
      workKey: 'wr-0123456789abcdef', spaceId: ctx.space.id, issueKey: REPO_KEY + '#' + oldNum, ref: refOf(oldNum),
      kind: 'milestone', status: 'verified', commentUrl: issueUrl(oldNum) + '#issuecomment-999',
      markdown: '<!-- ghost-hive-work-record v1 issue=' + REPO_KEY + '#' + oldNum + ' -->\n里程碑',
    })],
    ['PR outcome', (ctx, oldNum) => ctx.executionPrStore.register({
      spaceId: ctx.space.id, repoKey: REPO_KEY, issueKey: REPO_KEY + '#' + oldNum, number: oldNum,
      executionId: 'ex-x', reviewId: 'rv-x', iterationId: 'it-x',
      worktreePath: ctx.repoDir, branch: 'feat/x', baseBranch: 'main',
      candidateCommit: '0'.repeat(40), title: 'PR title', body: 'PR body',
      status: 'pending-verification', pr: { number: 99, url: `https://github.com/${REPO}/pull/99` },
    })],
    ['existing comment outcome', (ctx, oldNum) => ctx.writeGhState(s => { s.issues[oldNum].comments.push({ id: 500, url: issueUrl(oldNum) + '#issuecomment-500', author: 'alice', body: '已有设计结论', createdAt: '2026-12-28T05:00:00Z' }) })],
    ['non-creator executor', (ctx) => {
      const execPath = path.join(ctx.stateDir, 'executions.json')
      const raw = JSON.parse(fs.readFileSync(execPath, 'utf8'))
      raw.executions[0].sessionId = 'exec-2'
      raw.executions[0].sessions.push({ sessionId: 'exec-2', replaces: 'exec-1', reason: 'handover', at: '2026-12-28T06:00:00Z' })
      fs.writeFileSync(execPath, JSON.stringify(raw, null, 2))
      ctx.executionStore = openExecutionStore(execPath)
      return 'exec-2'
    }],
  ]
  for (const [label, mutate] of scenarios) {
    const ctx = setupRepo()
    try {
      const oldNumber = await splitWrongChild(ctx)
      const maybeSession = mutate(ctx, oldNumber)
      const actorSession = typeof maybeSession === 'string' ? maybeSession : 'exec-1'
      const createdBefore = ctx.readGhState().created.length
      const res = await executeReplaceSplitIssue({
        ...ctx.baseOpts(actorSession),
        reference: REPO + '#10',
        oldReference: REPO + '#' + oldNumber,
        reason: '测试升级负责人：' + label,
        replacement: { title: '替代项', scope: '新范围', acceptance: '新验收' },
      })
      assert.equal(res.status, 'requires-owner', label)
      assert.equal(res.wrote, false, label)
      assert.equal(res.escalated, true, label)
      assert.equal(ctx.readGhState().created.length, createdBefore, label + ' must not create issue')
      assert.equal(ctx.readGhState().issues[oldNumber].state, 'OPEN', label + ' must not close issue')
      assert.equal(res.ownerNotification.status, 'delivered', label)
    } finally { ctx.cleanup() }
  }
})

test('负责人可替换有成果子单并完整保留既有证据，同时避免把旧单计作完成', async () => {
  const ctx = setupRepo()
  try {
    const oldNumber = await splitWrongChild(ctx)
    ctx.writeGhState(s => {
      s.issues[oldNumber].assignees = ['alice']
      s.issues[oldNumber].comments.push({ id: 501, url: issueUrl(oldNumber) + '#issuecomment-501', author: 'alice', body: '已完成接口字段核对', createdAt: '2026-12-28T06:00:00Z' })
    })
    ctx.workRecordStore.save({
      workKey: 'wr-fedcba9876543210', spaceId: ctx.space.id, issueKey: REPO_KEY + '#' + oldNumber, ref: refOf(oldNumber),
      kind: 'milestone', status: 'verified', commentUrl: issueUrl(oldNumber) + '#issuecomment-501',
      markdown: '<!-- ghost-hive-work-record v1 issue=' + REPO_KEY + '#' + oldNumber + ' -->\n字段核对',
    })
    const res = await executeReplaceSplitIssue({
      ...ctx.baseOpts('owner-1'),
      reference: REPO + '#10',
      oldReference: REPO + '#' + oldNumber,
      reason: '负责人核定需拆换为新子单',
      preservedOutcomes: ['字段核对报告已归档'],
      replacement: { title: '新子单', scope: '收敛范围', acceptance: '验收标准' },
    })
    assert.equal(res.status, 'replaced')
    assert.equal(res.oldChild.stateReason, 'NOT_PLANNED')
    assert.ok(res.preservedOutcomes.some(x => x.includes('字段核对报告已归档')))
    assert.ok(res.preservedOutcomes.some(x => x.includes('issuecomment-501')))
    const st = ctx.readGhState()
    const newNumber = Number(res.newChild.key.split('#')[1])
    assert.match(st.issues[newNumber].body, /字段核对报告已归档/)
    assert.match(st.issues[newNumber].body, /issuecomment-501/)
  } finally { ctx.cleanup() }
})

test('下游重绑失败时不移除旧依赖且不关闭旧单；丢回执与失败重试不重复建单并可幂等收口', async () => {
  const ctx = setupRepo()
  try {
    const oldNumber = await splitWrongChild(ctx)
    ctx.writeGhState(s => { s.loseCreateReceiptOnce = true })
    await assert.rejects(() => executeReplaceSplitIssue({
      ...ctx.baseOpts('exec-1'),
      reference: REPO + '#10',
      oldReference: REPO + '#' + oldNumber,
      reason: '测试丢回执核对',
      replacement: { title: '恢复替代项', scope: '恢复范围', acceptance: '恢复验收' },
    }), err => err.code === 'EXECUTOR_SPLIT_RECONCILE_PENDING' || /回执|结果不明|失败/.test(err.message))
    const afterLost = ctx.readGhState()
    const createdByReplace = afterLost.created.filter(n => n !== oldNumber)
    assert.equal(createdByReplace.length, 1)
    const newNumber = createdByReplace[0]
    assert.equal(afterLost.issues[oldNumber].state, 'OPEN')
    assert.deepEqual(afterLost.issues[15].blockedBy, [oldNumber])

    ctx.writeGhState(s => { s.failRemoveBlockedByOnce = true })
    await assert.rejects(() => executeReplaceSplitIssue({
      ...ctx.baseOpts('exec-1'),
      reference: REPO + '#10',
      oldReference: REPO + '#' + oldNumber,
      reason: '测试丢回执核对',
      replacement: { title: '恢复替代项', scope: '恢复范围', acceptance: '恢复验收' },
    }), err => err.code === 'SPLIT_REPLACE_DOWNSTREAM_REBIND_FAILED')
    const afterRemFail = ctx.readGhState()
    assert.equal(afterRemFail.created.filter(n => n !== oldNumber).length, 1, 'retry must NOT create second issue')
    assert.deepEqual([...afterRemFail.issues[15].blockedBy].sort((a, b) => a - b), [oldNumber, newNumber].sort((a, b) => a - b))
    assert.equal(afterRemFail.issues[oldNumber].state, 'OPEN')

    const finalRes = await executeReplaceSplitIssue({
      ...ctx.baseOpts('exec-1'),
      reference: REPO + '#10',
      oldReference: REPO + '#' + oldNumber,
      reason: '测试丢回执核对',
      replacement: { title: '恢复替代项', scope: '恢复范围', acceptance: '恢复验收' },
    })
    assert.equal(finalRes.status, 'replaced')
    assert.equal(ctx.readGhState().created.filter(n => n !== oldNumber).length, 1)
    assert.deepEqual(ctx.readGhState().issues[15].blockedBy, [newNumber])
    assert.equal(ctx.readGhState().issues[oldNumber].stateReason, 'NOT_PLANNED')

    const commentsBefore = ctx.readGhState().commentWrites.length
    const closeBefore = ctx.readGhState().closeCalls.length
    const repeat = await executeReplaceSplitIssue({
      ...ctx.baseOpts('exec-1'),
      reference: REPO + '#10',
      oldReference: REPO + '#' + oldNumber,
      reason: '测试丢回执核对',
      replacement: { title: '恢复替代项', scope: '恢复范围', acceptance: '恢复验收' },
    })
    assert.equal(repeat.status, 'reused')
    assert.equal(repeat.wrote, false)
    assert.equal(ctx.readGhState().commentWrites.length, commentsBefore)
    assert.equal(ctx.readGhState().closeCalls.length, closeBefore)
  } finally { ctx.cleanup() }
})

test('拒绝把已 COMPLETED 关闭的旧单改标为替换，且拒绝循环依赖与跨仓替代', async () => {
  const ctx = setupRepo()
  try {
    const oldNumber = await splitWrongChild(ctx)
    await assert.rejects(() => executeReplaceSplitIssue({
      ...ctx.baseOpts('exec-1'),
      reference: REPO + '#10',
      oldReference: REPO + '#' + oldNumber,
      reason: '跨仓拒绝',
      replacement: { reference: 'other/repo#99' },
    }), err => err.code === 'OWNER_SPLIT_CROSS_REPO_FORBIDDEN')

    ctx.writeGhState(s => { s.issues[oldNumber].state = 'CLOSED'; s.issues[oldNumber].stateReason = 'COMPLETED' })
    await assert.rejects(() => executeReplaceSplitIssue({
      ...ctx.baseOpts('owner-1'),
      reference: REPO + '#10',
      oldReference: REPO + '#' + oldNumber,
      reason: '已完成不能替换',
      replacement: { title: '替代项', scope: '新范围', acceptance: '新验收' },
    }), err => err.code === 'SPLIT_REPLACE_ALREADY_COMPLETED')
  } finally { ctx.cleanup() }
})

test('拒绝新替代项与下游形成依赖环，且拒绝关闭回读非 NOT_PLANNED', async () => {
  const ctx = setupRepo()
  try {
    const oldNumber = await splitWrongChild(ctx)
    await assert.rejects(() => executeReplaceSplitIssue({
      ...ctx.baseOpts('exec-1'),
      reference: REPO + '#10',
      oldReference: REPO + '#' + oldNumber,
      reason: '循环拒绝',
      replacement: { reference: REPO + '#15' },
    }), err => err.code === 'SPLIT_REPLACE_DEPENDENCY_CYCLE')

    ctx.writeGhState(s => { s.skipCloseMutation = true })
    await assert.rejects(() => executeReplaceSplitIssue({
      ...ctx.baseOpts('exec-1'),
      reference: REPO + '#10',
      oldReference: REPO + '#' + oldNumber,
      reason: '关闭未生效',
      replacement: { title: '验证关闭回读', scope: '新范围', acceptance: '新验收' },
    }), err => err.code === 'SPLIT_REPLACE_CLOSE_UNVERIFIED')
  } finally { ctx.cleanup() }
})

function replacementRequest(ctx, oldNumber) {
  return { ...ctx.baseOpts('exec-1'), reference: REPO + '#10', oldReference: REPO + '#' + oldNumber,
    reason: '纠正子单范围', replacement: { title: '替代项', scope: '正确范围', acceptance: '新验收' } }
}

test('未完成重绑的重试遇到新指派时转负责人', async () => {
  const ctx = setupRepo()
  try {
    const oldNumber = await splitWrongChild(ctx)
    const request = replacementRequest(ctx, oldNumber)
    ctx.writeGhState(s => { s.failRemoveBlockedByOnce = true })
    await assert.rejects(() => executeReplaceSplitIssue(request), { code: 'SPLIT_REPLACE_DOWNSTREAM_REBIND_FAILED' })
    ctx.writeGhState(s => { s.issues[oldNumber].assignees = ['alice'] })
    const result = await executeReplaceSplitIssue(request)
    assert.equal(result.status, 'requires-owner')
    assert.equal(result.wrote, false)
    assert.equal(ctx.readGhState().issues[oldNumber].state, 'OPEN')
    assert.ok(ctx.readGhState().issues[15].blockedBy.includes(oldNumber))
  } finally { ctx.cleanup() }
})

test('关闭前发现新增下游时保留旧单，重试核实并重绑', async () => {
  const ctx = setupRepo()
  try {
    const oldNumber = await splitWrongChild(ctx)
    const request = replacementRequest(ctx, oldNumber)
    let added = false
    const exec = async (file, args, opts) => {
      const result = await request.exec(file, args, opts)
      if (!added && args[0] === 'issue' && args[1] === 'comment' && Number(args[2]) !== oldNumber) {
        added = true
        ctx.writeGhState(s => {
          s.issues[16] = { ...s.issues[15], id: 'I_16', number: 16, url: issueUrl(16), blockedBy: [oldNumber] }
          s.issues[oldNumber].blocking.push(16)
        })
      }
      return result
    }
    await assert.rejects(() => executeReplaceSplitIssue({ ...request, exec }), { code: 'SPLIT_REPLACE_DOWNSTREAM_REBIND_FAILED' })
    assert.equal(ctx.readGhState().issues[oldNumber].state, 'OPEN')
    assert.deepEqual(ctx.readGhState().issues[16].blockedBy, [oldNumber])
    const result = await executeReplaceSplitIssue(request)
    assert.equal(result.status, 'replaced')
    assert.deepEqual(ctx.readGhState().issues[16].blockedBy, [Number(result.newChild.key.split('#')[1])])
  } finally { ctx.cleanup() }
})

test('刚写入本次互链后出现新的成果评论时停止关闭并转负责人', async () => {
  const ctx = setupRepo()
  try {
    const oldNumber = await splitWrongChild(ctx)
    const request = replacementRequest(ctx, oldNumber)
    const exec = async (file, args, opts) => {
      const result = await request.exec(file, args, opts)
      if (args[0] === 'issue' && args[1] === 'comment' && Number(args[2]) === oldNumber) {
        ctx.writeGhState(s => {
          const comments = s.issues[oldNumber].comments
          const marker = comments[0].body.split('\n')[0]
          comments.push({
            id: 999, url: issueUrl(oldNumber) + '#issuecomment-999', author: 'bot-dev',
            body: marker + '\n补充已经核验的成果', createdAt: '2026-12-29T00:01:00Z',
          })
        })
      }
      return result
    }
    const result = await executeReplaceSplitIssue({ ...request, exec })
    assert.equal(result.status, 'requires-owner')
    assert.equal(result.wrote, true)
    assert.match(result.reasons.join(), /成果评论（1 条）/)
    assert.equal(ctx.readGhState().issues[oldNumber].state, 'OPEN')
    assert.deepEqual(ctx.readGhState().closeCalls, [])
  } finally { ctx.cleanup() }
})

for (const externalEdit of [false, true]) {
  test(externalEdit ? '父计划外部编辑后保留冲突内容' : '父计划同步失败后仅补同步原评论', async () => {
    const ctx = setupRepo()
    try {
      const oldNumber = await splitWrongChild(ctx)
      const request = replacementRequest(ctx, oldNumber)
      const exec = async (file, args, opts) => {
        if (args[0] === 'api' && args.includes('PATCH')) throw new Error('模拟父计划写入失败')
        return request.exec(file, args, opts)
      }
      const first = await executeReplaceSplitIssue({ ...request, exec })
      assert.equal(first.status, 'plan-sync-pending')
      assert.equal(first.verified, false)
      assert.equal(first.ownerNotification, null)
      const before = ctx.readGhState()
      if (externalEdit) ctx.writeGhState(s => {
        s.issues[10].comments[0].body = s.issues[10].comments[0].body.replace('交付拆分与替换测试场景', '外部编辑后的目标')
      })
      ctx.intakeStore = openIntakeStore(path.join(ctx.stateDir, 'intakes.json'))
      const pending = ctx.intakeStore.getTakeover(refOf(10)).activity.filter(a => a.type === 'split-replace-pending').at(-1)
      assert.equal(pending.detail.stage, 'plan-sync-pending')
      const result = await executeReplaceSplitIssue({ ...request, ...ctx.baseOpts('exec-1') })
      const after = ctx.readGhState()
      assert.deepEqual(after.created, before.created)
      assert.deepEqual(after.closeCalls, before.closeCalls)
      assert.equal(after.commentWrites.filter(c => c.number !== 10).length, before.commentWrites.filter(c => c.number !== 10).length)
      if (externalEdit) {
        assert.equal(result.status, 'plan-sync-pending')
        assert.equal(result.planSync.status, 'conflict')
        assert.match(after.issues[10].comments[0].body, /外部编辑后的目标/)
      } else {
        assert.equal(result.status, 'replaced')
        assert.equal(result.verified, true)
        assert.match(after.issues[10].comments[0].body, new RegExp(result.newChild.key.split('#')[1]))
      }
    } finally { ctx.cleanup() }
  })
}
