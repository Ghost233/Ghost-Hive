import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { startIndependentReview, submitReviewRound, buildFixInstruction } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { buildDispatchPrompt, dispatchIssueExecution } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { createReviewAutoFix } from '../../plugin/dsh-ghost-hive/lib/review/auto-fix.js'
import { executorContextBoundaryLines } from '../../plugin/dsh-ghost-hive/lib/skills/executor-protocol.js'
import { inspectWorktree, preparePrFollowup, prepareDispatchReuse, prepareRepairReuse, prepareReviewRepair } from '../../plugin/dsh-ghost-hive/lib/reuse/executor-reuse.js'

const execFileAsync = promisify(execFile)
async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}
async function commitFile(worktree, name, content) {
  fs.writeFileSync(path.join(worktree, name), content)
  await git(worktree, ['add', name])
  await git(worktree, ['commit', '-m', 'change ' + name])
  return git(worktree, ['rev-parse', 'HEAD'])
}
const REPO = 'github.com/acme-org/service'
const SPACE = { id: 'space-1', name: 'Alpha', multiRepoMode: false, repo: { workspaceId: 'ws-main', workspacePath: '/tmp/main', remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' }, account: { status: 'verified', login: 'alice', host: 'github.com' }, devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null } } }
function intake(number, extra = {}) {
  return { id: 'intake-' + number, spaceId: SPACE.id, spaceName: SPACE.name, mainSessionId: 'main-1', repoKey: REPO, host: 'github.com', owner: 'acme-org', repo: 'service', number, url: 'https://github.com/acme-org/service/issues/' + number, title: 'Ticket ' + number, issueState: 'OPEN', takeover: { state: 'taken-over', takenOverAt: '2026-12-25T10:00:00.000Z', sessionId: 'main-1', model: null }, startIntent: { requested: true }, queue: { ready: true }, ...extra }
}
function axes() { return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ' checked against candidate.' }])) }

async function makeFixture(t, grouped = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-executor-reuse-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const main = path.join(root, 'main')
  fs.mkdirSync(main)
  await git(main, ['init', '-b', 'dev'])
  await git(main, ['config', 'user.email', 'hive@example.test'])
  await git(main, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(main, 'README.md'), '# fixture\n')
  await git(main, ['add', '.']); await git(main, ['commit', '-m', 'initial'])
  const mk = async (num, name) => {
    const wt = grouped ? path.join(main, '.worktree', `issue-${num}`) : path.join(root, name)
    const branch = 'issue/' + num + '-' + name
    await git(main, ['worktree', 'add', '-b', branch, wt, 'dev'])
    return { num, wt: fs.realpathSync(wt), branch, base: await git(wt, ['rev-parse', 'HEAD']) }
  }
  const a = await mk(224, 'ticket-a')
  const b = await mk(225, 'ticket-b')
  const c = await mk(226, 'ticket-c')
  const executionStore = openExecutionStore(path.join(root, 'state', 'executions.json'))
  const reviewStore = openReviewStore(path.join(root, 'state', 'reviews.json'))
  const acq = executionStore.acquireSeat({ space: SPACE, intake: intake(a.num), slot: { slotId: 'slot-a', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + a.num } })
  const aExecId = acq.record.id
  executionStore.update(aExecId, next => {
    next.worktreeId = 'wt-a'; next.worktreePath = a.wt; next.branch = a.branch; next.baseCommit = a.base; next.status = 'settled';
    next.sessionId = 'session-shared'; next.originalSessionId = 'session-shared';
    next.sessions = [{ sessionId: 'session-shared', openedAt: '2026-12-25T10:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-25T10:01:01.000Z', workspaceId: 'ws-a' }]
  })
  executionStore.releaseSeat(aExecId, { reason: 'settled' })
  const intakeStore = { listTakeovers() { return [intake(a.num), intake(b.num), intake(c.num)] }, getTakeover(ref) { return [intake(a.num), intake(b.num), intake(c.num)].find(i => i.number === ref.number && i.repoKey === ref.repoKey) }, consumeConfirmationSkip() {} }
  const events = new Map([['session-shared', []], ['session-new', []], ['session-reviewer', []]])
  const push = (sessionId, event) => {
    const list = events.get(sessionId) ?? []
    const next = { seq: (list.at(-1)?.seq ?? 0) + 1, time: '2026-12-25T10:10:00.000Z', ...event }
    list.push(next); events.set(sessionId, list); return next
  }
  const controller = {
    prompts: [],
    async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId, running: false, agentAvailable: true, blank: false })) } },
    async prompt(req) { controller.prompts.push({ sessionId: req.sessionId, deliveryId: req.requestId, text: req.content?.[0]?.text ?? '' }); push(req.sessionId, { type: 'user/message', data: { source: { rpcId: req.requestId }, message: req.content[0] } }); return { accepted: true } },
    async events(req) { return { records: (events.get(req.address.sessionId) ?? []).map(event => ({ type: 'event', event: structuredClone(event) })), hasMore: false } },
    stateImpl: null,
    async state(req, signal) { return controller.stateImpl ? controller.stateImpl(req, signal) : { running: false, queue: [], pendingInput: [], active: true } },
  }
  const cwd = { value: a.wt, sets: [], throwOnSet: false, failOnTargetDir: null, delayMs: 0, get(session) { return cwd.value }, async set(agent, dir) { cwd.sets.push({ agentId: agent?.id, dir }); if (cwd.delayMs > 0) await new Promise(resolve => setTimeout(resolve, cwd.delayMs)); if (cwd.throwOnSet || (cwd.failOnTargetDir && fs.realpathSync(dir) === fs.realpathSync(cwd.failOnTargetDir))) throw new Error('cwd switch denied'); cwd.value = dir; return dir } }
  const agent = { id: 'session-shared', session: { id: 'session-shared' }, status: 'idle' }
  const createdAgents = new Map()
  const agents = { get(id) { return id === agent.id ? agent : createdAgents.get(id) } }
  const workspaces = new Map()
  const makeWorkspace = (id, title, dir, sessionIds = []) => ({ id, title, path: dir, sessionIds: [...sessionIds], failAttach: false, failDetach: false,
    async attachSession(sid) { const w = workspaces.get(id); if (w.failAttach) throw new Error('attach denied'); for (const [otherId, other] of workspaces) if (otherId !== id && other.sessionIds.includes(sid)) throw new Error('owned by ' + otherId); if (!w.sessionIds.includes(sid)) w.sessionIds.push(sid) },
    async detachSession(sid) { const w = workspaces.get(id); if (w.failDetach) throw new Error('detach denied'); w.sessionIds = w.sessionIds.filter(item => item !== sid) } })
  workspaces.set('ws-a', makeWorkspace('ws-a', 'A', a.wt, ['session-shared']))
  const workspaceRegistry = {
    listHook: null,
    get(id) { return workspaces.get(id) },
    list() { const rows = [...workspaces.values()]; if (workspaceRegistry.listHook) workspaceRegistry.listHook(rows); return rows },
    async create(dir, title) { const id = 'ws-' + workspaces.size; workspaces.set(id, makeWorkspace(id, title, dir)); return workspaces.get(id) },
  }
  const createdSessions = []
  controller.create = async ({ workspaceId }) => { const sid = createdSessions.length === 0 ? 'session-new' : 'session-new-' + (createdSessions.length + 1); createdSessions.push(sid); events.set(sid, []); const ws = workspaces.get(workspaceId); ws.sessionIds.push(sid); const createdAgent = { id: sid, session: { id: sid }, status: 'idle' }; createdAgents.set(sid, createdAgent); return { sessionId: sid } }
  const workspaceOwnersOf = sid => [...workspaces.values()].filter(w => w.sessionIds.includes(sid)).map(w => ({ id: w.id, path: w.path }))
  const placeWorkspace = async (wt, sid = 'session-shared') => { const target = [...workspaces.values()].find(w => fs.realpathSync(w.path) === fs.realpathSync(wt)) ?? await workspaceRegistry.create(wt, 'placed'); for (const w of [...workspaces.values()]) if (w.id !== target.id && w.sessionIds.includes(sid)) await w.detachSession(sid); if (!target.sessionIds.includes(sid)) await target.attachSession(sid); return target }
  const requirements = { source: 'https://github.com/acme-org/service/issues/224', title: 'Ticket A', body: 'Implement ticket A only.\n- [ ] acceptance A' }
  const reviewer = { sessionId: 'session-reviewer' }
  return { root, main, a, b, c, executionStore, reviewStore, intakeStore, controller, cwd, agent, createdAgents, agents, workspaceRegistry, workspaces, workspaceOwnersOf, placeWorkspace, createdSessions, requirements, reviewer, push, aExecId }
}

test('context boundary requires original-ticket re-check after compaction and forbids inheriting prior temporary terms', () => {
  const lines = executorContextBoundaryLines({ fromIssueKey: 'acme-org/service#224', toIssueKey: 'acme-org/service#225', originalUrl: 'https://github.com/acme-org/service/issues/225' }).join('\n')
  assert.match(lines, /224/)
  assert.match(lines, /225/)
  assert.match(lines, /压缩|摘要/)
  assert.match(lines, /原单.*待办|待办.*原单/)
  assert.match(lines, /前一单.*临时要求/)
  assert.match(lines, /授权.*不得.*继承|不得.*继承.*授权/)
  const dispatch = buildDispatchPrompt({ record: { issueKey: 'acme-org/service#225', dispatchId: 'd-b', worktreePath: '/w/b', branch: 'issue/225', lastReuse: { fromIssueKey: 'acme-org/service#224', sessionId: 'session-shared' } }, deliveryId: 'del-b', instruction: '', intake: { ...intake(225), baseline: { title: 'Ticket B', body: 'Only B scope.', url: 'https://github.com/acme-org/service/issues/225' } } })
  assert.match(dispatch, /224/)
  assert.match(dispatch, /压缩|摘要/)
  assert.match(dispatch, /不继承|不得继承/)
  const fix = buildFixInstruction({ id: 'review-1', issueKey: 'acme-org/service#224', executorSessionId: 'session-shared', worktreePath: '/w/a', branch: 'issue/224', currentCandidate: { commit: 'abc' }, rounds: [{ round: 1, findings: [], tests: [] }] }, { round: 1, findings: [], tests: [] }, { execution: { sessions: [{ sessionId: 'session-shared', reason: 'initial' }, { sessionId: 'session-shared', reason: 'reused' }], lastReuse: { fromIssueKey: 'acme-org/service#225' } } })
  assert.match(fix, /压缩|摘要/)
  assert.match(fix, /原单.*待办|待办.*原单/)
  assert.match(fix, /225/)
})

test('inspects real worktree cleanliness, branch and candidate without trusting paths', async t => {
  const f = await makeFixture(t)
  const head = await commitFile(f.a.wt, 'a.txt', 'A candidate\n')
  const ok = await inspectWorktree({ worktreePath: f.a.wt, branch: f.a.branch, candidate: head })
  assert.equal(ok.ok, true)
  const stale = await inspectWorktree({ worktreePath: f.a.wt, branch: f.a.branch, candidate: f.a.base })
  assert.equal(stale.ok, false); assert.equal(stale.reason, 'candidate-mismatch')
  fs.writeFileSync(path.join(f.a.wt, 'a.txt'), 'dirty\n')
  const dirty = await inspectWorktree({ worktreePath: f.a.wt, branch: f.a.branch, candidate: head })
  assert.equal(dirty.ok, false); assert.equal(dirty.reason, 'worktree-dirty')
  await git(f.a.wt, ['checkout', '--', 'a.txt'])
  const wrongBranch = await inspectWorktree({ worktreePath: f.a.wt, branch: 'issue/other', candidate: head })
  assert.equal(wrongBranch.ok, false); assert.equal(wrongBranch.reason, 'branch-mismatch')
})

async function setupReview(f) {
  const head = await commitFile(f.a.wt, 'a.txt', 'A candidate\n')
  const started = await startIndependentReview({ space: SPACE, intake: intake(f.a.num), reviewStore: f.reviewStore, executionStore: f.executionStore, sessionController: f.controller, executionId: f.aExecId, reviewer: f.reviewer, requirements: f.requirements })
  const reviewId = started.record.id
  const failed = await submitReviewRound({ reviewStore: f.reviewStore, reviewId, reviewerSessionId: f.reviewer.sessionId, axes: axes(), findings: [{ category: 'requirement-omission', summary: '缺少边界测试', evidence: 'feature missing', location: 'a.txt' }], tests: [{ command: 'node --test' }], nativeTestRuns: [{ sessionId: 'session-shared', seq: 1, command: 'node --test', exitCode: 1, cwd: fs.realpathSync(f.a.wt), head, headBefore: head, statusBefore: '' }] })
  assert.equal(failed.round.verdict, 'fail')
  return { head, reviewId }
}

test('same-number tickets across repositories cannot inherit a session or its earlier delivery evidence', async t => {
  const f = await makeFixture(t)
  await setupReview(f)
  const other = 'github.com/acme-org/worker'
  const target = intake(f.a.num, { id: 'intake-worker', repoKey: other, repo: 'worker', url: `https://${other}/issues/${f.a.num}` })
  const worker = { ...SPACE.repo, workspaceId: 'ws-worker', workspacePath: f.b.wt, remote: { ...SPACE.repo.remote, repo: 'worker', url: `https://${other}.git` } }
  const space = { id: SPACE.id, name: SPACE.name, multiRepoMode: true, businessRepos: [SPACE.repo, worker] }
  const { record } = f.executionStore.acquireSeat({ space, intake: target,
    slot: { slotId: 'worker', status: 'granted', spaceId: SPACE.id, issueKey: `${other}#${target.number}` } })
  f.executionStore.update(record.id, next => {
    next.worktreePath = f.b.wt; next.branch = f.b.branch; next.baseCommit = f.b.base; next.status = 'prepared'
  })
  const decision = await prepareDispatchReuse({ space, intake: target, record: f.executionStore.getById(record.id),
    executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller,
    workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.cwd })
  assert.equal(decision.action, 'none')
  assert.equal(f.executionStore.getById(record.id).sessionId, null)
  assert.equal(f.cwd.sets.length, 0)
  assert.equal(f.executionStore.getById(f.aExecId).sessionId, 'session-shared')
})

test('switching tickets in the same repository changes cwd without moving the owner or executor', async t => {
  const f = await makeFixture(t, true)
  await setupReview(f)
  const repo = fs.realpathSync(f.main)
  const ws = f.workspaces.get('ws-a')
  ws.path = repo
  ws.sessionIds.push('session-owner')
  ws.failDetach = ws.failAttach = true
  f.agent.session.header = { cwd: repo }
  const { record } = f.executionStore.acquireSeat({ space: SPACE, intake: intake(f.b.num),
    slot: { slotId: 'slot-b', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.b.num } })
  f.executionStore.update(record.id, next => {
    next.worktreePath = f.b.wt; next.branch = f.b.branch; next.baseCommit = f.b.base; next.status = 'prepared'
  })
  const decision = await prepareDispatchReuse({ space: SPACE, intake: intake(f.b.num), record: f.executionStore.getById(record.id),
    executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller,
    workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.cwd })
  assert.equal(decision.action, 'reuse', decision.reason)
  assert.equal(decision.workspaceId, ws.id)
  assert.equal(f.cwd.value, f.b.wt)
  assert.equal(f.workspaces.size, 1)
  assert.deepEqual(ws.sessionIds, ['session-shared', 'session-owner'])
})

test('same session A -> B is reused only when A is settled clean and B prepared, recording lineage and no second session', async t => {
  const f = await makeFixture(t)
  const { head: aHead } = await setupReview(f)
  // B holds a new seat in B's own worktree; session is idle after A safely settled at its clean candidate.
  const bAcq = f.executionStore.acquireSeat({ space: SPACE, intake: intake(f.b.num), slot: { slotId: 'slot-b', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.b.num } })
  const bId = bAcq.record.id
  f.executionStore.update(bId, next => { next.worktreePath = f.b.wt; next.branch = f.b.branch; next.baseCommit = f.b.base; next.status = 'prepared' })
  const recordB = f.executionStore.getById(bId)
  const decision = await prepareDispatchReuse({ space: SPACE, intake: intake(f.b.num), record: recordB, executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.cwd, openNewSession: null, signal: AbortSignal.timeout(5000) })
  assert.equal(decision.action, 'reuse')
  assert.equal(decision.sessionId, 'session-shared')
  assert.equal(decision.previousIssueKey, REPO + '#' + f.a.num)
  assert.equal(decision.fromWorktreePath, f.a.wt)
  assert.equal(f.cwd.value, f.b.wt)
  assert.equal(f.cwd.sets.length, 1)
  assert.equal(f.executionStore.getById(f.aExecId).sessionId, 'session-shared', 'A record still owns its original lineage')
  assert.equal(f.executionStore.getById(f.aExecId).worktreePath, f.a.wt, 'A worktree untouched')
  assert.equal(await git(f.a.wt, ['rev-parse', 'HEAD']), aHead)
  // B must become reusable for A only after its own candidate is clean and seat released.
  f.executionStore.releaseSeat(bId, { reason: 'settled' })
  f.executionStore.update(bId, next => { next.sessionId = 'session-shared'; next.originalSessionId = 'session-shared'; next.sessions = [{ sessionId: 'session-shared', openedAt: '2026-12-25T10:02:00.000Z', reason: 'reused', replaces: null, verifiedAt: '2026-12-25T10:02:01.000Z', workspaceId: 'ws-b' }] })
  const bHead = await commitFile(f.b.wt, 'b.txt', 'B candidate\n')
  await git(f.b.wt, ['status', '--short'])
  const bFix = f.executionStore.getById(bId)
  const decisionA = await prepareDispatchReuse({ space: SPACE, intake: intake(f.a.num), record: f.executionStore.getById(f.aExecId), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.cwd, openNewSession: null, signal: AbortSignal.timeout(5000) })
  // A's own review candidate is still old head; B is current cwd. Switching back requires B clean.
  assert.equal(decisionA.action, 'reuse')
  assert.equal(f.cwd.value, f.a.wt)
  assert.ok(bHead && bFix)
})

test('PR follow-up waits for B to settle, returns to the reviewed A branch and rejects later drift', async t => {
  const f = await makeFixture(t)
  const { head } = await setupReview(f)
  const { seat } = f.executionStore.acquireSeat({ space: SPACE, intake: intake(f.a.num), slot: { slotId: 'pr-a', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.a.num } })
  const check = () => preparePrFollowup({ executionId: f.aExecId, sessionId: 'session-shared', seatId: seat.id,
    watch: { sourceKind: 'execution-pr', candidateCommit: head }, executionStore: f.executionStore, reviewStore: f.reviewStore,
    sessionController: f.controller, agents: f.agents, workspaceRegistry: f.workspaceRegistry, workingDirectory: f.cwd })
  const bAcq = f.executionStore.acquireSeat({ space: SPACE, intake: intake(f.b.num), slot: { slotId: 'slot-b', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.b.num } })
  const bId = bAcq.record.id
  f.executionStore.update(bId, next => { next.worktreePath = f.b.wt; next.branch = f.b.branch; next.baseCommit = f.b.base; next.status = 'active'; next.sessionId = 'session-shared'; next.originalSessionId = 'session-shared'; next.sessions = [{ sessionId: 'session-shared', openedAt: '2026-12-25T10:02:00.000Z', reason: 'reused', replaces: null, verifiedAt: '2026-12-25T10:02:01.000Z', workspaceId: 'ws-b' }] })
  f.cwd.value = f.b.wt
  await f.placeWorkspace(f.b.wt)
  assert.equal((await check()).safe, false)
  assert.equal(f.cwd.value, f.b.wt)
  f.executionStore.releaseSeat(bId, { reason: 'settled' })
  f.executionStore.update(bId, next => { next.status = 'settled' })
  const switched = await check()
  assert.equal(switched.safe, true, switched.reason)
  assert.equal(f.cwd.value, f.a.wt)
  assert.equal(await switched.verify(), true)
  await commitFile(f.a.wt, 'after.txt', 'new head')
  assert.equal(await switched.verify(), false)
  assert.equal(await git(f.b.wt, ['rev-parse', 'HEAD']), f.b.base)
})

test('A repair waits while B is active/held, then switches back to A and reports from A worktree with same session', async t => {
  const f = await makeFixture(t)
  const { head, reviewId } = await setupReview(f)
  // B now runs on the same native session (reused), in B worktree, holding a seat and owning it natively.
  await f.placeWorkspace(f.b.wt)
  const bAcq = f.executionStore.acquireSeat({ space: SPACE, intake: intake(f.b.num), slot: { slotId: 'slot-b', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.b.num } })
  const bId = bAcq.record.id
  f.executionStore.update(bId, next => { next.worktreePath = f.b.wt; next.branch = f.b.branch; next.baseCommit = f.b.base; next.status = 'active'; next.sessionId = 'session-shared'; next.originalSessionId = 'session-shared'; next.sessions = [{ sessionId: 'session-shared', openedAt: '2026-12-25T10:02:00.000Z', reason: 'reused', replaces: null, verifiedAt: '2026-12-25T10:02:01.000Z', workspaceId: 'ws-b' }] })
  const review = f.reviewStore.getById(reviewId)
  f.cwd.value = f.b.wt
  await f.placeWorkspace(f.b.wt)
  const waiting = await prepareReviewRepair({ reviewId, roundNumber: 1, executionId: f.aExecId, targetSessionId: 'session-shared', signal: AbortSignal.timeout(5000), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, agents: f.agents, workspaceRegistry: f.workspaceRegistry, workingDirectory: f.cwd })
  assert.equal(waiting.action, 'wait')
  assert.equal(waiting.reason, 'session-busy')
  assert.equal(f.cwd.sets.length, 0, 'must not switch while B active')
  assert.equal(f.cwd.value, f.b.wt)
  assert.equal(f.executionStore.getById(f.aExecId).sessionId, 'session-shared')
  // B commits and settles; its clean handoff makes switching back to A safe.
  const bHead = await commitFile(f.b.wt, 'b.txt', 'B result\n')
  f.executionStore.releaseSeat(bId, { reason: 'settled' })
  f.executionStore.update(bId, next => { next.status = 'settled' })
  const switched = await prepareReviewRepair({ reviewId, roundNumber: 1, executionId: f.aExecId, targetSessionId: 'session-shared', signal: AbortSignal.timeout(5000), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, agents: f.agents, workspaceRegistry: f.workspaceRegistry, workingDirectory: f.cwd })
  assert.equal(switched.action, 'reuse')
  assert.equal(switched.sessionId, 'session-shared')
  assert.equal(fs.realpathSync(f.cwd.value), fs.realpathSync(f.a.wt))
  assert.equal(fs.realpathSync(f.cwd.sets.at(-1).dir), fs.realpathSync(f.a.wt))
  assert.equal(f.executionStore.getById(f.aExecId).sessionId, 'session-shared')
  assert.equal(f.executionStore.getById(f.aExecId).worktreePath, f.a.wt)
  assert.equal(await git(f.a.wt, ['rev-parse', 'HEAD']), head)
  assert.equal(await git(f.b.wt, ['rev-parse', 'HEAD']), bHead, 'B candidate preserved intact')
  assert.equal(f.executionStore.getById(bId).sessionId, 'session-shared', 'B keeps its lineage reference')
  assert.ok(review.currentCandidate.commit === head)
})

test('unsafe switch site falls back to a new native session in A worktree and preserves old session/result', async t => {
  const f = await makeFixture(t)
  const { head, reviewId } = await setupReview(f)
  // Session now sits in an unregistered/foreign directory: unsafe to move back using it.
  const foreign = path.join(f.root, 'foreign')
  fs.mkdirSync(foreign)
  f.cwd.value = foreign
  const outcome = await prepareReviewRepair({ reviewId, roundNumber: 1, executionId: f.aExecId, targetSessionId: 'session-shared', signal: AbortSignal.timeout(5000), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, agents: f.agents, workspaceRegistry: f.workspaceRegistry, workingDirectory: f.cwd })
  assert.equal(outcome.action, 'fallback')
  assert.equal(outcome.reason, 'unregistered-session-cwd')
  assert.equal(outcome.sessionId, 'session-new')
  assert.notEqual(outcome.sessionId, 'session-shared')
  const record = f.executionStore.getById(f.aExecId)
  assert.equal(record.sessionId, 'session-new')
  assert.equal(record.originalSessionId, 'session-shared', 'original session remains recorded')
  assert.equal(record.sessions[0].sessionId, 'session-shared')
  assert.equal(record.sessions.at(-1).sessionId, 'session-new')
  assert.equal(record.sessions.at(-1).reason, 'unsafe-switch-fallback')
  assert.equal(record.worktreePath, f.a.wt)
  assert.equal(f.cwd.value, foreign, 'unsafe original session cwd is not mutated')
  assert.equal(await git(f.a.wt, ['rev-parse', 'HEAD']), head)
  assert.equal(f.reviewStore.getById(reviewId).activeExecutorSessionId, 'session-new')
  assert.equal(f.controller.prompts.length, 0, 'helper does not deliver prompt')
})

test('dispatch falls back to a new session when reusable session worktree is dirty, preserving old ticket result', async t => {
  const f = await makeFixture(t)
  const { head } = await setupReview(f)
  fs.writeFileSync(path.join(f.a.wt, 'a.txt'), 'uncommitted work belonging to A\n')
  const bAcq = f.executionStore.acquireSeat({ space: SPACE, intake: intake(f.b.num), slot: { slotId: 'slot-b', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.b.num } })
  const bId = bAcq.record.id
  f.executionStore.update(bId, next => { next.worktreePath = f.b.wt; next.branch = f.b.branch; next.baseCommit = f.b.base; next.status = 'prepared' })
  const decision = await prepareDispatchReuse({ space: SPACE, intake: intake(f.b.num), record: f.executionStore.getById(bId), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.cwd, openNewSession: null, signal: AbortSignal.timeout(5000) })
  assert.equal(decision.action, 'fallback')
  assert.match(decision.reason, /worktree-dirty|candidate-mismatch/)
  assert.equal(f.cwd.value, f.a.wt, 'old session directory untouched')
  assert.equal(fs.readFileSync(path.join(f.a.wt, 'a.txt'), 'utf8'), 'uncommitted work belonging to A\n')
  assert.equal(await git(f.a.wt, ['rev-parse', 'HEAD']), head)
  assert.equal(f.executionStore.getById(f.aExecId).sessionId, 'session-shared')
})

function dispatchIn(f, number, extra = {}) {
  const wt = number === 225 ? f.b : number === 226 ? f.c : f.a
  return dispatchIssueExecution({
    space: SPACE, intake: intake(number),
    slot: { slotId: 'slot-' + number, status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + number },
    intakeStore: f.intakeStore, worktreeStore: null, executionStore: f.executionStore,
    sessionController: f.controller, workspaceRegistry: f.workspaceRegistry, agents: f.agents, subagents: null, jobs: null,
    deliveryId: 'race-' + number, instruction: 'race ticket ' + number, signal: AbortSignal.timeout(8000),
    reviewStore: f.reviewStore, workingDirectory: f.cwd,
    prepareWorktree: async () => ({ record: { id: 'wt-' + number, path: wt.wt, branch: wt.branch, baseCommit: wt.base } }),
    ...extra,
  })
}

function autoFixIn(f, extra = {}) {
  return createReviewAutoFix({
    reviewStore: f.reviewStore, executionStore: f.executionStore, intakeStore: f.intakeStore,
    nativeServices: () => ({ sessionController: f.controller }),
    canAct: () => ({ allowed: true }), capacity: () => ({ allowed: true }),
    acquireSeat: ({ review, round }) => {
      const acquired = f.executionStore.acquireSeat({ space: { id: review.spaceId }, intake: { repoKey: review.repoKey, number: review.number }, slot: { slotId: 'review-fix-' + review.id + '-' + round.round, status: 'granted', spaceId: review.spaceId, issueKey: review.issueKey, resources: [] } })
      return { granted: true, seatId: acquired.seat.id }
    },
    sessionReuse: args => prepareRepairReuse({
      review: args.review, reviewStore: f.reviewStore, executionId: f.aExecId, executionStore: f.executionStore,
      sessionController: f.controller, workspaceRegistry: f.workspaceRegistry, agents: f.agents,
      workingDirectory: f.cwd, signal: AbortSignal.timeout(8000), acquireSeat: args.acquireSeat,
    }),
    ...extra,
  })
}

test('reused session applies the current execution role model before prompting', async t => {
  const f = await makeFixture(t)
  await setupReview(f)
  const selected = []
  f.agent.model = { select: selection => selected.push(selection) }
  f.controller.resolveAgent = async () => ({ agent: f.agent })
  const selection = { provider: 'fixture', model: 'current' }
  await dispatchIn(f, 225, { modelForRole: async () => ({ selection, source: 'space' }) })
  assert.deepEqual(selected, [selection])
  assert.equal(f.controller.prompts[0].sessionId, 'session-shared')
})

test('reused session moved during final checks cannot receive the target prompt', async t => {
  const f = await makeFixture(t)
  await setupReview(f)
  const beforePrompt = async () => { f.cwd.value = f.a.wt; return { proceed: true } }
  await assert.rejects(dispatchIn(f, 225, { beforePrompt }), /工作目录/)
  assert.equal(f.controller.prompts.length, 0)
  assert.equal(f.executionStore.getByIssue(REPO, 225).seats.at(-1).status, 'released')
})

test('unsafe new target cannot receive a fallback prompt', async t => {
  const f = await makeFixture(t)
  await setupReview(f)
  fs.writeFileSync(path.join(f.b.wt, 'uncommitted.txt'), 'unrelated work')
  await assert.rejects(dispatchIn(f, 225), /target-worktree-dirty/)
  assert.equal(f.createdSessions.length, 0)
  assert.equal(f.controller.prompts.length, 0)
  assert.equal(f.executionStore.getByIssue(REPO, 225).seats.at(-1).status, 'released')
})

test('concurrent new tickets serialize on the shared session and only one claims it', async t => {
  const f = await makeFixture(t)
  await setupReview(f)
  let waiting = 0; let release
  const barrier = new Promise(resolve => { release = resolve })
  const prepareWorktree = async ({ slot }) => {
    const number = slot.issueKey.endsWith('#225') ? 225 : 226
    const wt = number === 225 ? f.b : f.c
    waiting += 1
    if (waiting === 2) release()
    await barrier
    return { record: { id: 'wt-' + number, path: wt.wt, branch: wt.branch, baseCommit: wt.base } }
  }
  const [b, c] = await Promise.all([
    dispatchIn(f, 225, { prepareWorktree }),
    dispatchIn(f, 226, { prepareWorktree }),
  ])
  const rb = f.executionStore.getByIssue(REPO, 225)
  const rc = f.executionStore.getByIssue(REPO, 226)
  const shared = [rb, rc].filter(record => record.sessionId === 'session-shared')
  assert.equal(shared.length, 1, 'only one new ticket may claim the reused native session')
  assert.equal(f.createdSessions.length, 1, 'the losing ticket opens its own new session')
  assert.equal(f.cwd.sets.length, 1, 'the shared session must not be switched concurrently or twice')
  assert.equal(f.cwd.value, shared[0].worktreePath)
  assert.equal(shared[0].sessions.at(-1).reason, 'reused')
  const other = rb === shared[0] ? rc : rb
  assert.equal(other.sessionId, f.createdSessions[0])
  assert.equal(other.lastReuseFallback?.reason, 'session-busy')
  const owners = f.workspaceOwnersOf('session-shared')
  assert.equal(owners.length, 1)
  assert.equal(fs.realpathSync(owners[0].path), fs.realpathSync(shared[0].worktreePath))
  assert.equal(f.executionStore.getById(f.aExecId).worktreePath, f.a.wt)
  assert.equal(f.executionStore.getById(f.aExecId).sessionId, 'session-shared')
  assert.ok(b && c)
})

test('concurrent new-ticket reuse and ordinary repair obey the same session lock with fresh ownership', async t => {
  const f = await makeFixture(t)
  const { reviewId } = await setupReview(f)
  const fix = autoFixIn(f)
  let repairPromise = null
  let armed = true
  f.workspaceRegistry.listHook = () => {
    if (!armed) return
    armed = false
    // Repair starts while the dispatch is about to choose/switch the shared session.
    repairPromise = fix.trigger({ reviewId, roundNumber: 1 })
  }
  f.cwd.delayMs = 60
  const dispatchPromise = dispatchIn(f, 225)
  const dispatched = await dispatchPromise
  assert.ok(repairPromise, 'repair must have raced the dispatch')
  const repair = await repairPromise
  const rb = f.executionStore.getByIssue(REPO, 225)
  assert.equal(rb.sessionId, 'session-shared', 'dispatch won the session lock first')
  assert.equal(rb.sessions.at(-1).reason, 'reused')
  assert.equal(repair.sent, false)
  assert.equal(repair.queued, true)
  assert.equal(repair.reason, 'session-busy')
  assert.equal(f.controller.prompts.filter(item => item.text.includes('[HIVE-REVIEW-FIX')).length, 0)
  assert.equal(f.executionStore.getById(f.aExecId).seats.at(-1).status, 'released', 'waiting repair must not retain a seat')
  assert.equal(f.executionStore.getById(f.aExecId).sessionId, 'session-shared')
  assert.equal(fs.realpathSync(f.cwd.value), fs.realpathSync(f.b.wt))
  assert.equal(f.workspaceOwnersOf('session-shared')[0].path, f.b.wt)
  assert.ok(dispatched)
})

test('native running state, queued requests or pending input block reuse and repair switching', async t => {
  for (const [label, nativeState] of [
    ['running', { running: true, queue: [], pendingInput: [], active: true }],
    ['queue', { running: false, queue: [{ rpcId: 'queued-1' }], pendingInput: [], active: true }],
    ['pending', { running: false, queue: [], pendingInput: ['ask-1'], active: true }],
  ]) {
    await t.test(label, async t2 => {
      const f = await makeFixture(t2)
      const { reviewId } = await setupReview(f)
      f.controller.stateImpl = async () => nativeState
      const bEntry = f.executionStore.acquireSeat({ space: SPACE, intake: intake(f.b.num), slot: { slotId: 'slot-b', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.b.num } })
      f.executionStore.update(bEntry.record.id, next => { next.worktreePath = f.b.wt; next.branch = f.b.branch; next.baseCommit = f.b.base; next.status = 'prepared' })
      const decided = await prepareDispatchReuse({ space: SPACE, intake: intake(f.b.num), record: f.executionStore.getById(bEntry.record.id), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.cwd, openNewSession: null, signal: AbortSignal.timeout(5000) })
      assert.equal(decided.action, 'fallback')
      assert.match(decided.reason, /^native-/)
      assert.equal(f.cwd.sets.length, 0)
      assert.equal(f.cwd.value, f.a.wt)
      assert.deepEqual(f.workspaceOwnersOf('session-shared'), [{ id: 'ws-a', path: f.a.wt }])
      const waiting = await prepareReviewRepair({ reviewId, roundNumber: 1, executionId: f.aExecId, targetSessionId: 'session-shared', signal: AbortSignal.timeout(5000), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, agents: f.agents, workspaceRegistry: f.workspaceRegistry, workingDirectory: f.cwd })
      assert.equal(waiting.action, 'wait')
      assert.match(waiting.reason, /^native-/)
      assert.equal(f.createdSessions.length, 0, 'busy native session must not spawn a competing A session')
      assert.equal(f.cwd.sets.length, 0)
    })
  }
})

test('A repair switch back to A verifies native workspace membership returns to A', async t => {
  const f = await makeFixture(t)
  const { head, reviewId } = await setupReview(f)
  const bEntry = f.executionStore.acquireSeat({ space: SPACE, intake: intake(f.b.num), slot: { slotId: 'slot-b', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.b.num } })
  const bId = bEntry.record.id
  f.executionStore.update(bId, next => { next.worktreePath = f.b.wt; next.branch = f.b.branch; next.baseCommit = f.b.base; next.status = 'active'; next.sessionId = 'session-shared'; next.originalSessionId = 'session-shared'; next.sessions = [{ sessionId: 'session-shared', openedAt: '2026-12-25T10:02:00.000Z', reason: 'reused', replaces: null, verifiedAt: '2026-12-25T10:02:01.000Z', workspaceId: 'ws-b' }] })
  f.cwd.value = f.b.wt
  const bWorkspace = await f.placeWorkspace(f.b.wt)
  assert.equal(f.workspaceOwnersOf('session-shared')[0].path, f.b.wt)
  const bHead = await commitFile(f.b.wt, 'b.txt', 'B result\n')
  f.executionStore.releaseSeat(bId, { reason: 'settled' }); f.executionStore.update(bId, next => { next.status = 'settled' })

  const switched = await prepareReviewRepair({ reviewId, roundNumber: 1, executionId: f.aExecId, targetSessionId: 'session-shared', signal: AbortSignal.timeout(5000), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, agents: f.agents, workspaceRegistry: f.workspaceRegistry, workingDirectory: f.cwd })
  assert.equal(switched.action, 'reuse')
  assert.equal(fs.realpathSync(f.cwd.value), fs.realpathSync(f.a.wt))
  assert.deepEqual(f.workspaceOwnersOf('session-shared'), [{ id: 'ws-a', path: f.a.wt }])
  assert.notEqual(bWorkspace.id, 'ws-a')
  assert.equal(await git(f.a.wt, ['rev-parse', 'HEAD']), head)
  assert.equal(await git(f.b.wt, ['rev-parse', 'HEAD']), bHead)
})

for (const failure of ['attach', 'cwd']) {
  test('dispatch reuse ' + failure + ' failure rolls back and preserves original ownership and directory', async t => {
    const f = await makeFixture(t)
    const { head } = await setupReview(f)
    if (failure === 'attach') { const bWs = await f.workspaceRegistry.create(f.b.wt, 'B'); bWs.failAttach = true } else f.cwd.failOnTargetDir = f.b.wt
    const bEntry = f.executionStore.acquireSeat({ space: SPACE, intake: intake(f.b.num), slot: { slotId: 'slot-b', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.b.num } })
    f.executionStore.update(bEntry.record.id, next => { next.worktreePath = f.b.wt; next.branch = f.b.branch; next.baseCommit = f.b.base; next.status = 'prepared' })
    const decided = await prepareDispatchReuse({ space: SPACE, intake: intake(f.b.num), record: f.executionStore.getById(bEntry.record.id), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.cwd, openNewSession: null, signal: AbortSignal.timeout(5000) })
    assert.equal(decided.action, 'fallback')
    assert.match(decided.reason, failure === 'attach' ? /^workspace-attach-failed/ : /^cwd-switch-failed/)
    assert.equal(fs.realpathSync(f.cwd.value), fs.realpathSync(f.a.wt), 'original effective cwd is preserved')
    assert.deepEqual(f.workspaceOwnersOf('session-shared'), [{ id: 'ws-a', path: f.a.wt }], 'original native workspace ownership is restored')
    assert.equal(f.executionStore.getById(bEntry.record.id).sessionId, null, 'failed reuse never claims the old session')
    assert.equal(f.executionStore.getById(f.aExecId).sessionId, 'session-shared')
    assert.equal(await git(f.a.wt, ['rev-parse', 'HEAD']), head)
  })
}

test('repair switch back ' + 'rolls back ownership and cwd on failure, then safely falls back to a new A session', async t => {
  for (const failure of ['attach', 'cwd']) {
    await t.test(failure, async t2 => {
      const f = await makeFixture(t2)
      const { reviewId } = await setupReview(f)
      f.cwd.value = f.b.wt
      const bWorkspace = await f.placeWorkspace(f.b.wt)
      const bEntry = f.executionStore.acquireSeat({ space: SPACE, intake: intake(f.b.num), slot: { slotId: 'slot-b', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.b.num } })
      const bId = bEntry.record.id
      f.executionStore.update(bId, next => { next.worktreePath = f.b.wt; next.branch = f.b.branch; next.baseCommit = f.b.base; next.status = 'settled'; next.sessionId = 'session-shared'; next.originalSessionId = 'session-shared'; next.sessions = [{ sessionId: 'session-shared', openedAt: '2026-12-25T10:02:00.000Z', reason: 'reused', replaces: null, verifiedAt: '2026-12-25T10:02:01.000Z', workspaceId: 'ws-b' }] })
      await commitFile(f.b.wt, 'b.txt', 'B result\n')
      f.executionStore.releaseSeat(bId, { reason: 'settled' })
      if (failure === 'attach') f.workspaces.get('ws-a').failAttach = true
      else f.cwd.failOnTargetDir = f.a.wt
      const outcome = await prepareReviewRepair({ reviewId, roundNumber: 1, executionId: f.aExecId, targetSessionId: 'session-shared', signal: AbortSignal.timeout(5000), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, agents: f.agents, workspaceRegistry: f.workspaceRegistry, workingDirectory: f.cwd })
      assert.equal(outcome.action, 'fallback')
      assert.match(outcome.reason, failure === 'attach' ? /^workspace-attach-failed/ : /^cwd-switch-failed/)
      assert.notEqual(outcome.sessionId, 'session-shared')
      assert.equal(fs.realpathSync(f.cwd.value), fs.realpathSync(f.b.wt), 'old shared session stays in B')
      assert.deepEqual(f.workspaceOwnersOf('session-shared'), [{ id: bWorkspace.id, path: f.b.wt }], 'old shared session ownership stays on B')
      assert.equal(f.executionStore.getById(bId).sessionId, 'session-shared')
      assert.equal(f.reviewStore.getById(reviewId).activeExecutorSessionId, outcome.sessionId)
      assert.equal(f.executionStore.getById(f.aExecId).worktreePath, f.a.wt)
      assert.deepEqual(f.workspaceOwnersOf(outcome.sessionId), [{ id: 'ws-a', path: f.a.wt }])
    })
  }
})

test('target A dirty, wrong branch or stale candidate never opens a new session at the wrong scene', async t => {
  for (const [label, mutate, reason] of [
    ['dirty', async f => { fs.writeFileSync(path.join(f.a.wt, 'a.txt'), 'uncommitted A edit\n') }, 'target-worktree-dirty'],
    ['branch', async f => { await git(f.a.wt, ['checkout', '-b', 'issue/wrong-scene']) }, 'target-branch-mismatch'],
    ['candidate', async f => { await commitFile(f.a.wt, 'a.txt', 'A moved without review rebind\n') }, 'target-candidate-mismatch'],
  ]) {
    await t.test(label, async t2 => {
      const f = await makeFixture(t2)
      const { reviewId } = await setupReview(f)
      await mutate(f)
      const headBefore = await git(f.a.wt, ['rev-parse', 'HEAD'])
      const outcome = await prepareReviewRepair({ reviewId, roundNumber: 1, executionId: f.aExecId, targetSessionId: 'session-shared', signal: AbortSignal.timeout(5000), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, agents: f.agents, workspaceRegistry: f.workspaceRegistry, workingDirectory: f.cwd })
      assert.equal(outcome.action, 'wait')
      assert.equal(outcome.reason, reason)
      assert.equal(f.createdSessions.length, 0, 'must not open a new session on unsafe target A')
      assert.equal(f.cwd.sets.length, 0)
      assert.equal(f.executionStore.getById(f.aExecId).sessionId, 'session-shared')
      assert.equal(f.reviewStore.getById(reviewId).activeExecutorSessionId ?? null, null)
      assert.equal(await git(f.a.wt, ['rev-parse', 'HEAD']), headBefore)
    })
  }
})

test('dirty parked B still permits a clean target A to fall back to a new A session while B stays intact', async t => {
  const f = await makeFixture(t)
  const { reviewId } = await setupReview(f)
  f.cwd.value = f.b.wt
  await f.placeWorkspace(f.b.wt)
  const bEntry = f.executionStore.acquireSeat({ space: SPACE, intake: intake(f.b.num), slot: { slotId: 'slot-b', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.b.num } })
  const bId = bEntry.record.id
  const bHead = await commitFile(f.b.wt, 'b.txt', 'B committed\n')
  f.executionStore.update(bId, next => { next.worktreePath = f.b.wt; next.branch = f.b.branch; next.baseCommit = f.b.base; next.status = 'settled'; next.sessionId = 'session-shared'; next.originalSessionId = 'session-shared'; next.sessions = [{ sessionId: 'session-shared', openedAt: '2026-12-25T10:02:00.000Z', reason: 'reused', replaces: null, verifiedAt: '2026-12-25T10:02:01.000Z', workspaceId: 'ws-b' }] })
  f.executionStore.releaseSeat(bId, { reason: 'settled' })
  const bWorkspace = [...f.workspaces.values()].find(w => w.sessionIds.includes('session-shared'))
  fs.writeFileSync(path.join(f.b.wt, 'dirty-b.txt'), 'B uncommitted result\n')
  const outcome = await prepareReviewRepair({ reviewId, roundNumber: 1, executionId: f.aExecId, targetSessionId: 'session-shared', signal: AbortSignal.timeout(5000), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, agents: f.agents, workspaceRegistry: f.workspaceRegistry, workingDirectory: f.cwd })
  assert.equal(outcome.action, 'fallback')
  assert.equal(outcome.reason, 'parked-worktree-dirty')
  assert.notEqual(outcome.sessionId, 'session-shared')
  assert.equal(fs.realpathSync(f.cwd.value), fs.realpathSync(f.b.wt))
  assert.deepEqual(f.workspaceOwnersOf('session-shared'), [{ id: bWorkspace.id, path: f.b.wt }])
  assert.equal(await git(f.b.wt, ['rev-parse', 'HEAD']), bHead)
  assert.equal(fs.readFileSync(path.join(f.b.wt, 'dirty-b.txt'), 'utf8'), 'B uncommitted result\n')
  assert.equal(f.reviewStore.getById(reviewId).activeExecutorSessionId, outcome.sessionId)
})

test('native context-only cwd notices do not block A to B reuse after the session is idle', async t => {
  const f = await makeFixture(t)
  f.controller.stateImpl = async () => ({ running: false, queue: [
    { id: 'note-1', placement: 'context', content: [{ type: 'text', text: 'The working directory changed from A to B.' }] },
  ], pendingInput: [], active: true })
  const bEntry = f.executionStore.acquireSeat({ space: SPACE, intake: intake(f.b.num), slot: { slotId: 'slot-b', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.b.num } })
  f.executionStore.update(bEntry.record.id, next => { next.worktreePath = f.b.wt; next.branch = f.b.branch; next.baseCommit = f.b.base; next.status = 'prepared' })
  const decided = await prepareDispatchReuse({ space: SPACE, intake: intake(f.b.num), record: f.executionStore.getById(bEntry.record.id), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.cwd, openNewSession: null, signal: AbortSignal.timeout(5000) })
  assert.equal(decided.action, 'reuse', JSON.stringify(decided))
  assert.equal(decided.sessionId, 'session-shared')
  assert.equal(f.createdSessions.length, 0)
  assert.equal(f.cwd.value, f.b.wt)
  assert.equal(f.workspaceOwnersOf('session-shared')[0].path, f.b.wt)
})

test('native steering or unclassified queued items still block reuse even with context notices', async t => {
  for (const placement of ['steering', 'queued', undefined]) {
    const f = await makeFixture(t)
    f.controller.stateImpl = async () => ({ running: false, queue: [
      { id: 'note-1', placement: 'context', content: [] },
      { id: 'work-1', ...(placement ? { placement } : { rpcId: 'queued-1' }) },
    ], pendingInput: [], active: true })
    const bEntry = f.executionStore.acquireSeat({ space: SPACE, intake: intake(f.b.num), slot: { slotId: 'slot-b', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.b.num } })
    f.executionStore.update(bEntry.record.id, next => { next.worktreePath = f.b.wt; next.branch = f.b.branch; next.baseCommit = f.b.base; next.status = 'prepared' })
    const decided = await prepareDispatchReuse({ space: SPACE, intake: intake(f.b.num), record: f.executionStore.getById(bEntry.record.id), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.cwd, openNewSession: null, signal: AbortSignal.timeout(5000) })
    assert.equal(decided.action, 'fallback', String(placement))
    assert.equal(decided.reason, 'native-queue-not-empty')
    assert.equal(f.cwd.value, f.a.wt)
  }
})

test('real-like native controller requiring an AbortSignal works when auto-fix omits signal', async t => {
  const f = await makeFixture(t)
  const { reviewId } = await setupReview(f)
  f.controller.stateImpl = async (req, sig) => {
    if (!sig || typeof sig.aborted !== 'boolean' || typeof sig.addEventListener !== 'function') throw new TypeError('signal is required by native state')
    return { running: false, queue: [{ id: 'cwd-note', placement: 'context', content: [] }], pendingInput: [], active: true }
  }
  const bEntry = f.executionStore.acquireSeat({ space: SPACE, intake: intake(f.b.num), slot: { slotId: 'slot-b', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.b.num } })
  f.executionStore.update(bEntry.record.id, next => { next.worktreePath = f.b.wt; next.branch = f.b.branch; next.baseCommit = f.b.base; next.status = 'prepared' })
  const reused = await prepareDispatchReuse({ space: SPACE, intake: intake(f.b.num), record: f.executionStore.getById(bEntry.record.id), executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.cwd, openNewSession: null })
  assert.equal(reused.action, 'reuse', JSON.stringify(reused))
  assert.equal(f.cwd.value, f.b.wt)
  // B has safely finished before repair returns to A: its seat is released.
  f.executionStore.releaseSeat(bEntry.record.id, { reason: 'settled' })
  f.cwd.value = f.a.wt
  const repair = await prepareReviewRepair({ reviewId, roundNumber: 1, executionId: f.aExecId, targetSessionId: 'session-shared', executionStore: f.executionStore, reviewStore: f.reviewStore, sessionController: f.controller, workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.cwd })
  assert.equal(repair.action, 'continue', JSON.stringify(repair))
  assert.equal(fs.realpathSync(f.cwd.value), fs.realpathSync(f.a.wt))
})
