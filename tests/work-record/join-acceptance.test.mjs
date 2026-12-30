import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openLifecycleGate } from '../../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { collectSummaryChildren, evaluateCompleteHandover, isSummaryIntake } from '../../plugin/dsh-ghost-hive/lib/owner/convert.js'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { parseIssuePlan, planSyncWorkKey } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'
import { openWorkRecordStore, prepareIssuePlan } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { evaluateStageReadiness } from '../../plugin/dsh-ghost-hive/lib/work-record/delivery-readiness.js'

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

function setupFixture(t) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join-acc-'))
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }))
  const stateDir = path.join(rootDir, 'state')
  const repoDir = path.join(rootDir, 'repo')
  const wtDir = path.join(rootDir, 'wt')
  const binDir = path.join(rootDir, 'bin')
  const ghCfgDir = path.join(rootDir, 'gh-cfg')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(repoDir, { recursive: true })
  fs.mkdirSync(wtDir, { recursive: true })
  fs.mkdirSync(binDir, { recursive: true })
  fs.mkdirSync(ghCfgDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' })
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${REPO}.git`], { cwd: repoDir, stdio: 'pipe' })
  execFileSync('git', ['config', '--local', 'credential.helper', ''], { cwd: repoDir, stdio: 'pipe' })
  execFileSync('git', ['config', '--local', '--add', 'credential.helper', `!env GH_CONFIG_DIR=${ghCfgDir} gh auth git-credential`], { cwd: repoDir, stdio: 'pipe' })
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'init\n')
  fs.writeFileSync(path.join(repoDir, '.ghswitch'), 'bot-dev\n')
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' })
  execFileSync('git', ['worktree', 'add', '-b', 'task/10', wtDir, 'main'], { cwd: repoDir, stdio: 'pipe' })
  const ghScript = path.join(binDir, 'gh-fake.cjs')
  const ghPath = path.join(binDir, 'gh')
  fs.writeFileSync(ghScript, FAKE_GH)
  fs.writeFileSync(ghPath, '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(ghScript) + ' "$@"\n', { mode: 0o755 })
  const stateFile = path.join(binDir, 'gh-state.json')
  const parentRef = refOf(10)
  const initialPlan = prepareIssuePlan(parentRef, {
    goal: '完成核心模块并做真机验收',
    explicitOrder: [],
    steps: [
      { id: 's1', title: '真机验收', status: 'blocked', requirement: 'required', stage: 'close', blockerKind: 'objective', blocker: '设备暂未到位', responsibility: 'self', children: [] },
    ],
  })
  const ghState = {
    repo: REPO, viewer: 'bot-dev', nextNumber: 20, nextCommentId: 100, calls: [], created: [], dependencyLinks: [], removedDependencyLinks: [], commentWrites: [], closeCalls: [],
    issues: {
      10: {
        id: 'I_10', number: 10, url: issueUrl(10), title: '父单：真机验收',
        body: '## 范围\n实现核心并完成真机验收\n\n## 验收标准\n- [ ] 真机验收',
        state: 'OPEN', stateReason: null, locked: false, author: 'bot-dev', assignees: ['bot-dev'], labels: [],
        createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z',
        comments: [{ id: 1, url: issueUrl(10) + '#issuecomment-1', body: initialPlan.markdown, author: 'bot-dev', createdAt: '2026-12-29T00:01:00Z' }],
        parent: null, subIssues: [], blockedBy: [], blocking: [],
      },
    },
  }
  fs.writeFileSync(stateFile, JSON.stringify(ghState, null, 2))
  const prevEnv = {
    PATH: process.env.PATH,
    FAKE_GH_STATE: process.env.FAKE_GH_STATE,
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  }
  process.env.PATH = binDir + path.delimiter + (prevEnv.PATH || '')
  process.env.FAKE_GH_STATE = stateFile
  process.env.HOME = rootDir
  process.env.XDG_CONFIG_HOME = rootDir
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = store.createSpace({ name: 'Alpha', multiRepoMode: false })
  const workspace = { id: 'ws-alpha', path: repoDir, title: REPO_NAME, sessionIds: ['mgr-1', 'owner-1', 'exec-1'] }
  store.bindWorkspace({
    spaceId: created.id, workspace,
    repoFacts: {
      remote: { name: 'origin', url: `https://github.com/${REPO}.git`, host: 'github.com', owner: OWNER, repo: REPO_NAME },
      account: { status: 'verified', login: 'bot-dev', host: 'github.com' },
      devBranch: { name: 'origin/main', source: 'remote', ref: 'refs/remotes/origin/main', remote: 'origin' },
      repoName: REPO_NAME, gitRoot: repoDir,
    },
  })
  store.setOwnerSession({ spaceId: created.id, sessionId: 'owner-1' })
  const space = store.getSpace(created.id)
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  intakeStore.takeOver({
    space, ref: parentRef,
    issue: { key: parentRef.key, repoKey: REPO_KEY, owner: OWNER, repo: REPO_NAME, number: 10, title: '父单：真机验收', state: 'OPEN', url: issueUrl(10), labels: [], bodyExcerpt: ghState.issues[10].body, bodyTruncated: false, createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z' },
    sessionId: 'mgr-1', model: null, startRequested: true,
    startSource: { userSeq: 2, turnSeq: 1, turn: 1 }, startSessionId: 'mgr-1',
    queue: { ready: true, readyAt: '2026-12-29T00:00:00Z', blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
    claimMainSession: true,
  })
  const execFile = path.join(stateDir, 'executions.json')
  fs.writeFileSync(execFile, JSON.stringify({
    version: 1,
    executions: [{
      id: 'exec-10', spaceId: space.id, repoKey: REPO_KEY, issueKey: parentRef.key, owner: OWNER, repo: REPO_NAME, number: 10,
      dispatchId: 'disp-10', originalSessionId: 'exec-1', sessionId: 'exec-1',
      sessions: [{ sessionId: 'exec-1', replaces: null, reason: 'initial', at: '2026-12-29T00:02:00Z' }],
      status: 'active', worktreePath: wtDir, branch: 'task/10',
      manualGate: null, deliveries: [], compaction: { count: 0 }, createdAt: '2026-12-29T00:02:00Z', updatedAt: '2026-12-29T00:02:00Z',
      seats: [{ id: 'seat-1', slotId: 'slot-1', status: 'held', acquiredAt: '2026-12-29T00:02:00Z', deliveryId: null, releasedAt: null, releaseCount: 0 }],
    }],
  }, null, 2))
  openExecutionStore(execFile)
  const wrStore = openWorkRecordStore(path.join(stateDir, 'work-records.json'))
  wrStore.save({
    workKey: planSyncWorkKey(space.id, parentRef.key), issueKey: parentRef.key, spaceId: space.id,
    ref: parentRef, role: 'execution', kind: 'plan', node: 'plan', status: 'verified', pendingWrite: false, absenceChecks: 0, attempts: [],
    commentUrl: issueUrl(10) + '#issuecomment-1', markdown: initialPlan.markdown,
    baseline: { commentDigest: initialPlan.digest, plan: parseIssuePlan(initialPlan.markdown, parentRef.key) },
  })

  return {
    rootDir, stateDir, repoDir, wtDir, stateFile, parentRef, space, ghPath,
    readGhState: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')),
    writeGhState: fn => { const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')); fn(s); fs.writeFileSync(stateFile, JSON.stringify(s, null, 2)) },
  }
}

function bootAppliedPlugin(t, fx) {
  const captured = []
  const disposers = []
  const noop = () => {}
  const workspace = { id: 'ws-alpha', path: fx.repoDir, title: REPO, sessionIds: ['mgr-1', 'owner-1', 'exec-1'] }
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { get: id => id === 'ws-alpha' ? workspace : undefined, list: () => [workspace] },
    workingDirectory: { get: () => fx.wtDir },
    agents: { get: sid => sid === 'owner-1' ? { status: 'idle', inject: noop } : undefined },
    sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
    sessions: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect: fn => { const d = typeof fn === 'function' ? fn() : null; if (typeof d === 'function') disposers.push(d); return d },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands,
    userQuestions: stubs.userQuestions, workspaceRegistry: stubs.workspaceRegistry, agents: stubs.agents,
    inject: (_deps, cb) => cb(ctx),
  }
  apply(ctx, { stateDir: fx.stateDir, workRecordAutoRecovery: false, pollEnabled: false })
  const lf = path.join(fx.stateDir, 'lifecycle.json')
  const gate = openLifecycleGate(lf)
  gate.recordReconciliation({ report: { entries: [] } })
  gate.manualResume()
  const future = new Date(Date.now() + 2000)
  fs.utimesSync(lf, future, future)
  const dispose = () => { for (const d of disposers.splice(0).reverse()) { try { d() } catch {} } }
  t.after(dispose)
  const agentOf = (sid, cwd = fx.wtDir) => ({ session: { id: sid, header: { id: sid, cwd }, events: [], readEvents: async () => [] }, model: { current: () => 'test-model' } })
  const tool = name => captured.find(d => d.name === name)
  const loadGroup = async (group, sid) => { const entry = tool('hive_tools'); if (entry) await entry.execute({ group }, { agent: agentOf(sid) }) }
  return { tool, agentOf, loadGroup, dispose }
}

test('真实 apply 入口：拆单→替换→拼写不顶替真机→兄弟缺口阻断→按阶段关单→汇总成功（旧单 NOT_PLANNED 不计完成也不永久阻断）', async t => {
  const fx = setupFixture(t)
  let app = bootAppliedPlugin(t, fx)
  const rebootApp = () => { app.dispose(); app = bootAppliedPlugin(t, fx) }
  await app.loadGroup('assignments', 'exec-1')
  // 1. 拆出 oldA + siblingB
  const splitRes = await app.tool('hive_executor_split_issue').execute({
    reference: REPO + '#10', stepId: 's1', reason: '拆出两项子单',
    children: [
      { title: '旧真机子项A', scope: '旧范围A', acceptance: '真机验收' },
      { title: '兄弟子项B', scope: '范围B', acceptance: '验收B' },
    ],
  }, { agent: app.agentOf('exec-1') })
  assert.equal(splitRes.status, 'split')
  const oldANum = Number(splitRes.added[0].key.split('#')[1])
  const sibBNum = Number(splitRes.added[1].key.split('#')[1])
  const oldAKey = `${REPO_KEY}#${oldANum}`
  const sibBKey = `${REPO_KEY}#${sibBNum}`

  // 2. 替换 oldA -> newC，保留 oldA 的 ownerSplits/replacementKey/NOT_PLANNED/countedAsCompleted:false 及父计划四项字段
  await app.loadGroup('coordination', 'exec-1')
  const repRes = await app.tool('hive_replace_split_issue').execute({
    reference: REPO + '#10', oldReference: REPO + '#' + oldANum, reason: '纠错替换为准确真机子单C',
    replacement: { title: '新真机子项C', scope: '准确范围C', acceptance: '真机验收' },
  }, { agent: app.agentOf('exec-1') })
  assert.equal(repRes.status, 'replaced')
  assert.equal(repRes.verified, true)
  const newCNum = Number(repRes.newChild.key.split('#')[1])
  const newCKey = `${REPO_KEY}#${newCNum}`
  const parentPlanNow = parseIssuePlan(fx.readGhState().issues[10].comments[0].body, fx.parentRef.key)
  const s1Now = parentPlanNow.steps.find(s => s.id === 's1')
  assert.equal(s1Now.requirement, 'required')
  assert.equal(s1Now.stage, 'close')
  assert.equal(s1Now.responsibility, 'self')
  assert.equal(s1Now.blockerKind, 'objective')
  const rootAfter = openIntakeStore(path.join(fx.stateDir, 'intakes.json')).getTakeover(fx.parentRef)
  const oldSplit = rootAfter.plan.ownerSplits.find(s => s.key === oldAKey)
  assert.equal(oldSplit.replacementKey, newCKey)
  assert.equal(oldSplit.closeReason, 'NOT_PLANNED')
  assert.equal(oldSplit.countedAsCompleted, false)

  // 3. 反例：newC 仅完成 supplementary 文档拼写检查 -> close 仍阻断且不计产品返工，merge 不被 close 阶段误拦
  const saveChildPlan = (num, steps) => {
    const cRef = refOf(num)
    const prep = prepareIssuePlan(cRef, { goal: '子单执行计划', explicitOrder: [], steps })
    const ws = openWorkRecordStore(path.join(fx.stateDir, 'work-records.json'))
    ws.save({
      workKey: planSyncWorkKey(fx.space.id, cRef.key), issueKey: cRef.key, spaceId: fx.space.id,
      ref: cRef, role: 'execution', kind: 'plan', node: 'plan', status: 'verified', pendingWrite: false, absenceChecks: 0, attempts: [],
      commentUrl: issueUrl(num) + '#issuecomment-1', markdown: prep.markdown,
      baseline: { commentDigest: prep.digest, plan: parseIssuePlan(prep.markdown, cRef.key) },
    })
  }
  saveChildPlan(newCNum, [{ id: 'docs', title: '文档拼写检查', status: 'completed', requirement: 'supplementary', stage: 'close', children: [] }])
  rebootApp()
  const rdSpell = await app.tool('hive_read_delivery_readiness').execute({ main: REPO + '#10', scope: 'auto' }, { agent: app.agentOf('owner-1', fx.repoDir) })
  assert.equal(rdSpell.stageReadiness.stages.merge.ready, true)
  assert.equal(rdSpell.stageReadiness.stages.close.ready, false)
  assert.equal(rdSpell.stageReadiness.reworkCount, 0)
  assert.ok(rdSpell.stageReadiness.pending.some(p => p.code === 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED' && p.link === newCKey))
  assert.equal(rdSpell.stageReadiness.pending.some(p => p.link === oldAKey), false, '旧项不得永久阻断')

  // 4. 反例：newC 完成真机验收但漏兄弟 siblingB -> close 仍阻断
  saveChildPlan(newCNum, [{ id: 'real', title: '真机验收', status: 'completed', requirement: 'required', stage: 'close', children: [] }])
  rebootApp()
  const rdMissSib = await app.tool('hive_read_delivery_readiness').execute({ main: REPO + '#10', scope: 'auto' }, { agent: app.agentOf('owner-1', fx.repoDir) })
  assert.equal(rdMissSib.stageReadiness.stages.close.ready, false)
  assert.ok(rdMissSib.stageReadiness.pending.some(p => p.link === sibBKey))

  // 5. 正例：siblingB 也完成必要验收 -> close 阶段就绪，且旧项 oldA 不计完成也不阻断
  saveChildPlan(sibBNum, [{ id: 'b1', title: '验收B', status: 'completed', requirement: 'required', stage: 'close', children: [] }])
  rebootApp()
  const rdOk = await app.tool('hive_read_delivery_readiness').execute({ main: REPO + '#10', scope: 'auto' }, { agent: app.agentOf('owner-1', fx.repoDir) })
  assert.equal(rdOk.stageReadiness.stages.close.ready, true)
  assert.equal(rdOk.stageReadiness.ready, true)
  assert.equal(rdOk.stageReadiness.reworkCount, 0)

  // 6. 汇总：hive_owner_convert 成功将 #10 转为 summary，oldA 计入 cancelled 而非 completed
  const convRes = await app.tool('hive_owner_convert').execute({
    reference: REPO + '#10', mode: 'handover-summary',
    handover: {
      verified: true,
      remainingResponsibility: { none: true },
      recipients: [{ reference: REPO + '#' + newCNum, verified: true }, { reference: REPO + '#' + sibBNum, verified: true }],
      acceptance: [{ text: '真机验收', status: 'handed-over', recipient: REPO + '#' + newCNum }],
    },
  }, { agent: app.agentOf('owner-1', fx.repoDir) })
  assert.equal(convRes.targetKind, 'summary')
  assert.equal(convRes.issueClosed, false)
  const intakesAfter = openIntakeStore(path.join(fx.stateDir, 'intakes.json')).listTakeovers()
  assert.equal(isSummaryIntake(intakesAfter.find(r => r.number === 10)), true)
  const summaryChildren = collectSummaryChildren({ intakeRecords: intakesAfter, targetKey: fx.parentRef.key })
  assert.ok(summaryChildren.cancelledChildKeys.includes(oldAKey))
  assert.equal(summaryChildren.closedDeliveredKeys.includes(oldAKey), false)
})

function makeMatrix({ intakes, records }) {
  const map = new Map(Object.entries(intakes))
  const workStore = { list: ({ issueKey }) => records.filter(r => r.issueKey === issueKey) }
  return { intakeLookup: k => map.get(k) ?? null, workStore }
}

const P = refOf(100).key
const MID = refOf(101).key
const OLD = refOf(102).key
const NEW1 = refOf(103).key
const NEW2 = refOf(104).key
const SIB = refOf(105).key
const planRec = (key, steps, extra = {}) => ({ issueKey: key, spaceId: 'sp1', kind: 'plan', status: 'verified', baseline: { plan: { steps } }, ...extra })

test('替换链正反例：多跳替换、循环、缺失、单边、冲突、误计完成、pending、stepId 不匹配、directParentKey 优先', () => {
  // 1. 多跳已核实替换链 old -> new1 -> new2 通过
  {
    const m = makeMatrix({
      intakes: {
        [P]: { id: 'p', spaceId: 'sp1', repoKey: REPO_KEY, number: 100, role: 'root', plan: {
          items: [
            { key: P, role: 'root', included: true },
            { key: OLD, parentKey: P, included: false, cancelled: true, replacementKey: NEW1, closeReason: 'NOT_PLANNED', countedAsCompleted: false },
            { key: NEW1, parentKey: P, included: false, cancelled: true, replacesKey: OLD, replacementKey: NEW2, closeReason: 'NOT_PLANNED', countedAsCompleted: false },
            { key: NEW2, parentKey: P, included: true, cancelled: false, replacesKey: NEW1 },
          ],
          ownerSplits: [
            { key: OLD, parentKey: P, replacementKey: NEW1, closeReason: 'NOT_PLANNED', countedAsCompleted: false, splitMeta: { originTicketKey: P, originPlanStepId: 's1', acceptance: '真机验收' } },
            { key: NEW1, parentKey: P, replacesKey: OLD, replacementKey: NEW2, closeReason: 'NOT_PLANNED', countedAsCompleted: false, splitMeta: { originTicketKey: P, originPlanStepId: 's1', replacesKey: OLD, acceptance: '真机验收' } },
            { key: NEW2, parentKey: P, replacesKey: NEW1, splitMeta: { originTicketKey: P, originPlanStepId: 's1', replacesKey: NEW1, acceptance: '真机验收' } },
          ],
        } },
        [OLD]: { id: 'o', spaceId: 'sp1', repoKey: REPO_KEY, number: 102, parentKey: P, directParentKey: P, scope: { state: 'cancelled', replacementKey: NEW1, closeReason: 'NOT_PLANNED', countedAsCompleted: false } },
        [NEW1]: { id: 'n1', spaceId: 'sp1', repoKey: REPO_KEY, number: 103, parentKey: P, directParentKey: P, scope: { state: 'cancelled', replacementKey: NEW2, closeReason: 'NOT_PLANNED', countedAsCompleted: false } },
        [NEW2]: { id: 'n2', spaceId: 'sp1', repoKey: REPO_KEY, number: 104, parentKey: P, directParentKey: P, scope: { state: 'active' } },
      },
      records: [
        planRec(P, [{ id: 's1', title: '真机验收', status: 'split', link: NEW2, requirement: 'required', stage: 'close', responsibility: 'delegated', children: [] }]),
        planRec(NEW2, [{ id: 'r1', title: '真机验收', status: 'completed', requirement: 'required', stage: 'close', children: [] }]),
      ],
    })
    const res = evaluateStageReadiness({ ...m, references: [P], spaceId: 'sp1', stage: 'close' })
    assert.equal(res.ready, true)
    assert.equal(res.reworkCount, 0)
  }

  // 2. 循环 old -> new1 -> old 阻断
  {
    const pIntake = { id: 'p', spaceId: 'sp1', repoKey: REPO_KEY, number: 100, role: 'root', plan: {
      items: [
        { key: P, role: 'root', included: true },
        { key: OLD, parentKey: P, included: false, cancelled: true, replacementKey: NEW1, closeReason: 'NOT_PLANNED', countedAsCompleted: false },
        { key: NEW1, parentKey: P, included: false, cancelled: true, replacesKey: OLD, replacementKey: OLD, closeReason: 'NOT_PLANNED', countedAsCompleted: false },
      ],
      ownerSplits: [
        { key: OLD, parentKey: P, replacementKey: NEW1, closeReason: 'NOT_PLANNED', countedAsCompleted: false, splitMeta: { originTicketKey: P, originPlanStepId: 's1', acceptance: '真机验收' } },
        { key: NEW1, parentKey: P, replacesKey: OLD, replacementKey: OLD, closeReason: 'NOT_PLANNED', countedAsCompleted: false, splitMeta: { originTicketKey: P, originPlanStepId: 's1', replacesKey: OLD, acceptance: '真机验收' } },
      ],
    } }
    const oldIntake = { id: 'o', spaceId: 'sp1', repoKey: REPO_KEY, number: 102, parentKey: P, directParentKey: P, scope: { state: 'cancelled', replacementKey: NEW1, closeReason: 'NOT_PLANNED', countedAsCompleted: false } }
    const new1Intake = { id: 'n1', spaceId: 'sp1', repoKey: REPO_KEY, number: 103, parentKey: P, directParentKey: P, scope: { state: 'cancelled', replacementKey: OLD, closeReason: 'NOT_PLANNED', countedAsCompleted: false } }
    const m = makeMatrix({
      intakes: { [P]: pIntake, [OLD]: oldIntake, [NEW1]: new1Intake },
      records: [planRec(P, [{ id: 's1', title: '真机验收', status: 'split', link: OLD, requirement: 'required', stage: 'close', responsibility: 'delegated', children: [] }])],
    })
    const res = evaluateStageReadiness({ ...m, references: [P], spaceId: 'sp1', stage: 'close' })
    assert.equal(res.ready, false)
    assert.equal(res.pending[0].code, 'REQUIRED_ACCEPTANCE_SPLIT_CYCLE')
    assert.equal(res.reworkCount, 0)
    const conv = evaluateCompleteHandover({
      ref: refOf(100), record: pIntake, rootRecord: pIntake, intakeRecords: [pIntake, oldIntake, new1Intake],
      parentIssue: { state: 'OPEN', bodyTruncated: false, body: '', subIssues: [{ key: SIB, repoKey: REPO_KEY }] },
      parentPlan: { valid: true, steps: [{ id: 's1', title: '真机验收', status: 'split', link: REPO + '#105', requirement: 'required', children: [] }] },
      childIssuesByKey: new Map([[SIB, { key: SIB, repoKey: REPO_KEY, url: issueUrl(105), state: 'OPEN', body: '', parent: { key: P } }]]),
    })
    assert.equal(conv.complete, false)
    assert.equal(conv.code, 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED')
  }

  // 3. 缺失 / 单边无 replacesKey / 冲突 / 误计完成 / split-replace-pending / originPlanStepId 不匹配
  const negativeCases = [
    ['missing target', { includeNew: false, expected: 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED' }],
    ['one-sided missing replacesKey', { backLink: null, expected: 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED' }],
    ['conflicting replacementKey', { itemReplaceKey: SIB, expected: 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED' }],
    ['old falsely counted as completed', { oldCounted: true, oldReason: 'COMPLETED', expected: 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED' }],
    ['pending split-replace activity', { pendingActivity: true, expected: 'REQUIRED_ACCEPTANCE_SPLIT_PENDING' }],
    ['originPlanStepId mismatch', { newStepId: 's2', expected: 'REQUIRED_ACCEPTANCE_SPLIT_UNVERIFIED' }],
  ]
  for (const [label, opts] of negativeCases) {
    const pIntake = {
      id: 'p', spaceId: 'sp1', repoKey: REPO_KEY, number: 100, role: 'root',
      activity: opts.pendingActivity ? [{ type: 'split-replace-pending', detail: { parentKey: P, oldKey: OLD, stepId: 's1', dedupeKey: 'k1', stage: 'plan-sync-pending' } }] : [],
      plan: {
        items: [
          { key: P, role: 'root', included: true },
          { key: OLD, parentKey: P, included: false, cancelled: true, replacementKey: opts.itemReplaceKey ?? NEW1, closeReason: opts.oldReason ?? 'NOT_PLANNED', countedAsCompleted: opts.oldCounted ?? false },
          ...(opts.includeNew === false ? [] : [{ key: NEW1, parentKey: P, included: true, cancelled: false, ...(opts.backLink === null ? {} : { replacesKey: OLD }) }]),
        ],
        ownerSplits: [
          { key: OLD, parentKey: P, replacementKey: NEW1, closeReason: opts.oldReason ?? 'NOT_PLANNED', countedAsCompleted: opts.oldCounted ?? false, splitMeta: { originTicketKey: P, originPlanStepId: 's1', acceptance: '真机验收' } },
          ...(opts.includeNew === false ? [] : [{ key: NEW1, parentKey: P, ...(opts.backLink === null ? {} : { replacesKey: OLD }), splitMeta: { originTicketKey: P, originPlanStepId: opts.newStepId ?? 's1', ...(opts.backLink === null ? {} : { replacesKey: OLD }), acceptance: '真机验收' } }]),
        ],
      },
    }
    const intakes = {
      [P]: pIntake,
      [OLD]: { id: 'o', spaceId: 'sp1', repoKey: REPO_KEY, number: 102, parentKey: P, directParentKey: P, scope: { state: 'cancelled', replacementKey: NEW1, closeReason: opts.oldReason ?? 'NOT_PLANNED', countedAsCompleted: opts.oldCounted ?? false } },
    }
    if (opts.includeNew !== false) intakes[NEW1] = { id: 'n1', spaceId: 'sp1', repoKey: REPO_KEY, number: 103, parentKey: P, directParentKey: P, scope: { state: 'active' } }
    const m = makeMatrix({
      intakes,
      records: [
        planRec(P, [{ id: 's1', title: '真机验收', status: 'split', link: NEW1, requirement: 'required', stage: 'close', responsibility: 'delegated', children: [] }]),
        planRec(NEW1, [{ id: 'r1', title: '真机验收', status: 'completed', requirement: 'required', stage: 'close', children: [] }]),
      ],
    })
    const res = evaluateStageReadiness({ ...m, references: [P], spaceId: 'sp1', stage: 'close' })
    assert.equal(res.ready, false, label + ' must block')
    assert.equal(res.pending[0].code, opts.expected, label)
    assert.equal(res.reworkCount, 0, label + ' must not count as product rework')
  }

  // 4. directParentKey 优先于根 parentKey（root -> mid -> new1）
  {
    const pIntake = { id: 'p', spaceId: 'sp1', repoKey: REPO_KEY, number: 100, role: 'root', plan: {
      items: [
        { key: P, role: 'root', included: true },
        { key: MID, parentKey: P, included: true, cancelled: false },
        { key: OLD, parentKey: MID, included: false, cancelled: true, replacementKey: NEW1, closeReason: 'NOT_PLANNED', countedAsCompleted: false },
        { key: NEW1, parentKey: MID, included: true, cancelled: false, replacesKey: OLD },
      ],
      ownerSplits: [
        { key: MID, parentKey: P, splitMeta: { originTicketKey: P, originPlanStepId: 's1', acceptance: '真机验收' } },
        { key: OLD, parentKey: MID, replacementKey: NEW1, closeReason: 'NOT_PLANNED', countedAsCompleted: false, splitMeta: { originTicketKey: MID, originPlanStepId: 'm1', acceptance: '真机验收' } },
        { key: NEW1, parentKey: MID, replacesKey: OLD, splitMeta: { originTicketKey: MID, originPlanStepId: 'm1', replacesKey: OLD, acceptance: '真机验收' } },
      ],
    } }
    const midIntake = { id: 'm', spaceId: 'sp1', repoKey: REPO_KEY, number: 101, parentKey: P, directParentKey: P, scope: { state: 'active' } }
    const oldIntake = { id: 'o', spaceId: 'sp1', repoKey: REPO_KEY, number: 102, parentKey: P, directParentKey: MID, scope: { state: 'cancelled', replacementKey: NEW1, closeReason: 'NOT_PLANNED', countedAsCompleted: false } }
    const new1Intake = { id: 'n1', spaceId: 'sp1', repoKey: REPO_KEY, number: 103, parentKey: P, directParentKey: MID, scope: { state: 'active' } }
    const m = makeMatrix({
      intakes: { [P]: pIntake, [MID]: midIntake, [OLD]: oldIntake, [NEW1]: new1Intake },
      records: [
        planRec(P, [{ id: 's1', title: '真机验收', status: 'split', link: NEW1, requirement: 'required', stage: 'close', responsibility: 'delegated', children: [] }]),
        planRec(MID, [{ id: 'm1', title: '真机验收', status: 'split', link: NEW1, requirement: 'required', stage: 'close', responsibility: 'delegated', children: [] }]),
        planRec(NEW1, [{ id: 'r1', title: '真机验收', status: 'completed', requirement: 'required', stage: 'close', children: [] }]),
      ],
    })
    assert.equal(evaluateStageReadiness({ ...m, references: [P], spaceId: 'sp1', stage: 'close' }).ready, false, 'root 不能直接认领 directParentKey=mid 的孙单')
    assert.equal(evaluateStageReadiness({ ...m, references: [MID], spaceId: 'sp1', stage: 'close' }).ready, true, 'mid 应通过 directParentKey 验证已替换子单')
    // convert.js: root 汇总只核实直属 mid，不应把 directParentKey=mid 的孙单 new1 误判为 root 的未纳入子单
    const conv = evaluateCompleteHandover({
      ref: refOf(100), record: pIntake, rootRecord: pIntake, intakeRecords: [pIntake, midIntake, oldIntake, new1Intake],
      parentIssue: { state: 'OPEN', bodyTruncated: false, body: '', subIssues: [{ key: MID, repoKey: REPO_KEY }] },
      parentPlan: { valid: true, steps: [{ id: 's1', title: '真机验收', status: 'split', link: REPO + '#101', requirement: 'required', children: [] }] },
      childIssuesByKey: new Map([[MID, { key: MID, repoKey: REPO_KEY, url: issueUrl(101), state: 'OPEN', body: '', parent: { key: P } }]]),
      handover: { verified: true, remainingResponsibility: { none: true }, recipients: [{ reference: REPO + '#101', verified: true }], acceptance: [] },
    })
    assert.equal(conv.complete, true)
  }

  // 5. 离线 pendingPlan 必须保留 requirement/stage/blockerKind/responsibility 且不得掩盖已核实基线
  {
    const m = makeMatrix({
      intakes: { [P]: { id: 'p', spaceId: 'sp1', repoKey: REPO_KEY, number: 100, role: 'root', plan: { items: [{ key: P, role: 'root', included: true }], ownerSplits: [] } } },
      records: [{
        issueKey: P, spaceId: 'sp1', kind: 'plan', status: 'deferred', pendingWrite: true,
        baseline: { plan: { steps: [{ id: 's1', title: '真机验收', status: 'blocked', requirement: 'required', stage: 'close', blockerKind: 'objective', blocker: '设备离线', responsibility: 'self', children: [] }] } },
        pendingPlan: { plan: { steps: [{ id: 's1', title: '文档拼写', status: 'completed', requirement: 'supplementary', stage: 'close', responsibility: 'self', children: [] }] } },
      }],
    })
    const res = evaluateStageReadiness({ ...m, references: [P], spaceId: 'sp1', stage: 'close' })
    assert.equal(res.ready, false)
    assert.equal(res.stages.merge.ready, true)
    assert.equal(res.reworkCount, 0)
    assert.equal(res.pending[0].blockerKind, 'objective')
    assert.equal(res.pending[0].stage, 'close')
    assert.equal(res.pending[0].responsibility, 'self')
  }
})
