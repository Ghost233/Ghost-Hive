import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
const execFileAsync = promisify(execFile)
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openOwnerArrangementStore } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement-store.js'
import { openExecutionPrStore } from '../../plugin/dsh-ghost-hive/lib/execution-pr-store.js'
import { executeOwnerConvert } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { collectReadyQueue } from '../../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { collectSummaryChildren, evaluateCompleteHandover, findUnresolvedPendingSplits, isSummaryIntake } from '../../plugin/dsh-ghost-hive/lib/owner/convert.js'
import { openLifecycleGate } from '../../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { openParticipationStore } from '../../plugin/dsh-ghost-hive/lib/participation.js'
import { supervisionTargetState } from '../../plugin/dsh-ghost-hive/lib/supervisor.js'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { readIssuePlan, parseIssuePlan, planSyncWorkKey } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'
import {
  openWorkRecordStore,
  prepareIssuePlan,
  executeExecutorSplitIssue,
  executeReplaceSplitIssue,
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
  "if (args[0] === 'api' && args.includes('repos/' + state.repo)) out({ full_name: state.repo, private: false, archived: false, disabled: false, permissions: { pull: true, push: true, triage: true, maintain: true } })",
  "if (args[0] === 'api' && args[1] === 'graphql') {",
  "  const query = args.find(a => a.startsWith('query='))?.slice(6) || ''",
  "  const fieldVal = prefix => { const f = args.find(a => a.startsWith(prefix)); return f ? f.slice(prefix.length) : null }",
  "  if (query.includes('addSubIssue')) {",
  "    const p = Object.values(state.issues).find(x => x.id === fieldVal('issueId='))",
  "    const c = Object.values(state.issues).find(x => x.id === fieldVal('subIssueId='))",
  "    if (!p || !c) { process.stderr.write('missing node\\n'); process.exit(1) }",
  "    if (!p.subIssues.includes(c.number)) p.subIssues.push(c.number)",
  "    c.parent = p.number",
  "    out({ data: { addSubIssue: { issue: { number: p.number, subIssues: { totalCount: p.subIssues.length } } } } })",
  "  }",
  "  if (query.includes('removeBlockedBy')) {",
  "    const iss = Object.values(state.issues).find(x => x.id === fieldVal('issueId='))",
  "    const blocker = Object.values(state.issues).find(x => x.id === fieldVal('blockingIssueId='))",
  "    if (!iss || !blocker) { process.stderr.write('missing node\\n'); process.exit(1) }",
  "    if (state.failRemoveBlockedByOnce) { state.failRemoveBlockedByOnce = false; save(); process.stderr.write('simulated removeBlockedBy failure\\n'); process.exit(1) }",
  "    iss.blockedBy = iss.blockedBy.filter(n => n !== blocker.number)",
  "    blocker.blocking = (blocker.blocking || []).filter(n => n !== iss.number)",
  "    state.removedDependencyLinks.push([iss.number, blocker.number])",
  "    out({ data: { removeBlockedBy: { issue: { number: iss.number, blockedBy: { totalCount: iss.blockedBy.length } }, blockingIssue: { number: blocker.number } } } })",
  "  }",
  "  if (query.includes('addBlockedBy')) {",
  "    const iss = Object.values(state.issues).find(x => x.id === fieldVal('issueId='))",
  "    const blocker = Object.values(state.issues).find(x => x.id === fieldVal('blockingIssueId='))",
  "    if (!iss || !blocker) { process.stderr.write('missing node\\n'); process.exit(1) }",
  "    if (!iss.blockedBy.includes(blocker.number)) iss.blockedBy.push(blocker.number)",
  "    blocker.blocking = blocker.blocking || []",
  "    if (!blocker.blocking.includes(iss.number)) blocker.blocking.push(iss.number)",
  "    state.dependencyLinks.push([iss.number, blocker.number])",
  "    out({ data: { addBlockedBy: { issue: { number: iss.number, blockedBy: { totalCount: iss.blockedBy.length } }, blockingIssue: { number: blocker.number } } } })",
  "  }",
  "  if (query.includes('parent:issue') && query.includes('child:issue')) {",
  "    const p = state.issues[Number(fieldVal('issue='))]; const c = state.issues[Number(fieldVal('sub='))]",
  "    if (!p || !c) { process.stderr.write('missing issue\\n'); process.exit(1) }",
  "    out({ data: { repository: { parent: { id: p.id }, child: { id: c.id } } } })",
  "  }",
  "  const num = Number(fieldVal('number='))",
  "  const iss = state.issues[num]",
  "  if (!iss) { process.stderr.write('issue not found\\n'); process.exit(1) }",
  "  if (query.includes('blocking(')) {",
  "    const list = (iss.blocking || []).map(n => state.issues[n])",
  "    out({ data: { repository: { issue: { number: iss.number, updatedAt: iss.updatedAt, blocking: { totalCount: list.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: list.map(x => ({ number: x.number, url: x.url, title: x.title, state: x.state, createdAt: x.createdAt })) } } } } })",
  "  }",
  "  if (query.includes('subIssues(')) {",
  "    out({ data: { repository: { issue: { number: iss.number, updatedAt: iss.updatedAt, subIssues: { totalCount: iss.subIssues.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: iss.subIssues.map(n => { const x = state.issues[n]; return { number: x.number, url: x.url, title: x.title, state: x.state, createdAt: x.createdAt } }) }, timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } })",
  "  }",
  "  if (query.includes('orderBy:{field:CREATED_AT,direction:DESC}')) {",
  "    const all = Object.values(state.issues).sort((a, b) => b.number - a.number)",
  "    out({ data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: all.map(x => ({ number: x.number, title: x.title, state: x.state, url: x.url, body: x.body, createdAt: x.createdAt, parent: x.parent ? { number: x.parent, url: state.issues[x.parent].url, title: state.issues[x.parent].title, state: state.issues[x.parent].state } : null })) } } } })",
  "  }",
  "  out({ data: { repository: { issue: { id: iss.id } } } })",
  "}",
  "if (args[0] === 'api' && args.some(a => a.includes('/issues') && a.includes('comments'))) {",
  "  const target = args.find(a => a.startsWith('repos/'))",
  "  const m = target.match(/issues\\/(\\d+)\\/comments/)",
  "  if (m) {",
  "    const iss = state.issues[Number(m[1])]",
  "    out([(iss.comments || []).map(c => ({ id: c.id, html_url: c.url, user: { login: c.author || 'bot-dev' }, body: c.body, created_at: c.createdAt }))])",
  "  }",
  "  const mc = target.match(/comments\\/(\\d+)/)",
  "  if (mc && args.includes('PATCH')) {",
  "    if (state.failPatchOnce) { state.failPatchOnce = false; save(); process.stderr.write('simulated patch failure\\n'); process.exit(1) }",
  "    const cid = Number(mc[1])",
  "    const input = JSON.parse(fs.readFileSync(flag('--input'), 'utf8'))",
  "    for (const iss of Object.values(state.issues)) {",
  "      const c = (iss.comments || []).find(x => x.id === cid)",
  "      if (c) { c.body = input.body; state.commentWrites.push({ number: iss.number, id: cid, body: input.body }); out({ id: cid, html_url: c.url, user: { login: c.author || 'bot-dev' }, body: c.body, created_at: c.createdAt }) }",
  "    }",
  "    process.stderr.write('comment not found\\n'); process.exit(1)",
  "  }",
  "}",
  "if (args[0] === 'api' && args.some(a => /^repos\\/[^/]+\\/[^/]+\\/issues\\/\\d+$/.test(a))) {",
  "  const num = Number(args.find(a => /^repos\\/.+\\/issues\\/\\d+$/.test(a)).split('/').pop())",
  "  const iss = state.issues[num]",
  "  out({ number: iss.number, html_url: iss.url, state: iss.state.toLowerCase(), state_reason: iss.stateReason ? iss.stateReason.toLowerCase() : null, title: iss.title, body: iss.body, locked: Boolean(iss.locked), comments: (iss.comments || []).length, assignees: (iss.assignees || []).map(login => ({ login })) })",
  "}",
  "if (args[0] === 'issue' && args[1] === 'view') {",
  "  const iss = state.issues[Number(args[2])]",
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
  "  const url = 'https://github.com/' + state.repo + '/issues/' + num",
  "  state.issues[num] = {",
  "    id: 'I_' + num, number: num, title: flag('--title'), body: flag('--body') || '', state: 'OPEN', stateReason: null,",
  "    labels: [], url, author: state.viewer || 'bot-dev', createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z',",
  "    subIssues: [], parent: null, blockedBy: [], blocking: [], comments: [], assignees: [], closedByPullRequestsReferences: [],",
  "  }",
  "  state.created.push(num)",
  "  out(url + '\\n')",
  "}",
  "if (args[0] === 'issue' && args[1] === 'comment') {",
  "  const iss = state.issues[Number(args[2])]",
  "  const body = fs.readFileSync(flag('--body-file'), 'utf8')",
  "  const id = state.nextCommentId++",
  "  const url = iss.url + '#issuecomment-' + id",
  "  iss.comments.push({ id, url, author: state.viewer || 'bot-dev', body, createdAt: '2026-12-29T00:01:00Z' })",
  "  state.commentWrites.push({ number: iss.number, id, body })",
  "  out(url + '\\n')",
  "}",
  "if (args[0] === 'issue' && args[1] === 'close') {",
  "  const iss = state.issues[Number(args[2])]",
  "  const reason = flag('--reason')",
  "  state.closeCalls.push({ number: iss.number, reason })",
  "  iss.state = 'CLOSED'",
  "  iss.stateReason = reason === 'not planned' ? 'NOT_PLANNED' : 'COMPLETED'",
  "  iss.closedAt = '2026-12-29T00:05:00Z'",
  "  out('Closed issue #' + iss.number + '\\n')",
  "}",
  "process.stderr.write('unexpected gh args: ' + JSON.stringify(args) + '\\n'); process.exit(1)",
].join('\n')

function setupFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join-255-256-'))
  const repoDir = path.join(dir, 'widgets')
  const stateDir = path.join(dir, 'state')
  const binDir = path.join(dir, 'bin')
  const ghCfgDir = path.join(dir, 'gh-cfg')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(binDir, { recursive: true })
  fs.mkdirSync(ghCfgDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${REPO}.git`], { cwd: repoDir })
  execFileSync('git', ['config', '--local', 'credential.helper', ''], { cwd: repoDir })
  execFileSync('git', ['config', '--local', '--add', 'credential.helper', `!env GH_CONFIG_DIR=${ghCfgDir} gh auth git-credential`], { cwd: repoDir })
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# widgets\n')
  fs.writeFileSync(path.join(repoDir, '.ghswitch'), 'bot-dev\n')
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

  const ghPath = path.join(binDir, 'gh')
  fs.writeFileSync(ghPath, '#!/usr/bin/env node\n' + FAKE_GH, { mode: 0o755 })
  const parentRef = refOf(10)
  const planBody = prepareIssuePlan(parentRef, {
    goal: '交付核心模块',
    explicitOrder: [],
    steps: [
      { id: 's1', title: '拆分核心实现', status: 'in_progress' },
      { id: 's2', title: '基线整理', status: 'completed' },
    ],
  }).markdown
  const ghStatePath = path.join(dir, 'gh-state.json')
  const ghState = {
    repo: REPO, viewer: 'bot-dev', nextNumber: 20, nextCommentId: 200,
    calls: [], created: [], dependencyLinks: [], removedDependencyLinks: [], commentWrites: [], closeCalls: [],
    issues: {
      10: {
        id: 'I_10', number: 10, title: '主任务', body: '## 验收标准\n- [ ] 完成核心模块', state: 'OPEN', stateReason: null,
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
  const reviewStore = { list: () => [] }
  const adjudicateStore = { list: () => [] }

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
  const baseOpts = sessionId => ({
    workingDirectory: repoDir,
    canAct: () => true,
    listSpaces: () => hiveStore.listSpaces({ includeArchived: true }),
    workspaceRegistry,
    intakeStore: fxObj.intakeStore, executionStore, reviewStore, adjudicateStore, executionPrStore, workRecordStore, arrangementStore,
    notifyOwner: async payload => { notices.push(payload); return { accepted: true, noticeId: payload.noticeId } },
    exec: execFileAsync, ghPath, env,
    agent: { session: { id: sessionId, header: { cwd: repoDir }, events: [] }, model: { current: () => 'test-model' } },
  })
  const fxObj = { dir, repoDir, stateDir, space, hiveStore, workspaceRegistry, intakeStore, executionStore, arrangementStore, notices, ghPath, env, readGhState, writeGhState, baseOpts, parentRef, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
  return fxObj
}

function collectAllPlanLinks(steps) {
  const links = []
  for (const s of Array.isArray(steps) ? steps : []) {
    if (s?.link) links.push(s.link)
    links.push(...collectAllPlanLinks(s?.children))
  }
  return links
}

test('#254 -> #255 -> #256 full public-tool flow: multi-child split, interrupted rebind, plan-sync-pending, replacementKey handover, NOT_PLANNED excluded, zero residual old links', async () => {
  const fx = setupFixture()
  try {
    // 1. #254: multi-child split (s1 -> [oldA, siblingB]), parent stays executable.
    const splitRes = await executeExecutorSplitIssue({
      ...fx.baseOpts('exec-1'),
      reference: REPO + '#10',
      stepId: 's1',
      reason: '拆分核心实现为两项子任务',
      children: [
        { title: '子项A（待替换）', scope: '旧范围A', acceptance: '旧验收A' },
        { title: '子项B（保留）', scope: '范围B', acceptance: '验收B' },
      ],
    })
    assert.equal(splitRes.status, 'split')
    assert.equal(splitRes.added.length, 2)
    const oldANum = Number(splitRes.added[0].key.split('#')[1])
    const siblingBNum = Number(splitRes.added[1].key.split('#')[1])
    const oldAKey = `${REPO_KEY}#${oldANum}`
    const siblingBKey = `${REPO_KEY}#${siblingBNum}`
    assert.equal(isSummaryIntake(fx.intakeStore.getTakeover(fx.parentRef)), false)

    // Register downstream #15 waiting on oldA (and simulate stale executableScope='ready' to test rebind downgrade).
    fx.writeGhState(s => {
      s.issues[15].blockedBy = [oldANum]
      s.issues[oldANum].blocking = [15]
    })
    const rootSnap = fx.intakeStore.getTakeover(fx.parentRef)
    const snapFile = path.join(fx.stateDir, 'intakes.json')
    const raw = JSON.parse(fs.readFileSync(snapFile, 'utf8'))
    const rawRoot = raw.intakes.find(r => r.number === 10)
    rawRoot.plan.items.push({
      key: `${REPO_KEY}#15`, repoKey: REPO_KEY, owner: OWNER, repo: REPO_NAME, number: 15,
      title: '下游等待子单', state: 'OPEN', url: issueUrl(15), role: 'child', summary: false,
      parentKey: fx.parentRef.key, iterationKey: fx.parentRef.key, included: true,
      dependencies: [oldAKey], dependencyBlockers: [oldAKey], dependencyDetails: [{ key: oldAKey }],
      executableScope: 'ready',
      queue: { ready: true, readyAt: '2026-12-28T01:00:00Z', blockers: [oldAKey], manualPriority: 0, unlockCount: 0, resume: false },
    })
    fs.writeFileSync(snapFile, JSON.stringify(raw, null, 2))
    const intakeStore2 = openIntakeStore(snapFile)
    intakeStore2.takeOver({
      space: fx.space, ref: refOf(15),
      issue: { key: `${REPO_KEY}#15`, repoKey: REPO_KEY, owner: OWNER, repo: REPO_NAME, number: 15, title: '下游等待子单', state: 'OPEN', url: issueUrl(15), labels: [], bodyExcerpt: '', bodyTruncated: false, createdAt: '2026-12-28T01:00:00Z', updatedAt: '2026-12-28T01:00:00Z' },
      sessionId: 'mgr-1', model: null, startRequested: true, parentKey: fx.parentRef.key, directParentKey: fx.parentRef.key, role: 'child',
      queue: { ready: false, readyAt: null, blockers: [oldAKey], manualPriority: 0, unlockCount: 0, resume: false },
      claimMainSession: false,
    })
    fx.intakeStore = intakeStore2
    assert.ok(rootSnap)

    // 2. #255 interrupted rebind (removeBlockedBy fails once).
    fx.writeGhState(s => { s.failRemoveBlockedByOnce = true })
    const replaceArgs = {
      reference: REPO + '#10',
      oldReference: REPO + '#' + oldANum,
      reason: '旧拆分边界有误需替换为新子单C',
      replacement: { title: '子项C（替代A）', scope: '新范围C', acceptance: '新验收C' },
      preservedOutcomes: ['保留旧调研记录 R-1'],
    }
    await assert.rejects(() => executeReplaceSplitIssue({ ...fx.baseOpts('exec-1'), ...replaceArgs }), err => err.code === 'SPLIT_REPLACE_DOWNSTREAM_REBIND_FAILED')
    const pendingAfterRebindFail = findUnresolvedPendingSplits({ ref: fx.parentRef, record: fx.intakeStore.getTakeover(fx.parentRef), rootRecord: fx.intakeStore.getTakeover(fx.parentRef) })
    assert.equal(pendingAfterRebindFail.some(u => u.kind === 'split-replace' && u.stage === 'downstream-remove-failed'), true)

    // #256 must refuse conversion during interrupted rebind.
    const convertOpts = (overrides = {}) => ({
      listSpaces: () => fx.hiveStore.listSpaces({ includeArchived: true }),
      workspaceRegistry: fx.workspaceRegistry,
      intakeStore: fx.intakeStore,
      executionStore: fx.executionStore,
      agent: { session: { id: 'owner-1', header: { cwd: fx.repoDir }, events: [] } },
      reference: REPO + '#10',
      mode: 'handover-summary',
      exec: execFileAsync, ghPath: fx.ghPath, env: fx.env,
      ...overrides,
    })
    await assert.rejects(() => executeOwnerConvert(convertOpts()), err => err.code === 'OWNER_CONVERT_SPLIT_PENDING')
    assert.equal(isSummaryIntake(fx.intakeStore.getTakeover(fx.parentRef)), false)
    assert.equal(fx.executionStore.getById('exec-10').seats.at(-1).status, 'held')

    // 3. #255 retry hits plan-sync-pending (simulated PATCH failure on parent plan comment).
    const failPatchExec = async (file, args, opts) => {
      if (args[0] === 'api' && args.includes('PATCH')) throw new Error('模拟父计划写入失败')
      return execFileAsync(file, args, opts)
    }
    const syncPendingRes = await executeReplaceSplitIssue({ ...fx.baseOpts('exec-1'), exec: failPatchExec, ...replaceArgs })
    assert.equal(syncPendingRes.status, 'plan-sync-pending')
    const newCKey = syncPendingRes.newChild.key
    const newCNum = Number(newCKey.split('#')[1])
    assert.equal(syncPendingRes.oldChild.state, 'CLOSED')
    assert.equal(syncPendingRes.oldChild.stateReason, 'NOT_PLANNED')
    assert.equal(syncPendingRes.oldChild.countedAsCompleted, false)

    // Downstream #15 MUST be rebound to newC and NOT mis-released in collectReadyQueue.
    const rootAfterReplace = fx.intakeStore.getTakeover(fx.parentRef)
    const dsPlanItem = rootAfterReplace.plan.items.find(i => i.key === `${REPO_KEY}#15`)
    assert.deepEqual(dsPlanItem.dependencies, [newCKey])
    assert.equal(dsPlanItem.queue.ready, false)
    assert.equal(dsPlanItem.executableScope, 'takeover-blocked')
    const queueWhilePending = collectReadyQueue(fx.intakeStore.listTakeovers())
    assert.equal(queueWhilePending.some(e => e.key === `${REPO_KEY}#15`), false)

    // #256 MUST still refuse conversion while plan-sync-pending!
    await assert.rejects(() => executeOwnerConvert(convertOpts()), err => err.code === 'OWNER_CONVERT_SPLIT_PENDING')
    assert.equal(isSummaryIntake(fx.intakeStore.getTakeover(fx.parentRef)), false)
    assert.equal(fx.executionStore.getById('exec-10').seats.at(-1).status, 'held')

    // collectSummaryChildren must categorize oldA (NOT_PLANNED) as cancelled, never delivered/completed.
    const childBuckets = collectSummaryChildren({ intakeRecords: fx.intakeStore.listTakeovers(), targetKey: fx.parentRef.key, githubSubIssues: [{ key: oldAKey, repoKey: REPO_KEY, number: oldANum, state: 'CLOSED' }, { key: newCKey, repoKey: REPO_KEY, number: newCNum, state: 'OPEN' }] })
    assert.equal(childBuckets.cancelledChildKeys.includes(oldAKey), true)
    assert.equal(childBuckets.closedDeliveredKeys.includes(oldAKey), false)

    // 4. Retry #255 -> completes plan sync cleanly with zero residual old links.
    const doneReplace = await executeReplaceSplitIssue({ ...fx.baseOpts('exec-1'), ...replaceArgs })
    assert.equal(doneReplace.status, 'replaced')
    assert.equal(doneReplace.verified, true)
    const planAfter = await readIssuePlan({ exec: execFileAsync, env: fx.env, ghPath: fx.ghPath, repoPath: fx.repoDir, expectedLogin: 'bot-dev', reference: fx.parentRef.key })
    assert.equal(planAfter.status, 'unique')
    const allLinks = collectAllPlanLinks(planAfter.plan.steps)
    assert.equal(allLinks.some(l => l.includes('#' + oldANum)), false, 'residual old link found: ' + JSON.stringify(allLinks))
    assert.equal(allLinks.some(l => l.includes('#' + newCNum)), true)
    assert.equal(allLinks.some(l => l.includes('#' + siblingBNum)), true)

    // Historical evidence and new child authorization preserved.
    const rootFinalReplace = fx.intakeStore.getTakeover(fx.parentRef)
    const newCSplit = rootFinalReplace.plan.ownerSplits.find(s => s.key === newCKey)
    assert.equal(newCSplit.replacesKey, oldAKey)
    assert.equal(newCSplit.authorization.authorized, true)
    assert.equal(newCSplit.authorization.originSessionId, 'exec-1')
    assert.equal(newCSplit.inheritedStart, true)
    assert.ok(newCSplit.splitMeta.existingOutcomes.includes('保留旧调研记录 R-1'))
    const oldAItem = rootFinalReplace.plan.items.find(i => i.key === oldAKey)
    assert.equal(oldAItem.replacementKey, newCKey)
    assert.equal(oldAItem.closeReason, 'NOT_PLANNED')
    assert.equal(oldAItem.countedAsCompleted, false)

    // Register downstream #15 in plan steps as split or close it as COMPLETED so #256 evaluates recipients cleanly.
    fx.writeGhState(s => {
      const parsed = parseIssuePlan(s.issues[10].comments[0].body, fx.parentRef.key)
      const steps = [...parsed.steps, { id: 's3', title: '下游联调', status: 'split', link: REPO + '#15', children: [] }]
      s.issues[10].comments[0].body = prepareIssuePlan(fx.parentRef, { goal: parsed.goal, explicitOrder: parsed.explicitOrder, steps }).markdown
    })

    const validHandover = {
      verified: true,
      remainingResponsibility: { none: true, note: '全部拆出并移交' },
      recipients: [
        { reference: REPO + '#' + newCNum, verified: true },
        { reference: REPO + '#' + siblingBNum, verified: true },
        { reference: REPO + '#15', verified: true },
      ],
      acceptance: [{ text: '完成核心模块', status: 'handed-over', recipient: REPO + '#' + newCNum }],
    }

    // 5a. #256 rejects naming old replaced child oldA.
    await assert.rejects(() => executeOwnerConvert(convertOpts({
      handover: { ...validHandover, recipients: [{ reference: REPO + '#' + oldANum, verified: true }, { reference: REPO + '#' + siblingBNum, verified: true }, { reference: REPO + '#15', verified: true }] },
    })), err => err.code === 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED')

    // 5b. #256 rejects reverted plan comment referencing oldA (child-replaced).
    const syncedPlanBody = fx.readGhState().issues[10].comments[0].body
    fx.writeGhState(s => { s.issues[10].comments[0].body = syncedPlanBody.replaceAll(REPO + '#' + newCNum, REPO + '#' + oldANum) })
    await assert.rejects(() => executeOwnerConvert(convertOpts({ handover: validHandover })), err => err.code === 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED' && String(err.message).includes('child-replaced:' + newCKey))

    // 5c. #256 rejects when replacement target newC is missing from BOTH plan and GitHub subIssues.
    fx.writeGhState(s => {
      s.issues[10].comments[0].body = prepareIssuePlan(fx.parentRef, {
        goal: '交付核心模块', explicitOrder: [],
        steps: [
          { id: 's1', title: '拆分核心实现', status: 'split', link: REPO + '#' + siblingBNum, children: [] },
          { id: 's2', title: '基线整理', status: 'completed' },
          { id: 's3', title: '下游联调', status: 'split', link: REPO + '#15', children: [] },
        ],
      }).markdown
      s.issues[10].subIssues = s.issues[10].subIssues.filter(n => n !== newCNum)
    })
    await assert.rejects(() => executeOwnerConvert(convertOpts({ handover: validHandover })), err => err.code === 'OWNER_CONVERT_UNACCOUNTED_SUBISSUE' && err.details?.missing?.includes(newCKey))

    // Restore synced plan and GitHub subIssues.
    fx.writeGhState(s => {
      s.issues[10].comments[0].body = syncedPlanBody
      if (!s.issues[10].subIssues.includes(newCNum)) s.issues[10].subIssues.push(newCNum)
    })

    // 5d. #256 TOCTOU check rejects a split-replace-pending appended during readPlan.
    await assert.rejects(() => executeOwnerConvert(convertOpts({
      handover: validHandover,
      readPlan: async args => {
        const res = await readIssuePlan(args)
        fx.intakeStore.recordActivity({
          repoKey: REPO_KEY, number: 10, type: 'split-replace-pending', sessionId: 'exec-1',
          detail: { parentKey: fx.parentRef.key, oldKey: newCKey, stepId: 's1', dedupeKey: 'dk-race', stage: 'create-intent' },
        })
        return res
      },
    })), err => err.code === 'OWNER_CONVERT_SPLIT_PENDING')
    // Mark the race simulation complete so step 6 can proceed.
    fx.intakeStore.recordActivity({
      repoKey: REPO_KEY, number: 10, type: 'split-replace-pending', sessionId: 'exec-1',
      detail: { parentKey: fx.parentRef.key, oldKey: newCKey, stepId: 's1', dedupeKey: 'dk-race', stage: 'completed' },
    })

    // 6. #256 happy path converts parent to pure summary without closing GitHub issue, and is idempotent.
    const converted = await executeOwnerConvert(convertOpts({ handover: validHandover }))
    assert.equal(converted.mode, 'handover-summary')
    assert.equal(converted.summaryOnly, true)
    assert.equal(converted.issueClosed, false)
    assert.equal(converted.autoClosed, false)
    assert.equal(converted.seatReleased, true)
    assert.equal(converted.preserved.sessionId, 'exec-1')
    assert.equal(fs.realpathSync(converted.preserved.worktreePath), fs.realpathSync(fx.repoDir))
    assert.equal(isSummaryIntake(fx.intakeStore.getTakeover(fx.parentRef)), true)
    assert.equal(fx.readGhState().issues[10].state, 'OPEN')
    assert.equal(fx.readGhState().closeCalls.some(c => c.number === 10), false)
    const again = await executeOwnerConvert(convertOpts({ handover: validHandover }))
    assert.equal(again.changed, false)
    assert.equal(again.idempotent, true)
  } finally {
    fx.cleanup()
  }
})

test('case/URL-variant plan link replacement leaves zero residual old links', async () => {
  const fx = setupFixture()
  try {
    const splitRes = await executeExecutorSplitIssue({
      ...fx.baseOpts('exec-1'), reference: REPO + '#10', stepId: 's1', reason: '多子单拆分',
      children: [
        { title: '子项A', scope: '范围A', acceptance: '验收A' },
        { title: '子项B', scope: '范围B', acceptance: '验收B' },
      ],
    })
    const oldANum = Number(splitRes.added[0].key.split('#')[1])
    const siblingBNum = Number(splitRes.added[1].key.split('#')[1])
    // Rewrite oldA link in parent plan using trailing-slash URL variant.
    fx.writeGhState(s => {
      const parsed = parseIssuePlan(s.issues[10].comments[0].body, fx.parentRef.key)
      const variantUrl = issueUrl(oldANum) + '/'
      const patch = steps => steps.map(st => ({
        ...st,
        link: st.link && st.link.includes('#' + oldANum) ? variantUrl : st.link,
        children: patch(st.children || []),
      }))
      s.issues[10].comments[0].body = prepareIssuePlan(fx.parentRef, { goal: parsed.goal, explicitOrder: parsed.explicitOrder, steps: patch(parsed.steps) }).markdown
    })
    const rep = await executeReplaceSplitIssue({
      ...fx.baseOpts('exec-1'), reference: REPO + '#10', oldReference: REPO + '#' + oldANum,
      reason: '替换 URL 变体旧链接', replacement: { title: '子项C', scope: '范围C', acceptance: '验收C' },
    })
    assert.equal(rep.status, 'replaced')
    const planAfter = await readIssuePlan({ exec: execFileAsync, env: fx.env, ghPath: fx.ghPath, repoPath: fx.repoDir, expectedLogin: 'bot-dev', reference: fx.parentRef.key })
    const links = collectAllPlanLinks(planAfter.plan.steps)
    assert.equal(links.some(l => l.includes(String(oldANum))), false, 'residual URL variant link: ' + JSON.stringify(links))
    assert.equal(links.some(l => l.includes('#' + siblingBNum)), true)
  } finally {
    fx.cleanup()
  }
})

test('applySplitReplacement clears stale cancel fields on reactivated replacement item and evaluateCompleteHandover isolates spaces', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join-store-'))
  try {
    const store = openIntakeStore(path.join(dir, 'intakes.json'))
    const space = { id: 'sp-1', name: 'S1', repo: { repoName: REPO_NAME } }
    const parentRef = refOf(10)
    const oldRef = refOf(21)
    const newRef = refOf(22)
    store.takeOver({ space, ref: parentRef, issue: { key: parentRef.key, repoKey: REPO_KEY, owner: OWNER, repo: REPO_NAME, number: 10, title: 'P', state: 'OPEN', url: parentRef.url }, sessionId: 'mgr', startRequested: true, claimMainSession: true })
    store.applyOwnerSplit({
      space, rootRef: parentRef, parentKey: parentRef.key, sessionId: 'exec', keepParentExecutable: true,
      entries: [{
        ref: oldRef, issue: { key: oldRef.key, repoKey: REPO_KEY, owner: OWNER, repo: REPO_NAME, number: 21, title: 'Old', state: 'OPEN', url: oldRef.url },
        item: { key: oldRef.key, repoKey: REPO_KEY, owner: OWNER, repo: REPO_NAME, number: 21, title: 'Old', state: 'OPEN', url: oldRef.url, role: 'child', summary: false, parentKey: parentRef.key, iterationKey: parentRef.key, included: true, dependencies: [], queue: { ready: true, blockers: [] } },
        inheritedStart: true, created: true, splitMeta: { source: 'executor-authorized-split', originTicketKey: parentRef.key, originPlanStepId: 's1', dedupeKey: 'd1' },
      }],
    })
    // Pre-seed a previously cancelled item for newRef.
    const f = path.join(dir, 'intakes.json')
    const doc = JSON.parse(fs.readFileSync(f, 'utf8'))
    doc.intakes[0].plan.items.push({
      key: newRef.key, repoKey: REPO_KEY, owner: OWNER, repo: REPO_NAME, number: 22, title: 'New', state: 'OPEN', url: newRef.url,
      role: 'child', summary: false, parentKey: parentRef.key, iterationKey: parentRef.key, included: false, cancelled: true,
      cancelReason: 'old cancel', replacementKey: refOf(99).key, closeReason: 'NOT_PLANNED', countedAsCompleted: false, executableScope: 'cancelled',
    })
    fs.writeFileSync(f, JSON.stringify(doc, null, 2))
    const store2 = openIntakeStore(f)
    store2.applySplitReplacement({
      space, rootRef: parentRef, parentKey: parentRef.key, oldRef, reason: 'reactivate', sessionId: 'exec',
      newEntry: {
        ref: newRef, issue: { key: newRef.key, repoKey: REPO_KEY, owner: OWNER, repo: REPO_NAME, number: 22, title: 'New', state: 'OPEN', url: newRef.url },
        item: { key: newRef.key, repoKey: REPO_KEY, owner: OWNER, repo: REPO_NAME, number: 22, title: 'New', state: 'OPEN', url: newRef.url, role: 'child', summary: false, parentKey: parentRef.key, iterationKey: parentRef.key, included: true, dependencies: [], queue: { ready: true, blockers: [] } },
        inheritedStart: true, created: false, splitMeta: { source: 'executor-authorized-split', originTicketKey: parentRef.key, originPlanStepId: 's1', dedupeKey: 'd2' },
      },
    })
    const reactivated = store2.getTakeover(parentRef).plan.items.find(i => i.key === newRef.key)
    assert.equal(reactivated.included, true)
    assert.equal(reactivated.cancelled, false)
    assert.equal(reactivated.cancelReason, undefined)
    assert.equal(reactivated.replacementKey, undefined)
    assert.equal(reactivated.closeReason, undefined)
    assert.equal(reactivated.countedAsCompleted, undefined)
    assert.notEqual(reactivated.executableScope, 'cancelled')

    // Cross-space record marked cancelled must NOT cause child in sp-1 to look cancelled.
    const otherSpaceRecord = { id: 'other-22', spaceId: 'sp-other', repoKey: REPO_KEY, number: 22, scope: { state: 'cancelled' } }
    const parentIssue = { state: 'OPEN', body: '', bodyTruncated: false, subIssues: [{ key: newRef.key, repoKey: REPO_KEY, number: 22, state: 'OPEN', url: newRef.url }] }
    const childIssues = new Map([[newRef.key, { key: newRef.key, repoKey: REPO_KEY, number: 22, state: 'OPEN', url: newRef.url, parent: { key: parentRef.key } }]])
    const verdict = evaluateCompleteHandover({
      ref: parentRef, record: store2.getTakeover(parentRef), rootRecord: store2.getTakeover(parentRef),
      parentIssue, planStatus: 'unique',
      parentPlan: { valid: true, checkboxMismatches: [], steps: [{ id: 's1', title: 'S', status: 'split', link: REPO + '#22', children: [] }] },
      childIssuesByKey: childIssues, intakeRecords: [...store2.listTakeovers(), otherSpaceRecord],
      handover: { verified: true, remainingResponsibility: { none: true }, recipients: [{ reference: REPO + '#22', verified: true }], acceptance: [] },
    })
    assert.equal(verdict.complete, true)

    // collectSummaryChildren treats NOT_PLANNED / countedAsCompleted:false as cancelled even if cancelled flag absent.
    const buckets = collectSummaryChildren({
      targetKey: parentRef.key,
      intakeRecords: [{ id: 'r1', repoKey: REPO_KEY, number: 10, plan: { items: [{ key: oldRef.key, parentKey: parentRef.key, included: true, state: 'CLOSED', closeReason: 'NOT_PLANNED', countedAsCompleted: false }] } }],
    })
    assert.deepEqual(buckets.cancelledChildKeys, [oldRef.key])
    assert.deepEqual(buckets.closedDeliveredKeys, [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function bootAppliedPlugin(t, fx, { repoProhibitions = null } = {}) {
  if (repoProhibitions) {
    const spacesPath = path.join(fx.stateDir, 'spaces.json')
    const raw = JSON.parse(fs.readFileSync(spacesPath, 'utf8'))
    raw.spaces[0].repo.prohibitions = repoProhibitions
    fs.writeFileSync(spacesPath, JSON.stringify(raw, null, 2))
  }
  const prevEnv = {
    PATH: process.env.PATH,
    FAKE_GH_STATE: process.env.FAKE_GH_STATE,
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  }
  process.env.PATH = fx.env.PATH
  process.env.FAKE_GH_STATE = fx.env.FAKE_GH_STATE
  process.env.HOME = fx.env.HOME
  process.env.XDG_CONFIG_HOME = fx.env.XDG_CONFIG_HOME
  process.env.GIT_CONFIG_GLOBAL = fx.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_NOSYSTEM = fx.env.GIT_CONFIG_NOSYSTEM
  const captured = []
  const disposers = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: fx.workspaceRegistry,
    workingDirectory: { get: () => fx.repoDir },
    agents: { get: sid => sid === 'owner-1' ? { status: 'idle', inject: noop } : undefined },
    sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
    sessions: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect: fn => { const r = typeof fn === 'function' ? fn() : null; if (typeof r === 'function') disposers.push(r); return r },
    reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    workspaceRegistry: fx.workspaceRegistry, agents: stubs.agents, inject: (_deps, cb) => cb(ctx),
  }
  apply(ctx, { stateDir: fx.stateDir, workRecordAutoRecovery: false, pollEnabled: false })
  const lifecycleFile = path.join(fx.stateDir, 'lifecycle.json')
  const gate = openLifecycleGate(lifecycleFile)
  gate.recordReconciliation({ report: { entries: [] } })
  gate.manualResume()
  const future = new Date(Date.now() + 2000)
  fs.utimesSync(lifecycleFile, future, future)
  let cleaned = false
  const dispose = () => {
    if (cleaned) return
    cleaned = true
    for (const fn of disposers.splice(0).reverse()) { try { fn() } catch {} }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  t.after(dispose)
  const agentOf = sid => ({ session: { id: sid, header: { cwd: fx.repoDir }, events: [] }, model: { current: () => 'test-model' } })
  const tool = name => { const found = captured.find(d => d.name === name); assert.ok(found, 'tool not registered: ' + name); return found }
  const loadGroup = async (group, sid = 'exec-1') => { const entry = captured.find(d => d.name === 'hive_tools'); if (entry) await entry.execute({ group }, { agent: agentOf(sid) }) }
  return { tool, loadGroup, agentOf, dispose }
}

test('real plugin.apply(): hive_replace_split_issue guards offline plans, participation receipts, prohibitions, recovers plan-sync-pending, and blocks post-summary redispatch', async t => {
  const fx = setupFixture()
  t.after(() => fx.cleanup())
  const planKey = planSyncWorkKey(fx.space.id, fx.parentRef.key)
  const wrPath = path.join(fx.stateDir, 'work-records.json')
  const partPath = path.join(fx.stateDir, 'participations.json')
  const savePlanRecord = patch => {
    const ws = openWorkRecordStore(wrPath)
    const base = ws.get(fx.parentRef.key, planKey) ?? {
      workKey: planKey, issueKey: fx.parentRef.key, spaceId: fx.space.id,
      ref: fx.parentRef, role: 'execution', kind: 'plan', node: 'plan',
      status: 'deferred', pendingWrite: false, absenceChecks: 0, attempts: [],
    }
    const next = { ...base, ...patch }
    ws.save(next)
    return next
  }
  const readPlanRecord = () => openWorkRecordStore(wrPath).get(fx.parentRef.key, planKey)
  const writeCountSnapshot = s => ({
    created: s.created.length,
    deps: s.dependencyLinks.length,
    removedDeps: s.removedDependencyLinks.length,
    comments: s.commentWrites.length,
    closes: s.closeCalls.length,
  })

  // 1. Split one erroneous child oldA via real plugin.apply() + hive_executor_split_issue.
  const initApp = bootAppliedPlugin(t, fx)
  await initApp.loadGroup('assignments', 'exec-1')
  const splitRes = await initApp.tool('hive_executor_split_issue').execute({
    reference: REPO + '#10', stepId: 's1', reason: '拆出初始子项',
    children: [{ title: '旧错误子项A', scope: '范围A', acceptance: '验收A' }],
  }, { agent: initApp.agentOf('exec-1') })
  assert.equal(splitRes.status, 'split')
  const oldAKey = splitRes.added[0].key
  const oldANum = Number(oldAKey.split('#')[1])
  fx.writeGhState(s => {
    s.issues[15].blockedBy = [oldANum]
    s.issues[oldANum].blocking = [15]
  })
  initApp.dispose()

  const basePlanComment = fx.readGhState().issues[10].comments[0]
  const baseParsedPlan = parseIssuePlan(basePlanComment.body, fx.parentRef.key)
  const basePrepared = prepareIssuePlan(fx.parentRef, {
    goal: baseParsedPlan.goal, explicitOrder: baseParsedPlan.explicitOrder, note: baseParsedPlan.note ?? null, steps: baseParsedPlan.steps,
  })
  const replaceArgs = {
    reference: REPO + '#10',
    oldReference: REPO + '#' + oldANum,
    reason: '纠错替换为子项C',
    replacement: { title: '替代子项C', scope: '新范围C', acceptance: '新验收C' },
  }

  // 2. Real prohibition negative case via plugin.apply() -> status: prohibited, zero GitHub writes.
  {
    const prohFx = setupFixture()
    t.after(() => prohFx.cleanup())
    const prepApp = bootAppliedPlugin(t, prohFx)
    await prepApp.loadGroup('assignments', 'exec-1')
    const sRes = await prepApp.tool('hive_executor_split_issue').execute({
      reference: REPO + '#10', stepId: 's1', reason: '预拆子项',
      children: [{ title: '待禁令子项', scope: '范围', acceptance: '验收' }],
    }, { agent: prepApp.agentOf('exec-1') })
    const pOldNum = Number(sRes.added[0].key.split('#')[1])
    prepApp.dispose()
    const beforeWrites = writeCountSnapshot(prohFx.readGhState())
    const prohApp = bootAppliedPlugin(t, prohFx, { repoProhibitions: ['禁止拆分'] })
    await prohApp.loadGroup('coordination', 'exec-1')
    const prohRes = await prohApp.tool('hive_replace_split_issue').execute({
      reference: REPO + '#10', oldReference: REPO + '#' + pOldNum, reason: '禁令负例',
      replacement: { title: '不应创建', scope: '不应创建', acceptance: '不应创建' },
    }, { agent: prohApp.agentOf('exec-1') })
    prohApp.dispose()
    assert.equal(prohRes.status, 'prohibited')
    assert.equal(prohRes.wrote, false)
    assert.equal(prohRes.verified, false)
    assert.deepEqual(writeCountSnapshot(prohFx.readGhState()), beforeWrites)
  }

  // 3. Offline same-step conflict & unverified write MUST block before first external write without overwriting ledger.
  const sameStepOffline = prepareIssuePlan(fx.parentRef, {
    goal: basePrepared.goal, explicitOrder: basePrepared.explicitOrder, note: '离线同步骤修改',
    steps: basePrepared.steps.map(s => s.id === 's1' ? { ...s, reason: '离线修改了s1' } : s),
  })
  const preBlockCases = [
    {
      name: 'deferred same-step conflict',
      expectedStatus: 'conflict',
      record: {
        status: 'deferred', pendingWrite: false, gap: { code: 'github-unavailable', message: 'offline' },
        baseline: { comment: { rawId: 100, url: basePlanComment.url, author: 'bot-dev', digest: basePrepared.digest }, plan: basePrepared },
        pendingPlan: { action: 'update', plan: sameStepOffline, baseDigest: basePrepared.digest, basePlan: basePrepared },
      },
    },
    {
      name: 'unverified pending write',
      expectedStatus: 'unverified',
      record: {
        status: 'unverified', pendingWrite: true, expectedDigest: 'deadbeef', targetOperation: 'update', targetCommentId: 100,
        gap: { code: 'receipt-unconfirmed', message: 'unknown write' },
      },
    },
  ]
  for (const item of preBlockCases) {
    savePlanRecord(item.record)
    const beforeRec = readPlanRecord()
    const beforeWrites = writeCountSnapshot(fx.readGhState())
    const app = bootAppliedPlugin(t, fx)
    await app.loadGroup('coordination', 'exec-1')
    const res = await app.tool('hive_replace_split_issue').execute(replaceArgs, { agent: app.agentOf('exec-1') })
    app.dispose()
    assert.equal(res.status, item.expectedStatus, item.name)
    assert.equal(res.wrote, false, item.name)
    assert.equal(res.verified, false, item.name)
    assert.deepEqual(writeCountSnapshot(fx.readGhState()), beforeWrites, item.name + ' must do zero gh writes')
    assert.deepEqual(readPlanRecord(), beforeRec, item.name + ' must preserve offline plan record')
  }

  // 4. Unreconciled participation receipts (pendingReports & dispatch-unknown) MUST block before first external write.
  savePlanRecord({ status: 'verified', pendingWrite: false, pendingPlan: null, gap: null, conflict: null, baseline: { comment: { rawId: 100, url: basePlanComment.url, author: 'bot-dev', digest: basePrepared.digest }, plan: basePrepared } })
  const partCases = [
    {
      name: 'participation pendingReports',
      expectedStatus: 'deferred',
      issueDoc: {
        issueKey: fx.parentRef.key, repoKey: REPO_KEY, number: 10, spaceId: fx.space.id,
        primaryExecutorSessionId: 'exec-1', assignments: [],
        pendingReports: [{ assignmentId: 'pa-0000000000000001', steps: [{ id: 's2', status: 'completed' }] }],
      },
    },
    {
      name: 'participation dispatch-unknown on s1',
      expectedStatus: 'unverified',
      issueDoc: {
        issueKey: fx.parentRef.key, repoKey: REPO_KEY, number: 10, spaceId: fx.space.id,
        primaryExecutorSessionId: 'exec-1',
        assignments: [{ assignmentId: 'pa-0000000000000002', kind: 'participant', contextMode: 'isolated', sessionId: 'part-1', status: 'dispatch-unknown', stepIds: ['s1'] }],
      },
    },
  ]
  for (const item of partCases) {
    const ps = openParticipationStore(partPath)
    ps.saveIssue(item.issueDoc)
    const beforePart = openParticipationStore(partPath).getIssue(fx.parentRef.key)
    const beforeWrites = writeCountSnapshot(fx.readGhState())
    const app = bootAppliedPlugin(t, fx)
    await app.loadGroup('coordination', 'exec-1')
    const res = await app.tool('hive_replace_split_issue').execute(replaceArgs, { agent: app.agentOf('exec-1') })
    app.dispose()
    assert.equal(res.status, item.expectedStatus, item.name)
    assert.equal(res.wrote, false, item.name)
    assert.deepEqual(writeCountSnapshot(fx.readGhState()), beforeWrites, item.name + ' must do zero gh writes')
    assert.deepEqual(openParticipationStore(partPath).getIssue(fx.parentRef.key), beforePart, item.name + ' must preserve participation receipt')
  }
  // Clear participation blockers.
  openParticipationStore(partPath).saveIssue({ issueKey: fx.parentRef.key, repoKey: REPO_KEY, number: 10, spaceId: fx.space.id, primaryExecutorSessionId: 'exec-1', assignments: [] })

  // 5. Offline unrelated-step edit (s2) safely 3-way merges; injected PATCH failure returns plan-sync-pending (not replaced), blocks summary convert, and recovers cleanly.
  const unrelatedOffline = prepareIssuePlan(fx.parentRef, {
    goal: basePrepared.goal, explicitOrder: basePrepared.explicitOrder, note: '离线s2补充说明',
    steps: basePrepared.steps.map(s => s.id === 's2' ? { ...s, reason: '已本地复核离线基线' } : s),
  })
  savePlanRecord({
    status: 'deferred', pendingWrite: false, gap: { code: 'github-unavailable', message: 'offline s2' },
    baseline: { comment: { rawId: 100, url: basePlanComment.url, author: 'bot-dev', digest: basePrepared.digest }, plan: basePrepared },
    pendingPlan: { action: 'update', plan: unrelatedOffline, baseDigest: basePrepared.digest, basePlan: basePrepared },
  })
  fx.writeGhState(s => { s.failPatchOnce = true })
  const syncFailApp = bootAppliedPlugin(t, fx)
  await syncFailApp.loadGroup('coordination', 'exec-1')
  const pendingRes = await syncFailApp.tool('hive_replace_split_issue').execute(replaceArgs, { agent: syncFailApp.agentOf('exec-1') })
  assert.equal(pendingRes.status, 'plan-sync-pending')
  assert.equal(pendingRes.verified, false)
  assert.equal(pendingRes.oldChild.state, 'CLOSED')
  assert.equal(pendingRes.oldChild.stateReason, 'NOT_PLANNED')
  assert.equal(pendingRes.oldChild.countedAsCompleted, false)
  const newCKey = pendingRes.newChild.key
  const newCNum = Number(newCKey.split('#')[1])
  await assert.rejects(() => syncFailApp.tool('hive_owner_convert').execute({
    reference: REPO + '#10', mode: 'handover-summary',
  }, { agent: syncFailApp.agentOf('owner-1') }), err => err.code === 'OWNER_CONVERT_SPLIT_PENDING')
  syncFailApp.dispose()

  // Retry recovers parent plan sync while preserving offline s2 edit & note, with zero residual oldA links.
  const recoverApp = bootAppliedPlugin(t, fx)
  await recoverApp.loadGroup('coordination', 'exec-1')
  const doneRes = await recoverApp.tool('hive_replace_split_issue').execute(replaceArgs, { agent: recoverApp.agentOf('exec-1') })
  assert.equal(doneRes.status, 'replaced')
  assert.equal(doneRes.verified, true)
  const planAfter = await readIssuePlan({ exec: execFileAsync, env: fx.env, ghPath: fx.ghPath, repoPath: fx.repoDir, expectedLogin: 'bot-dev', reference: fx.parentRef.key })
  assert.equal(planAfter.status, 'unique')
  const s2After = planAfter.plan.steps.find(s => s.id === 's2')
  assert.equal(s2After?.reason, '已本地复核离线基线')
  assert.ok(String(planAfter.plan.note ?? '').includes('离线s2补充说明'), 'offline note must be preserved: ' + planAfter.plan.note)
  const allLinks = collectAllPlanLinks(planAfter.plan.steps)
  assert.equal(allLinks.some(l => l.includes('#' + oldANum)), false)
  assert.equal(allLinks.some(l => l.includes('#' + newCNum)), true)
  assert.equal(readPlanRecord()?.status, 'verified')
  const reusedRes = await recoverApp.tool('hive_replace_split_issue').execute(replaceArgs, { agent: recoverApp.agentOf('exec-1') })
  assert.equal(reusedRes.status, 'reused')
  assert.equal(reusedRes.wrote, false)
  recoverApp.dispose()

  // 6. Convert parent to summary via real plugin.apply(), then verify no redispatch / split / replace by execution.
  fx.writeGhState(s => {
    const parsed = parseIssuePlan(s.issues[10].comments[0].body, fx.parentRef.key)
    const steps = [...parsed.steps, { id: 's3', title: '下游联调', status: 'split', link: REPO + '#15', children: [] }]
    s.issues[10].comments[0].body = prepareIssuePlan(fx.parentRef, { goal: parsed.goal, explicitOrder: parsed.explicitOrder, note: parsed.note ?? null, steps }).markdown
  })
  const convApp = bootAppliedPlugin(t, fx)
  const convRes = await convApp.tool('hive_owner_convert').execute({
    reference: REPO + '#10', mode: 'handover-summary',
    handover: {
      verified: true,
      remainingResponsibility: { none: true, note: '全部移交' },
      recipients: [{ reference: REPO + '#' + newCNum, verified: true }, { reference: REPO + '#15', verified: true }],
      acceptance: [{ text: '完成核心模块', status: 'handed-over', recipient: REPO + '#' + newCNum }],
    },
  }, { agent: convApp.agentOf('owner-1') })
  assert.equal(convRes.targetKind, 'summary')
  assert.equal(convRes.summaryOnly, true)
  assert.equal(convRes.issueClosed, false)
  assert.equal(fx.readGhState().issues[10].state, 'OPEN')
  const summaryIntake = openIntakeStore(path.join(fx.stateDir, 'intakes.json')).getTakeover(fx.parentRef)
  const summaryExec = openExecutionStore(path.join(fx.stateDir, 'executions.json')).getById('exec-10')
  assert.equal(isSummaryIntake(summaryIntake), true)
  assert.equal(summaryExec.autoResendBlocked, true)
  assert.deepEqual(supervisionTargetState({ record: summaryExec, intake: summaryIntake, space: fx.space }), { state: 'summary-only', checkable: false, reason: 'summary-only' })
  assert.equal(collectReadyQueue(openIntakeStore(path.join(fx.stateDir, 'intakes.json')).listTakeovers()).some(e => e.key === fx.parentRef.key), false)
  await convApp.loadGroup('assignments', 'exec-1')
  await assert.rejects(() => convApp.tool('hive_executor_split_issue').execute({
    reference: REPO + '#10', stepId: 's1', children: [{ title: '不应拆分', scope: 's', acceptance: 'a' }],
  }, { agent: convApp.agentOf('exec-1') }), err => err.code === 'EXECUTOR_SPLIT_SUMMARY_ONLY')
  await convApp.loadGroup('coordination', 'exec-1')
  await assert.rejects(() => convApp.tool('hive_replace_split_issue').execute(replaceArgs, { agent: convApp.agentOf('exec-1') }), err => err.code === 'EXECUTOR_SPLIT_SUMMARY_ONLY')
  convApp.dispose()
})
