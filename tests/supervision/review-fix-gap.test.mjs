import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openIterationStore } from '../../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { createSupervisionService, resolveSupervisionConfig } from '../../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { classifyHandoffOmission, planHandoffRecall } from '../../plugin/dsh-ghost-hive/lib/supervision/handoff.js'

const REPO = 'github.com/acme-org/service-alpha'
const BODY = ['## 验收标准', '', '- [x] 第一项已完成', '- [ ] 第二项待做', '- [ ] 第三项待做'].join('\n')
const NOW = '2026-12-21T12:00:00.000Z'

function makeIntake(number = 7) {
  return {
    repoKey: REPO, number, spaceId: 'space-a', spaceName: '工作', title: '返修后只说下一步 #' + number,
    issueState: 'OPEN', issueUpdatedAt: '2026-12-21T00:00:00.000Z', bodyExcerpt: BODY, bodyTruncated: false,
    startIntent: { requested: true }, queue: { ready: true, readyAt: '2026-12-21T00:00:00.000Z', blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T00:00:00.000Z', sessionId: 'session-main', model: null },
    host: 'github.com', owner: 'acme-org', repo: 'service-alpha', url: 'https://github.com/acme-org/service-alpha/issues/' + number,
  }
}

function makeRecord({ id = 'd-fix', autoFix = {}, delivery = {}, fixRequest = {}, ...overrides } = {}) {
  const base = { head: 'b'.repeat(40) }
  return {
    id: 'execution-7', issueKey: REPO + '#7', repoKey: REPO, number: 7, spaceId: 'space-a',
    sessionId: 'sess-current', originalSessionId: 'sess-current',
    sessions: [{ sessionId: 'sess-current', reason: 'initial', replaces: null }],
    worktreePath: '/tmp/hive-fix-gap-worktree-7', branch: 'issue/7', baseCommit: base.head,
    resume: { fingerprint: 'baseline', attempts: 0, deliveryId: 'hive-resume-7-0', at: NOW, checkedCount: 1, headCommit: base.head },
    seats: [{ id: 'seat-1', status: 'released', deliveryId: id, acquiredAt: NOW, releasedAt: NOW, releaseReason: 'settled', releaseCount: 1, duplicateReleaseAttempts: 0, resources: [], evidence: null }],
    deliveries: [{ id, sessionId: 'sess-current', requestedAt: NOW, acceptedAt: NOW, userSeq: 5, turn: 2, endSeq: 12, endKind: 'completed', status: 'observed', error: null, ...delivery }],
    manualGate: null, autoResendBlocked: false, status: 'settled',
    ...overrides,
  }
}

function makeReview({ id = 'd-fix', autoFix = {}, fixRequest = {}, round = {}, ...overrides } = {}) {
  const head = 'b'.repeat(40)
  return {
    id: 'review-1', status: 'fix-requested', issueKey: REPO + '#7', repoKey: REPO, number: 7,
    executionId: 'execution-7', executorSessionId: 'sess-current', worktreePath: '/tmp/hive-fix-gap-worktree-7', branch: 'issue/7',
    currentCandidate: { commit: head, round: 1, ownerSessionId: 'sess-current' },
    reviewer: { sessionId: 'reviewer-1' },
    rounds: [{
      round: 1, verdict: 'fail', candidateCommit: head,
      fixRequest: fixRequest === null ? null : { deliveryId: id, sessionId: 'sess-current', status: 'observed', at: NOW, ...fixRequest },
      autoFix: autoFix === null ? null : {
        deliveryId: id, targetSessionId: 'sess-current', status: 'started', receipt: 'observed',
        queuedAt: NOW, sentAt: NOW, receivedAt: NOW, startedAt: NOW, userSeq: 5, turn: 2,
        startEvidence: { seq: 11, type: 'assistant/message' }, ...autoFix,
      },
      ...round,
    }],
    ...overrides,
  }
}

const QUIET = { headCommit: 'b'.repeat(40), commitProgress: 'same', events: [], eventsReadable: true, pendingInput: [], nativeRunning: false, queueLength: 0, issueState: 'OPEN', body: BODY }

test('unit: proven auto-fix delivery ended after only a next-step reply is an omission eligible for one recall', () => {
  const result = classifyHandoffOmission({ record: makeRecord(), intake: makeIntake(), review: makeReview(), evidence: { ...QUIET } })
  assert.equal(result.category, 'omission')
  assert.equal(result.state, 'omission')
  assert.equal(result.action, 'recall')
  assert.equal(result.targetSessionId, 'sess-current')
  const plan = planHandoffRecall({ record: makeRecord(), intake: makeIntake(), review: makeReview(), evidence: { ...QUIET } })
  assert.equal(plan.action, 'request-requeue')
  const requested = { ...plan.proposal }
  assert.equal(planHandoffRecall({ record: makeRecord({ handoffRecall: requested }), intake: makeIntake(), review: makeReview(), evidence: { ...QUIET } }).action, 'resume')
  const delivered = { ...requested, status: 'delivered', attempts: 1, deliveredAt: NOW }
  assert.equal(planHandoffRecall({ record: makeRecord({ handoffRecall: delivered }), intake: makeIntake(), review: makeReview(), evidence: { ...QUIET } }).action, 'skip')
})

test('a delivered repair recall uses its own checklist and only the immediately preceding verified fix', () => {
  const record = makeRecord({ resume: null })
  const review = makeReview()
  const plan = (evidence = QUIET) => planHandoffRecall({ record, review, intake: makeIntake(), evidence })
  const marker = { ...plan().proposal, status: 'delivered', attempts: 1, deliveredAt: NOW }
  record.handoffRecall = marker
  record.deliveries.push({ ...record.deliveries[0], id: marker.deliveryId, userSeq: 15, endSeq: 22, turn: 3 })
  assert.equal(plan().state, 'recalled')
  const receipts = seq => [
    { seq, type: 'tool/call', data: { callId: 'exchange', name: 'hive_exchange' } },
    { seq: seq + 1, type: 'tool/result', data: { message: { isError: false, toolCallId: 'exchange' } } },
  ]
  assert.equal(plan({ ...QUIET, events: receipts(7) }).state, 'recalled')
  assert.equal(plan({ ...QUIET, events: receipts(17) }).state, 'receipt-recorded')
  assert.equal(plan({ ...QUIET, body: BODY.replace('[ ]', '[x]') }).state, 'progress')
  assert.notEqual(plan({ ...QUIET, body: BODY.replace('[x]', '[ ]') }).action, 'request-requeue')
  const prior = record.deliveries[0]
  for (const patch of [{ sessionId: 'elsewhere' }, { id: 'unrelated' }, { endKind: 'aborted' }, { superseded: true }]) {
    record.deliveries[0] = { ...prior, ...patch }
    assert.equal(plan().state, 'review-active')
  }
  record.deliveries[0] = prior
  record.deliveries[1].userSeq = prior.endSeq
  assert.equal(plan().state, 'review-active')
})

test('unit: unknown, unaccepted, queued or mismatched auto-fix receipts never become recall evidence', () => {
  const cases = [
    { label: 'no autoFix', review: makeReview({ autoFix: null }) },
    { label: 'wrong execution', review: makeReview({ executionId: 'other' }) },
    { label: 'wrong candidate', review: makeReview({ round: { candidateCommit: 'a'.repeat(40) } }) },
    { label: 'wrong round', review: makeReview({ round: { round: 2 } }) },
    { label: 'rejected receipt', review: makeReview({ autoFix: { receipt: 'rejected' } }) },
    { label: 'queued', review: makeReview({ autoFix: { status: 'queued', receipt: null, sentAt: null, receivedAt: null, startedAt: null, startEvidence: null } }) },
    { label: 'sent only without native receipt', review: makeReview({ autoFix: { status: 'sent', receipt: 'accepted', receivedAt: null, startedAt: null, startEvidence: null } }) },
    { label: 'delivery key mismatch', review: makeReview({ autoFix: { deliveryId: 'hive-review-fix-other-1' } }) },
    { label: 'old target session', review: makeReview({ autoFix: { targetSessionId: 'sess-old' } }) },
    { label: 'fix session mismatch', review: makeReview({ fixRequest: { sessionId: 'sess-old' } }) },
    { label: 'delivery not the execution latest', review: makeReview({ id: 'd-other' }) },
    { label: 'in-review', review: makeReview({ status: 'in-review' }) },
    { label: 'no fixRequest', review: makeReview({ fixRequest: null }) },
  ]
  for (const { label, review } of cases) {
    const record = label === 'delivery not the execution latest'
      ? makeRecord({ deliveries: [{ id: 'd-fix', sessionId: 'sess-current', userSeq: 5, turn: 2, endSeq: 12, endKind: 'completed', status: 'observed' }], seats: [{ status: 'released' }] })
      : makeRecord()
    const result = classifyHandoffOmission({ record, intake: makeIntake(), review, evidence: { ...QUIET } })
    assert.notEqual(result.action, 'recall', label + ': ' + JSON.stringify(result))
    assert.equal(result.state, 'review-active', label)
  }
})

test('unit: real waits, receipts, new candidate and incomplete rounds still suppress a review fix gap', () => {
  const record = makeRecord()
  const review = makeReview()
  const pending = classifyHandoffOmission({ record, intake: makeIntake(), review, evidence: { ...QUIET, pendingInput: ['approval'] } })
  assert.equal(pending.state, 'waiting-answer')
  const wait = classifyHandoffOmission({ record: { ...record, registeredWait: { active: true, kind: 'external', condition: '等 CI', sessionId: 'sess-current', registeredAt: NOW } }, intake: makeIntake(), review, evidence: { ...QUIET } })
  assert.equal(wait.state, 'waiting-external')
  const events = [
    { seq: 7, type: 'tool/call', data: { callId: 'exchange', name: 'hive_exchange' } },
    { seq: 8, type: 'tool/result', data: { message: { isError: false, toolCallId: 'exchange' } } },
  ]
  const receipt = classifyHandoffOmission({ record, intake: makeIntake(), review, evidence: { ...QUIET, events } })
  assert.equal(receipt.state, 'receipt-recorded')
  const newCandidate = classifyHandoffOmission({ record, intake: makeIntake(), review: makeReview(), evidence: { ...QUIET, headCommit: 'c'.repeat(40), commitProgress: 'advanced' } })
  assert.equal(newCandidate.category, 'progress')
  const running = classifyHandoffOmission({ record, intake: makeIntake(), review, evidence: { ...QUIET, nativeRunning: true } })
  assert.equal(running.state, 'in-progress')
  const notCompleted = classifyHandoffOmission({ record: makeRecord({ delivery: { endKind: 'error' } }), intake: makeIntake(), review, evidence: { ...QUIET } })
  assert.notEqual(notCompleted.action, 'recall')
  assert.equal(notCompleted.state, 'incomplete-round')
})

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-fixgap-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeHarness(t) {
  const dir = tempDir(t)
  const checkout = path.join(dir, 'checkout')
  fs.mkdirSync(checkout)
  const git = args => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(['init', '-b', 'dev'])
  git(['config', 'user.email', 'fixgap@test.invalid'])
  git(['config', 'user.name', 'Fixgap Test'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), 'fixture\n')
  git(['add', '-A'])
  git(['commit', '-m', 'base'])
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(dir, 'worktrees.json'))
  const intakes = [makeIntake(7)]
  const space = {
    id: 'space-a', name: '工作', multiRepoMode: false,
    repo: {
      workspaceId: 'ws-main', workspaceTitle: 'checkout', workspacePath: checkout, repoName: 'service-alpha', displayName: 'service-alpha',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      account: { status: 'verified', login: 'probe', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'Owner' },
    },
  }
  const sessions = new Map()
  const created = []
  const prompted = []
  const recallRequests = []
  const workspaces = []
  const eventsBySession = new Map()
  let seq = 0
  const eventsOf = sessionId => eventsBySession.get(sessionId) ?? []
  const addEvent = (sessionId, event) => { const item = { seq: ++seq, ...event }; const list = eventsOf(sessionId); list.push(item); eventsBySession.set(sessionId, list); return item.seq }
  const sessionController = {
    async create({ workspaceId }) {
      const workspace = workspaces.find(item => item.id === workspaceId)
      const id = 'session-' + (sessions.size + 1)
      sessions.set(id, { id, cwd: workspace?.path ?? null, running: false, pendingInput: [] })
      eventsBySession.set(id, [])
      created.push({ id, workspaceId })
      return { sessionId: id }
    },
    async prompt(request) {
      prompted.push(request)
      const session = sessions.get(request.sessionId)
      if (!session) { const error = new Error('Session not found'); error.name = 'ApiSessionNotFound'; throw error }
      session.running = false
      return { accepted: true, rpcId: request.requestId }
    },
    async state({ sessionId }) {
      const session = sessions.get(sessionId)
      if (!session) { const error = new Error('Session not found'); error.name = 'ApiSessionNotFound'; throw error }
      return { running: session.running, active: true, queue: [], pendingInput: [...session.pendingInput] }
    },
    async list() {
      return { items: [...sessions.values()].map(session => ({ sessionId: session.id, cwd: session.cwd, running: session.running, agentAvailable: true, blank: false })) }
    },
    async events({ address }) {
      if (!sessions.has(address.sessionId)) { const error = new Error('Session not found'); error.name = 'ApiSessionNotFound'; throw error }
      return { records: eventsOf(address.sessionId).map(event => ({ type: 'event', event })), hasMore: false }
    },
  }
  const agents = { get: id => ({ id, status: 'idle', whenIdle: async () => {} }) }
  const subagents = { waitForTreeWork: async () => false }
  const ctx = {
    get(name) {
      if (name === 'sessionController') return sessionController
      if (name === 'workspaceRegistry') return {
        list: () => [...workspaces],
        get: id => workspaces.find(item => item.id === id),
        async create(workspacePath, title) { const workspace = { id: 'ws-' + (workspaces.length + 1), path: workspacePath, title, sessionIds: [], attachSession: async id => workspace.sessionIds.push(id) }; workspaces.push(workspace); return workspace },
      }
      if (name === 'agents') return agents
      if (name === 'subagents') return subagents
      return undefined
    },
    on() {},
  }
  const recordOf = number => store.getByIssue(REPO, number)
  const headOf = worktree => {
    if (!worktree || !fs.existsSync(worktree)) return null
    try { return execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null }
  }
  let review = null
  const reviewStore = {
    list: () => review ? [structuredClone(review)] : [],
    getById: id => review?.id === id ? structuredClone(review) : undefined,
    getLatestByIssue: () => review ? structuredClone(review) : null,
  }
  const { capacityService } = createCapacityService(ctx, {
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: repo => repo.remote.host + '/' + repo.remote.owner + '/' + repo.remote.repo },
    store: { getSpace: () => space },
    intakeStore: { listTakeovers: () => structuredClone(intakes) },
    executionStore: store,
    worktreeStore, iterationStore: openIterationStore(path.join(dir, 'iterations.json')),
    reviewStore,
    nativeServices: () => ({ sessionController, agents, subagents, jobs: null }),
  }, {
    capacity: 1,
    capacityResolveSpace: () => space,
    capacityExecutionStore: store,
    capacityReviewStore: reviewStore,
    capacityResumeEvidence: async (_space, targetIntake, targetRecord) => {
      const session = sessions.get(targetRecord.sessionId)
      if (!session) throw new Error('session unavailable for evidence')
      return {
        headCommit: headOf(targetRecord.worktreePath), issueState: 'OPEN', body: targetIntake.bodyExcerpt,
        events: structuredClone(eventsOf(targetRecord.sessionId)), eventsReadable: true,
        nativeRunning: session.running === true, queueLength: 0, pendingInput: [...session.pendingInput],
      }
    },
  })
  const supervision = createSupervisionService({
    stateDir: dir, intakeStore: { listTakeovers: () => structuredClone(intakes) }, executionStore: store, worktreeStore,
    reviewStore, offlineStore: null,
    nativeServices: () => ({ agents, sessionController, workspaceRegistry: ctx.get('workspaceRegistry') }),
    spaces: { getSpace: () => space }, reminders: null,
    config: resolveSupervisionConfig({ supervisorEnabled: false }),
    llm: null,
    readEvents: async sessionId => structuredClone(eventsOf(sessionId)),
    requestHandoffRecall: async request => { recallRequests.push(request); request.tick = await capacityService.tick() },
    now: () => Date.parse(NOW),
    logger: { warn: message => { throw new Error('unexpected supervision warning: ' + message) } },
  })
  t.after(() => supervision.dispose())
  const settleLatest = (number, endKind = 'completed', roundEvents = []) => {
    const current = recordOf(number)
    const delivery = current.deliveries.at(-1)
    const turn = delivery.turn ?? current.deliveries.length
    const promptText = prompted.find(item => item.requestId === delivery.id)?.content?.[0]?.text ?? ''
    addEvent(current.sessionId, { type: 'turn/start', data: { turn } })
    const userSeq = addEvent(current.sessionId, { type: 'user/message', data: { source: { rpcId: delivery.id }, text: promptText } })
    for (const event of roundEvents) addEvent(current.sessionId, event)
    const endSeq = addEvent(current.sessionId, { type: 'turn/end', data: { turn, reason: { kind: endKind } } })
    store.update(current.id, next => {
      const target = next.deliveries.at(-1)
      target.status = 'observed'
      target.endKind = endKind
      target.userSeq = userSeq
      target.endSeq = endSeq
      target.turn = turn
    })
    store.releaseSeat(current.id, { reason: 'test-settled' })
    return { turn, userSeq, endSeq }
  }
  const commit = (number, message) => {
    const worktree = recordOf(number).worktreePath
    fs.writeFileSync(path.join(worktree, 'progress-' + number + '.txt'), message + '\n')
    execFileSync('git', ['-C', worktree, 'add', '-A'])
    execFileSync('git', ['-C', worktree, 'commit', '-m', message])
    return headOf(worktree)
  }
  // Seed the real execution ledger with the second, automatic review-fix delivery and its native events.
  const seedAutoFixRound = ({ deliveryId = 'hive-review-fix-review-1-1', roundEvents = [], endKind = 'completed', autoFix = {}, fixRequest = {}, review: reviewPatch = {} } = {}) => {
    const current = recordOf(7)
    const candidate = headOf(current.worktreePath)
    const turn = current.deliveries.length + 1
    addEvent(current.sessionId, { type: 'turn/start', data: { turn } })
    const userSeq = addEvent(current.sessionId, { type: 'user/message', data: { source: { rpcId: deliveryId }, text: '[HIVE-REVIEW-FIX] 请修复独立审查发现的问题' } })
    addEvent(current.sessionId, { type: 'assistant/message', data: { message: { source: { provider: 'test', model: 'test' }, content: [{ type: 'text', text: '下一步：先分析审查意见，随后继续。' }] } } })
    for (const event of roundEvents) addEvent(current.sessionId, event)
    const endSeq = addEvent(current.sessionId, { type: 'turn/end', data: { turn, reason: { kind: endKind } } })
    const startedSeq = eventsOf(current.sessionId).find(event => event.seq > userSeq && event.type === 'assistant/message')?.seq ?? userSeq + 1
    const template = structuredClone(current.deliveries[0])
    store.update(current.id, next => {
      next.deliveries.push({ ...template, id: deliveryId, sessionId: current.sessionId, requestedAt: NOW, acceptedAt: NOW, userSeq, turn, endSeq, endKind, status: 'observed', error: null, endError: null, modelFailure: null })
      next.status = 'settled'
      next.resume = null
    })
    review = makeReview({
      id: deliveryId,
      autoFix: { deliveryId, targetSessionId: current.sessionId, status: 'started', receipt: 'observed', userSeq, turn, startedAt: NOW, startEvidence: { seq: startedSeq, type: 'assistant/message' }, ...autoFix },
      fixRequest: { deliveryId, sessionId: current.sessionId, status: 'observed', ...fixRequest },
      ...reviewPatch,
    })
    review.currentCandidate.commit = candidate
    review.rounds[0].candidateCommit = candidate
    review.executionId = current.id
    review.issueKey = current.issueKey
    return { candidate, userSeq, endSeq, turn }
  }
  return { dir, store, intakes, space, sessions, prompted, recallRequests, eventsOf, recordOf, headOf, capacityService, supervision, settleLatest, commit, addEvent, seedAutoFixRound, reviewOf: () => structuredClone(review), setReview: value => { review = value } }
}

test('integration: supervision creates one durable recall for a proven review-fix gap and capacity delivers it once to the current executor', async t => {
  const h = makeHarness(t)
  await h.capacityService.tick()
  // Finish post-dispatch synchronization before seeding later native turns.
  await new Promise(resolve => setImmediate(resolve))
  h.settleLatest(7)
  h.commit(7, 'candidate for review')
  h.seedAutoFixRound()
  const before = h.prompted.length
  await h.supervision.scan('manual')
  const recalls = h.prompted.slice(before).filter(item => String(item.requestId).startsWith('hive-recall-'))
  assert.equal(recalls.length, 1, JSON.stringify({ recallRequests: h.recallRequests.map(request => request.tick?.skipped), marker: h.recordOf(7).handoffRecall, prompted: h.prompted.map(item => item.requestId) }))
  assert.equal(recalls[0].requestId, 'hive-recall-7-1')
  assert.equal(recalls[0].sessionId, h.recordOf(7).sessionId)
  assert.match(recalls[0].content[0].text, /返修|审查|下一步|剩余验收/)
  assert.equal(h.recordOf(7).handoffRecall.status, 'delivered')
  await h.supervision.scan('manual')
  await h.supervision.scan('manual')
  assert.equal(h.prompted.filter(item => String(item.requestId).startsWith('hive-recall-')).length, 1, 'delivered recall must not repeat while there is no new progress')
  assert.equal(h.recordOf(7).handoffRecall.status, 'delivered', 'active repair is not evidence of recovery')
  h.settleLatest(7)
  await h.supervision.scan('manual')
  await h.supervision.scan('manual')
  assert.equal(h.recordOf(7).handoffRecall.status, 'delivered')
  assert.deepEqual(h.supervision.followups().map(row => row.recallDeliveryId), [recalls[0].requestId])
  assert.equal(h.prompted.length, before + 1)
})

test('integration: a first review started after a recall preserves the new commit as recovery evidence', async t => {
  const h = makeHarness(t)
  await h.capacityService.tick()
  await new Promise(resolve => setImmediate(resolve))
  h.settleLatest(7)
  await h.supervision.scan('manual')
  assert.equal(h.recordOf(7).handoffRecall?.status, 'delivered')
  const commit = h.commit(7, 'first candidate after recall')
  const active = h.recordOf(7)
  const review = makeReview({ status: 'in-review', executionId: active.id, executorSessionId: active.sessionId,
    worktreePath: active.worktreePath, branch: active.branch, rounds: [],
    currentCandidate: { commit, round: 1, ownerSessionId: active.sessionId } })
  h.setReview(review)
  await h.supervision.scan('manual')
  assert.equal(h.recordOf(7).handoffRecall.status, 'delivered')
  h.settleLatest(7)
  const record = h.recordOf(7)
  const plan = (patch, headCommit = commit, task = record) => planHandoffRecall({
    record: task, intake: h.intakes[0], review: { ...review, ...patch },
    evidence: { ...QUIET, headCommit, commitProgress: 'advanced' },
  })
  for (const patch of [{ executionId: 'other' }, { issueKey: 'other' }, { branch: 'other' }, { worktreePath: '/other' },
    { executorSessionId: 'other' }, { currentCandidate: { ...review.currentCandidate, ownerSessionId: 'other' } },
    { currentCandidate: { ...review.currentCandidate, round: 2 } }]) {
    assert.equal(plan(patch).state, 'review-active')
  }
  const baseline = record.handoffRecall.headCommit
  assert.equal(plan({}, baseline).state, 'waiting-decision')
  assert.equal(plan({ currentCandidate: { ...review.currentCandidate, commit: baseline } }, baseline).state, 'waiting-decision')
  const stale = structuredClone(record)
  stale.handoffRecall.lastRoundId = 'unrelated'
  assert.equal(plan({}, commit, stale).state, 'review-active')
  const wrongSeat = structuredClone(record)
  wrongSeat.seats.at(-1).deliveryId = 'different'
  assert.equal(plan({}, commit, wrongSeat).state, 'review-active')
  const aborted = structuredClone(record)
  aborted.deliveries.at(-1).endKind = 'aborted'
  assert.equal(plan({}, commit, aborted).state, 'incomplete-round')
  await h.supervision.scan('manual')
  const marker = h.recordOf(7).handoffRecall
  assert.equal(marker.status, 'resolved')
  assert.match(marker.resolvedReason, /^progress:/)
  await h.supervision.scan('manual')
  assert.deepEqual(h.recordOf(7).handoffRecall, marker)
  assert.equal(h.recallRequests.length, 1)
})

test('integration: a repair recall resolves on a new commit after release, not on delivery', t => checkRepairProgress(t, false))

test('integration: a new candidate entering re-review before the next scan preserves recall progress', t => checkRepairProgress(t, true))

async function checkRepairProgress(t, rereview) {
  const h = makeHarness(t)
  await h.capacityService.tick()
  await new Promise(resolve => setImmediate(resolve))
  h.settleLatest(7)
  h.commit(7, 'failed candidate')
  h.seedAutoFixRound()
  await h.supervision.scan('manual')
  assert.equal(h.recordOf(7).handoffRecall.status, 'delivered')
  const fixed = h.commit(7, 'fixed candidate')
  h.settleLatest(7)
  if (rereview) {
    const record = h.recordOf(7)
    const review = h.reviewOf()
    review.status = 'in-review'
    review.worktreePath = record.worktreePath
    review.branch = record.branch
    review.currentCandidate = { commit: fixed, round: 2, ownerSessionId: record.sessionId }
    const plan = (patch, headCommit = fixed) => planHandoffRecall({
      record, intake: h.intakes[0], review: { ...review, ...patch },
      evidence: { ...QUIET, headCommit, commitProgress: 'advanced' },
    })
    for (const patch of [{ executionId: 'other' }, { branch: 'wrong' }, { worktreePath: '/unrelated' },
      { currentCandidate: { ...review.currentCandidate, ownerSessionId: 'other' } },
      { currentCandidate: { ...review.currentCandidate, round: 3 } }]) {
      assert.equal(plan(patch).state, 'review-active')
    }
    assert.equal(plan({}, review.rounds[0].candidateCommit).state, 'waiting-decision')
    const ancestor = record.baseCommit
    assert.equal(plan({ currentCandidate: { ...review.currentCandidate, commit: ancestor } }, ancestor).state, 'waiting-decision')
    assert.equal(plan({}).state, 'progress')
    h.setReview(review)
  }
  await h.supervision.scan('manual')
  const marker = h.recordOf(7).handoffRecall
  assert.equal(marker.status, 'resolved')
  assert.match(marker.resolvedReason, /^progress:/)
  assert.equal(h.supervision.followups().length, 0)
  assert.equal(h.recallRequests.length, 1)
}

test('integration: a registered wait or explicit receipt inside the fix round suppresses recall', async t => {
  const waited = makeHarness(t)
  await waited.capacityService.tick()
  waited.settleLatest(7)
  waited.commit(7, 'candidate for review')
  waited.seedAutoFixRound({ roundEvents: [
    { type: 'tool/call', data: { name: 'hive_register_wait', callId: 'wait' } },
    { type: 'tool/result', data: { message: { isError: false, toolCallId: 'wait' } } },
  ] })
  await waited.supervision.scan('manual')
  assert.equal(waited.recallRequests.length, 0)
  assert.equal(waited.prompted.filter(item => String(item.requestId).startsWith('hive-recall-')).length, 0)
})

test('integration: pending input in the executor session suppresses recall', async t => {
  const h = makeHarness(t)
  await h.capacityService.tick()
  h.settleLatest(7)
  h.commit(7, 'candidate for review')
  h.seedAutoFixRound()
  const rec = h.recordOf(7)
  h.sessions.get(rec.sessionId).pendingInput = ['question-1']
  await h.supervision.scan('manual')
  assert.equal(h.recallRequests.length, 0)
  assert.equal(h.prompted.filter(item => String(item.requestId).startsWith('hive-recall-')).length, 0)
})

test('integration: active review does not let the generic resume path bypass the supervised recall marker', async t => {
  const h = makeHarness(t)
  await h.capacityService.tick()
  h.settleLatest(7)
  const baseCandidate = h.headOf(h.recordOf(7).worktreePath)
  // The executor moved HEAD after the reviewed candidate: that is a new candidate, owned by re-review, not a fix-gap recall.
  h.seedAutoFixRound()
  const newCandidate = h.commit(7, 'new candidate after review fix')
  // Simulate the old baseline so ordinary resume would consider the commit progress.
  h.store.update(h.recordOf(7).id, next => { next.resume = { fingerprint: 'old', attempts: 0, deliveryId: 'hive-resume-7-0', at: NOW, checkedCount: 1, headCommit: baseCandidate } })
  const review = structuredClone(h.recordOf(7))
  // New head differs from the review's current candidate.
  await h.capacityService.tick()
  const after = h.prompted.filter(item => String(item.requestId).startsWith('hive-resume-7-'))
  assert.equal(after.length, 0, JSON.stringify({ prompted: h.prompted.map(item => item.requestId), review: review.resume }))
  assert.notEqual(newCandidate, baseCandidate)
})
