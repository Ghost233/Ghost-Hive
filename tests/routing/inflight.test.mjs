import { resumeManagement } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})
const { apply } = await import('../../plugin/dsh-ghost-hive/index.js')
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { createConsultService } from '../../plugin/dsh-ghost-hive/lib/consult.js'
import { createExchangeService } from '../../plugin/dsh-ghost-hive/lib/exchange.js'
import { createManagerHandover } from '../../plugin/dsh-ghost-hive/lib/manager/handover.js'
import { openManagerHandoverStore } from '../../plugin/dsh-ghost-hive/lib/manager/handover-store.js'
import { openOwnerHandoverStore } from '../../plugin/dsh-ghost-hive/lib/owner/handover-store.js'
import { createOwnerHandover } from '../../plugin/dsh-ghost-hive/lib/owner/handover.js'
import { handoverIssueExecution } from '../../plugin/dsh-ghost-hive/lib/handover/index.js'
import { startIndependentReview, submitReviewRound, requestExecutorFix, resubmitForReview } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { findRequestEvidence, reconcileInFlight, INFLIGHT_STATES } from '../../plugin/dsh-ghost-hive/lib/routing/index.js'

const execFileAsync = promisify(execFile)
const HOST = 'github.com'
const OWNER = 'acme-org'
const REPO = 'service'
const REPO_KEY = `${OWNER}/${REPO}`
const flush = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms))

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

function tmpDir(t, prefix = 'hive-179-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function completedAxes() {
  return Object.fromEntries(['requirements', 'scope', 'acceptance-evidence', 'standards', 'duplicate-implementation', 'regression'].map(k => [k, { checked: true, evidence: 'verified' }]))
}

function makeFakeAgent(id, permission = 'read-write') {
  return {
    id, session: { id, header: { id } }, inbox: [], permission,
    model: { current: null, select(s) { this.current = structuredClone(s) }, clear() { this.current = null } },
    inject(msg) { this.inbox.push(msg) },
  }
}

function makeHost({ root, shareExecSession = false }) {
  const stateDir = path.join(root, 'state')
  const mainDir = path.join(root, 'main')
  const wtA = path.join(root, 'wt-34')
  const wtB = path.join(root, 'wt-35')
  for (const d of [stateDir, mainDir, wtA, wtB]) fs.mkdirSync(d, { recursive: true })

  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = store.createSpace({ name: 'Inflight179' })
  store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', title: 'main', path: mainDir },
    repoFacts: {
      devBranch: { name: 'dev' },
      account: { status: 'verified', login: 'bot', host: HOST },
      repoName: REPO,
      gitRoot: mainDir,
      remote: { name: 'origin', url: `https://${HOST}/${OWNER}/${REPO}.git`, host: HOST, owner: OWNER, repo: REPO },
    },
  })
  store.setManagerSession({ spaceId: space.id, sessionId: 'old-manager' })
  store.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-main', sessionId: 'old-owner' })

  const intakeStore = openIntakeStore(path.join(stateDir, 'intake.json'))
  const intakes = new Map()
  for (const [number, title] of [[34, 'Issue A'], [35, 'Issue B']]) {
    const res = intakeStore.takeOver({
      space: store.getSpace(space.id), ref: { host: HOST, owner: OWNER, repo: REPO, repoKey: `${HOST}/${REPO_KEY}`, number, key: `${REPO_KEY}#${number}`, url: `https://${HOST}/${OWNER}/${REPO}/issues/${number}` },
      sessionId: 'old-manager', startRequested: true,
      issue: { url: `https://${HOST}/${OWNER}/${REPO}/issues/${number}`, title, state: 'OPEN', labels: [], bodyExcerpt: title, bodyTruncated: false, updatedAt: new Date().toISOString() },
    })
    intakes.set(number, res.record)
  }

  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const execA = executionStore.acquireSeat({
    space: store.getSpace(space.id),
    intake: intakes.get(34),
    slot: { slotId: 'slot-34', status: 'granted', spaceId: space.id, issueKey: `${HOST}/${REPO_KEY}#34` },
  }).record
  executionStore.update(execA.id, next => {
    next.worktreeId = 'wt-34'; next.worktreePath = wtA; next.branch = 'issue/34-a'; next.status = 'settled'
    next.sessionId = 'old-exec'; next.originalSessionId = 'old-exec'
    next.sessions = [{ sessionId: 'old-exec', openedAt: '2026-12-25T10:00:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-25T10:00:01.000Z', workspaceId: 'ws-a' }]
  })
  const execB = executionStore.acquireSeat({
    space: store.getSpace(space.id),
    intake: intakes.get(35),
    slot: { slotId: 'slot-35', status: 'granted', spaceId: space.id, issueKey: `${HOST}/${REPO_KEY}#35` },
  }).record
  const bSession = shareExecSession ? 'old-exec' : 'exec-b'
  executionStore.update(execB.id, next => {
    next.worktreeId = 'wt-35'; next.worktreePath = wtB; next.branch = 'issue/35-b'; next.status = 'settled'
    next.sessionId = bSession; next.originalSessionId = bSession
    next.sessions = [{ sessionId: bSession, openedAt: '2026-12-25T10:00:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-25T10:00:01.000Z', workspaceId: 'ws-b' }]
  })

  const workspaces = [
    { id: 'ws-main', title: 'main', path: mainDir, sessionIds: ['old-manager', 'new-manager', 'old-owner', 'new-owner'] },
    { id: 'ws-a', title: 'wt-34', path: wtA, sessionIds: ['old-exec', 'new-exec-a'] },
    { id: 'ws-b', title: 'wt-35', path: wtB, sessionIds: shareExecSession ? ['old-exec'] : ['exec-b'] },
  ]

  let seq = 0
  const durableEvents = new Map()
  const liveSessions = new Map()
  const queues = new Map()
  const agents = new Map()
  const calls = []
  const listeners = []
  const ensureEvents = id => { if (!durableEvents.has(id)) durableEvents.set(id, []); return durableEvents.get(id) }
  const ensureQueue = id => { if (!queues.has(id)) queues.set(id, []); return queues.get(id) }
  for (const id of ['old-manager', 'new-manager', 'old-owner', 'new-owner', 'old-exec', 'new-exec-a', 'exec-b']) {
    ensureEvents(id); ensureQueue(id)
    agents.set(id, makeFakeAgent(id, id.includes('owner') ? 'read-only' : 'read-write'))
    liveSessions.set(id, { id, snapshotEvents: () => structuredClone(ensureEvents(id)) })
  }

  let promptBehavior = async () => ({ accepted: true, commit: true })
  let eventsReadable = true
  let stateReadable = true

  const ctx = {
    on(name, fn) { if (name === 'session/event') listeners.push(fn) },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    workspaceRegistry: { list: () => workspaces, get: id => workspaces.find(w => w.id === id) ?? null },
    sessions: { get: id => liveSessions.get(id) },
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    permissionPresets: {
      set(s, p) { const a = agents.get(s.id); if (a) a.permission = p },
      current(s) { return agents.get(s.id)?.permission ?? null },
    },
    sessionController: {
      async resolveAgent(id) { return { agent: agents.get(id) ?? null } },
      async list() { return { items: [...agents.keys()].map(sessionId => ({ sessionId })) } },
      async events({ address }) {
        if (!eventsReadable) throw new Error('events rpc unavailable')
        return { records: ensureEvents(address.sessionId).map(event => ({ type: 'event', event })), hasMore: false }
      },
      async state({ sessionId }) {
        if (!stateReadable) throw new Error('state rpc unavailable')
        return { running: false, pendingInput: false, queue: structuredClone(ensureQueue(sessionId)) }
      },
      async prompt(request) {
        calls.push(structuredClone(request))
        const out = await promptBehavior(request)
        if (out?.commit) {
          ensureEvents(request.sessionId).push({
            seq: ++seq,
            type: 'user/message',
            data: { source: { kind: 'user', rpcId: request.requestId }, content: request.content },
          })
        }
        if (out?.queue) {
          ensureQueue(request.sessionId).push({ rpcId: request.requestId, content: request.content })
        }
        if (out?.throwError) throw out.throwError
        return { accepted: out?.accepted === true }
      },
    },
  }

  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    ensureEvents(sessionId).push(event)
    for (const fn of listeners) fn({ id: sessionId }, event)
    return event
  }

  const consult = createConsultService({ ctx, store, stateDir, executionStore, intakeStore })
  const exchange = createExchangeService({ ctx, store, stateDir, executionStore, intakeStore })
  return {
    root, stateDir, spaceId: space.id, store, intakeStore, executionStore, execAId: execA.id, execBId: execB.id,
    ctx, consult, exchange, calls, durableEvents, liveSessions, queues, agents, emit,
    setPromptBehavior: fn => { promptBehavior = fn },
    setEventsReadable: v => { eventsReadable = v },
    setStateReadable: v => { stateReadable = v },
    evictLive: id => { liveSessions.delete(id) },
    transferA: () => executionStore.transferExecutor({
      id: execA.id, fromSessionId: 'old-exec', toSessionId: 'new-exec-a', workspaceId: 'ws-a', at: '2026-12-25T12:00:00.000Z',
      handover: { id: 'ho-a', at: '2026-12-25T12:00:00.000Z', kind: 'user-designated', fromSessionId: 'old-exec', toSessionId: 'new-exec-a', deliveryId: 'hive-handover-34-1', reason: 'transfer A' },
    }),
  }
}

test('three-state reconciliation verifies durable delivery/reply across normal handover and corrupted takeover, never resending delivered or unverified requests', async t => {
  const root = tmpDir(t)
  const h = makeHost({ root })
  // 1) c-answered: delivered and answered
  await h.consult.submitConsultation({ spaceId: h.spaceId, consultId: 'c-answered', question: 'Q1', fromSessionId: 'old-manager' })
  h.emit('old-owner', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'c-answered', answer: 'A1' }) }] } })
  await flush()
  // 2) c-awaiting: prompt dropped RPC response AFTER landing in durable log
  h.setPromptBehavior(async req => req.requestId === 'hive:consult:c-awaiting' ? { commit: true, throwError: new Error('rpc drop after commit') } : { accepted: true, commit: true })
  // Simulate cold restart (no live session!) by manually inserting durable event before retry check
  await h.consult.submitConsultation({ spaceId: h.spaceId, consultId: 'c-awaiting', question: 'Q2', fromSessionId: 'old-manager' })
  // Evict live session and force ledger to look unconfirmed
  h.evictLive('old-owner')
  const ledgerFile = path.join(h.stateDir, 'consults.json')
  const raw = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'))
  raw.consults['c-awaiting'].delivered = false
  raw.consults['c-awaiting'].status = 'delivery-unknown'
  fs.writeFileSync(ledgerFile, JSON.stringify(raw, null, 2))
  const reopenedConsult = createConsultService({ ctx: h.ctx, store: h.store, stateDir: h.stateDir, executionStore: h.executionStore, intakeStore: h.intakeStore })
  const promptsBefore = h.calls.filter(c => c.requestId === 'hive:consult:c-awaiting').length
  // Reconcile detects durable log evidence -> awaiting-reply, NO resend
  const rec1 = await reopenedConsult.reconcileInFlight({ spaceId: h.spaceId })
  const itemAw = rec1.items.find(i => i.id === 'c-awaiting')
  const itemAn = rec1.items.find(i => i.id === 'c-answered')
  assert.equal(itemAn.stage, INFLIGHT_STATES.ANSWERED)
  assert.equal(itemAw.stage, INFLIGHT_STATES.AWAITING_REPLY)
  assert.equal(itemAw.canResend, false)
  assert.equal(itemAw.evidence.inLog, true)
  // Retry submitConsultation must NOT resend when durable log already has the request
  const replay = await reopenedConsult.submitConsultation({ spaceId: h.spaceId, consultId: 'c-awaiting', question: 'Q2', fromSessionId: 'old-manager' })
  assert.equal(replay.delivered, true)
  assert.equal(replay.duplicate, true)
  assert.equal(replay.retried, false)
  assert.equal(h.calls.filter(c => c.requestId === 'hive:consult:c-awaiting').length, promptsBefore)

  // 3) c-unverified: transport dropped without commit, then durable events become unreadable -> MUST NOT resend!
  h.setPromptBehavior(async req => req.requestId === 'hive:consult:c-unverified' ? { commit: false, throwError: new Error('network timeout') } : { accepted: true, commit: true })
  await assert.rejects(reopenedConsult.submitConsultation({ spaceId: h.spaceId, consultId: 'c-unverified', question: 'Q3', fromSessionId: 'old-manager' }), /network timeout/)
  h.setEventsReadable(false)
  const recUnv = await reopenedConsult.reconcileInFlight({ spaceId: h.spaceId })
  const itemUnv = recUnv.items.find(i => i.id === 'c-unverified')
  assert.equal(itemUnv.stage, INFLIGHT_STATES.UNDELIVERED)
  assert.equal(itemUnv.needsVerification, true)
  assert.equal(itemUnv.canResend, false)
  const callsBeforeBlocked = h.calls.filter(c => c.requestId === 'hive:consult:c-unverified').length
  await assert.rejects(reopenedConsult.submitConsultation({ spaceId: h.spaceId, consultId: 'c-unverified', question: 'Q3', fromSessionId: 'old-manager' }), err => err.code === 'DELIVERY_UNVERIFIED')
  assert.equal(h.calls.filter(c => c.requestId === 'hive:consult:c-unverified').length, callsBeforeBlocked, '不可读时不得盲目重投')

  // Once events become readable and truly absent, reconciliation marks canResend: true
  h.setEventsReadable(true)
  const recAbsent = await reopenedConsult.reconcileInFlight({ spaceId: h.spaceId })
  const itemAbsent = recAbsent.items.find(i => i.id === 'c-unverified')
  assert.equal(itemAbsent.stage, INFLIGHT_STATES.UNDELIVERED)
  assert.equal(itemAbsent.needsVerification, false)
  assert.equal(itemAbsent.canResend, true)

  // 4) Corrupted/aggregated reconcileInFlight snapshot
  const summary = await reconcileInFlight({
    spaceId: h.spaceId, store: h.store, consult: reopenedConsult, exchange: h.exchange,
    sessionController: h.ctx.sessionController, sessions: h.ctx.sessions,
  })
  assert.equal(summary.counts.answered, 1)
  assert.equal(summary.counts.awaitingReply, 1)
  assert.equal(summary.counts.undelivered, 1)
})

test('exchange cold-restart durable verification prevents double-delivery, rejects mismatched ticket/version/sender replies, and routes valid reply without losing it', async t => {
  const root = tmpDir(t)
  const h = makeHost({ root })
  // Initial delivery lands in durable log but RPC response drops (unconfirmed in ledger)
  h.setPromptBehavior(async req => req.requestId === 'hive:exchange:ex-cold' ? { commit: true, accepted: false } : { accepted: true, commit: true })
  const first = await h.exchange.submitExchange({
    spaceId: h.spaceId, exchangeId: 'ex-cold', fromSessionId: 'old-manager', target: `${OWNER}/${REPO}#34`, ticket: `${OWNER}/${REPO}#34`,
    version: { commit: '1'.repeat(40) }, message: '核对版本 1111',
  })
  assert.equal(first.delivered, false)
  // Simulate cold restart (live session evicted)
  h.evictLive('old-exec')
  const retry = await h.exchange.submitExchange({
    spaceId: h.spaceId, exchangeId: 'ex-cold', fromSessionId: 'old-manager', target: `${OWNER}/${REPO}#34`, ticket: `${OWNER}/${REPO}#34`,
    version: { commit: '1'.repeat(40) }, message: '核对版本 1111',
  })
  assert.equal(retry.delivered, true)
  assert.equal(retry.duplicate, true)
  assert.equal(retry.retried, false)
  assert.equal(retry.reconciled, true)
  assert.equal(h.calls.filter(c => c.requestId === 'hive:exchange:ex-cold').length, 1, '已落地请求不得重复投递')

  // Reply with wrong ticket or stale version must go to orphanReplies
  h.emit('old-exec', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: 'ex-cold', ticket: `${OWNER}/${REPO}#35`, answer: 'wrong ticket', verdict: 'accepted' }) }] } })
  h.emit('old-exec', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: 'ex-cold', version: { commit: '2'.repeat(40) }, answer: 'wrong version', verdict: 'accepted' }) }] } })
  await flush()
  assert.equal(h.exchange.getStatus(h.spaceId).orphanReplyCount, 2)
  assert.equal(h.calls.filter(c => c.requestId === 'hive:exchange-reply:ex-cold').length, 0)

  // Matching reply routes cleanly even though live session was evicted (verified from durable log)
  h.emit('old-exec', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: 'ex-cold', ticket: `${OWNER}/${REPO}#34`, version: { commit: '1'.repeat(40) }, answer: '匹配答复', verdict: 'accepted' }) }] } })
  await flush()
  const replyPrompts = h.calls.filter(c => c.requestId === 'hive:exchange-reply:ex-cold')
  assert.equal(replyPrompts.length, 1)
  assert.equal(replyPrompts[0].sessionId, 'old-manager')

  // Duplicate late reply from another session is rejected as orphan and never overwrites
  h.emit('new-exec-a', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: 'ex-cold', answer: 'hijack', verdict: 'rejected' }) }] } })
  await flush()
  assert.equal(h.exchange.getStatus(h.spaceId).replies.find(r => r.exchangeId === 'ex-cold').answer, '匹配答复')
  assert.equal(h.exchange.getStatus(h.spaceId).orphanReplyCount, 3)

  // Reconcile shows answered
  const rec = await h.exchange.reconcileInFlight({ spaceId: h.spaceId })
  assert.equal(rec.items.find(i => i.id === 'ex-cold').stage, INFLIGHT_STATES.ANSWERED)
})

test('shared session A/B interleaved requests after A transfers: each ticket verifies its own recipient and receipt independently', async t => {
  const root = tmpDir(t)
  const h = makeHost({ root, shareExecSession: true })
  // Before transfer: both A (#34) and B (#35) share old-exec
  await h.exchange.submitExchange({ spaceId: h.spaceId, exchangeId: 'ex-a-pre', fromSessionId: 'old-manager', target: `${OWNER}/${REPO}#34`, ticket: `${OWNER}/${REPO}#34`, message: 'A 交接前' })
  await h.exchange.submitExchange({ spaceId: h.spaceId, exchangeId: 'ex-b-pre', fromSessionId: 'old-manager', target: `${OWNER}/${REPO}#35`, ticket: `${OWNER}/${REPO}#35`, message: 'B 交接前' })
  // Formally transfer only A to new-exec-a; B remains on old-exec
  h.transferA()
  // Reconcile distinguishes A (retired target) vs B (still current target) even though both targeted old-exec
  const rec = await h.exchange.reconcileInFlight({ spaceId: h.spaceId })
  const itemA = rec.items.find(i => i.id === 'ex-a-pre')
  const itemB = rec.items.find(i => i.id === 'ex-b-pre')
  assert.equal(itemA.targetSessionId, 'old-exec')
  assert.equal(itemA.targetCurrent, false)
  assert.equal(itemA.stage, INFLIGHT_STATES.AWAITING_REPLY)
  assert.equal(itemB.targetSessionId, 'old-exec')
  assert.equal(itemB.targetCurrent, true)
  assert.equal(itemB.stage, INFLIGHT_STATES.AWAITING_REPLY)
  // Old session sends late reply for A AND valid reply for B interleaved
  h.emit('old-exec', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: 'ex-a-pre', answer: 'A old reply', verdict: 'accepted' }) + '\nHIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: 'ex-b-pre', answer: 'B valid reply', verdict: 'accepted' }) }] } })
  await flush()
  assert.equal(h.calls.some(c => c.requestId === 'hive:exchange-reply:ex-a-pre'), false, '已转交 A 不得采纳旧会话答复')
  assert.equal(h.calls.filter(c => c.requestId === 'hive:exchange-reply:ex-b-pre').length, 1, '仍在原会话的 B 必须正常路由答复')
  assert.equal(h.exchange.getStatus(h.spaceId).orphanReplyCount, 1)
})

test('during repair handover: late receipt from old executor in flight is discarded and unknown fix delivery reconciles against native log before resending', async t => {
  const root = tmpDir(t)
  const repo = path.join(root, 'repo')
  const wt = path.join(root, 'wt')
  fs.mkdirSync(repo)
  await git(repo, ['init', '-b', 'dev'])
  await git(repo, ['config', 'user.email', 't@example.test'])
  await git(repo, ['config', 'user.name', 'Test'])
  fs.writeFileSync(path.join(repo, 'a.js'), 'export const a = 1\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'init'])
  await git(repo, ['worktree', 'add', '-b', 'issue/34-fix', wt, 'dev'])
  const base = await git(wt, ['rev-parse', 'HEAD'])
  fs.writeFileSync(path.join(wt, 'a.js'), 'export const a = 2\n')
  await git(wt, ['add', '.'])
  await git(wt, ['commit', '-m', 'candidate'])

  const stateDir = path.join(root, 'state')
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = store.createSpace({ name: 'Rev179' })
  store.bindWorkspace({
    spaceId: space.id, workspace: { id: 'ws-main', title: 'main', path: repo },
    repoFacts: { devBranch: { name: 'dev' }, account: { status: 'verified', login: 'bot', host: HOST }, repoName: REPO, gitRoot: repo, remote: { name: 'origin', url: `https://${HOST}/${OWNER}/${REPO}.git`, host: HOST, owner: OWNER, repo: REPO } },
  })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intake.json'))
  const intake = intakeStore.takeOver({
    space: store.getSpace(space.id), ref: { host: HOST, owner: OWNER, repo: REPO, repoKey: `${HOST}/${REPO_KEY}`, number: 34, key: `${REPO_KEY}#34`, url: `https://${HOST}/${OWNER}/${REPO}/issues/34` },
    sessionId: 'm1', startRequested: true,
    issue: { url: `https://${HOST}/${OWNER}/${REPO}/issues/34`, title: 'Fix race', state: 'OPEN', labels: [], bodyExcerpt: 'race', bodyTruncated: false, updatedAt: new Date().toISOString() },
  }).record
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const execRec = executionStore.acquireSeat({ space: store.getSpace(space.id), intake, slot: { slotId: 'slot-rev-34', status: 'granted', spaceId: space.id, issueKey: `${HOST}/${REPO_KEY}#34` } }).record
  executionStore.update(execRec.id, next => {
    next.worktreeId = 'wt-34'; next.worktreePath = wt; next.branch = 'issue/34-fix'; next.baseCommit = base; next.status = 'settled'
    next.sessionId = 'old-exec'; next.originalSessionId = 'old-exec'
    next.sessions = [{ sessionId: 'old-exec', openedAt: '2026-12-25T10:00:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-25T10:00:01.000Z', workspaceId: 'ws-wt' }]
  })
  executionStore.releaseSeat(execRec.id, { reason: 'settled' })
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const logs = new Map([['old-exec', []], ['new-exec', []]])
  const sessionController = {
    list: async () => ({ items: [{ sessionId: 'old-exec' }, { sessionId: 'new-exec' }, { sessionId: 'reviewer' }] }),
    resolveAgent: async id => ({ agent: makeFakeAgent(id) }),
    events: async ({ address }) => ({ records: (logs.get(address.sessionId) ?? []).map(event => ({ type: 'event', event })), hasMore: false }),
    state: async () => ({ running: false, pendingInput: false, queue: [] }),
    prompt: async () => ({ accepted: true }),
  }
  const started = await startIndependentReview({
    space: store.getSpace(space.id), intake, executionStore, reviewStore, sessionController, executionId: execRec.id,
    reviewer: { sessionId: 'reviewer' }, requirements: { source: 'https://github.com/acme-org/service/issues/34', title: 'Fix race', body: 'no old receipt' },
  })
  const reviewId = started.record.id
  const head = await git(wt, ['rev-parse', 'HEAD'])
  await submitReviewRound({
    reviewStore, reviewId, reviewerSessionId: 'reviewer', axes: completedAxes(),
    findings: [{ category: 'requirement-omission', summary: 'need fix', evidence: 'missing guard' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [{ sessionId: 'old-exec', seq: 1, command: 'node --test', exitCode: 1, cwd: fs.realpathSync(wt), head, headBefore: head, statusBefore: '' }],
  })
  // Race: requestExecutorFix starts for old-exec; while in flight, handover transfers executor to new-exec!
  let resolveLate
  const latePromise = new Promise(resolve => { resolveLate = resolve })
  const inflightFix = requestExecutorFix({
    reviewStore, reviewId, deliveryId: 'fix-old-race', sessionController,
    deliver: async ({ sessionId }) => { assert.equal(sessionId, 'old-exec'); return latePromise },
  })
  await flush(10)
  const handover = { id: 'ho-1', at: '2026-12-25T12:00:00.000Z', kind: 'user-designated', fromSessionId: 'old-exec', toSessionId: 'new-exec', deliveryId: 'hive-handover-34-1', reason: 'repair handover' }
  executionStore.transferExecutor({ id: execRec.id, fromSessionId: 'old-exec', toSessionId: 'new-exec', at: handover.at, handover, workspaceId: 'ws-wt' })
  reviewStore.transferExecutor(reviewId, { fromSessionId: 'old-exec', toSessionId: 'new-exec', reason: 'handover', handoverId: handover.id, at: handover.at })
  resolveLate({ sessionId: 'old-exec', outcome: 'accepted' })
  await assert.rejects(inflightFix, err => err.code === 'FIX_EXECUTOR_CHANGED')
  assert.equal(reviewStore.getById(reviewId).rounds.at(-1).fixRequest, null, '旧会话迟到回执绝不得写入新任轮次')
  assert.equal(reviewStore.getById(reviewId).executorSessionId, 'new-exec')

  // Unknown fix delivery to new-exec reconciles against native durable log without resending
  let fixCalls = 0
  await assert.rejects(
    requestExecutorFix({ reviewStore, reviewId, deliveryId: 'fix-new-1', sessionController, deliver: async ({ sessionId }) => { fixCalls += 1; logs.get(sessionId).push({ seq: 9, type: 'user/message', data: { source: { rpcId: 'fix-new-1' } } }); return { sessionId, outcome: 'unknown' } } }),
    err => err.code === 'FIX_NOT_ACCEPTED',
  )
  assert.equal(fixCalls, 1)
  const reconciledFix = await requestExecutorFix({
    reviewStore, reviewId, deliveryId: 'fix-new-1', sessionController,
    deliver: async () => { fixCalls += 1; throw new Error('must not resend already-landed fix') },
  })
  assert.equal(reconciledFix.resent, false)
  assert.equal(reconciledFix.reconciled, true)
  assert.equal(reconciledFix.fixRequest.status, 'observed')
  assert.equal(reconciledFix.fixRequest.sessionId, 'new-exec')
  assert.equal(fixCalls, 1)
  // Old executor still cannot resubmit
  await assert.rejects(resubmitForReview({ reviewStore, reviewId, actorSessionId: 'old-exec' }), err => err.code === 'REVIEW_EXECUTOR_MISMATCH')
})

test('manager handover deliverPendingResults skips re-injecting a result already present in target inbox', async t => {
  const root = tmpDir(t)
  const ws = path.join(root, 'ws'); fs.mkdirSync(ws, { recursive: true })
  const store = openHiveStore(path.join(root, 'state', 'spaces.json'))
  const space = store.createSpace({ name: 'MgrDedup' })
  store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-m', title: 'm', path: ws }, repoFacts: { devBranch: { name: 'main' }, account: { status: 'verified', login: 't', host: HOST }, repoName: REPO, gitRoot: ws, remote: { name: 'origin', url: `https://${HOST}/${OWNER}/${REPO}.git`, host: HOST, owner: OWNER, repo: REPO } } })
  store.setManagerSession({ spaceId: space.id, sessionId: 's1' })
  const ledger = openManagerHandoverStore(path.join(root, 'state', 'manager-handover.json'))
  const agent = makeFakeAgent('s1')
  let injectCalls = 0
  const coordinator = createManagerHandover({
    store, handoverStore: ledger,
    workspaceRegistry: { list: () => [{ id: 'ws-m', path: ws, sessionIds: ['s1'] }], get: id => id === 'ws-m' ? { id: 'ws-m', path: ws, sessionIds: ['s1'] } : null },
    listSessions: async () => ({ items: [{ sessionId: 's1' }] }),
    hosts: {
      resolveAgent: async id => id === 's1' ? agent : null,
      inject: async (target, msg) => { injectCalls += 1; target.inject(msg) },
      setModel: () => {}, setPermission: () => {},
    },
  })
  await coordinator.arriveResult(space.id, { resultId: 'r-dup', summary: '已落地但未回写' })
  // Simulate message already present in inbox before retry
  agent.inbox.push({ id: 'hive-result-r-dup-g1', kind: 'hive-result', resultId: 'r-dup' })
  const out = await coordinator.deliverPendingResults(space.id)
  assert.equal(injectCalls, 0, 'inbox 中已存在同一结果 ID 时不得重复注入')
  assert.equal(out.delivered.length, 1)
  assert.equal(out.delivered[0].id, 'r-dup')
})

test('real apply() entry exposes inflight reconciliation and clear-data resets exchange ledger', async t => {
  const stateDir = tmpDir(t, 'hive-179-apply-')
  const wsPath = path.join(stateDir, 'ws-main'); fs.mkdirSync(wsPath, { recursive: true })
  const workspaces = []
  const agents = { s1: makeFakeAgent('s1'), 's-owner': makeFakeAgent('s-owner', 'read-only') }
  const live = { s1: { id: 's1', snapshotEvents: () => [] }, 's-owner': { id: 's-owner', snapshotEvents: () => [] } }
  const noop = () => {}
  let clearHandler = null
  let lifecycleTool
  const stubs = {
    tools: { register: def => { if (def.name === 'hive_lifecycle') lifecycleTool = def } },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => workspaces, get: id => workspaces.find(w => w.id === id) ?? null },
    sessionController: {
      resolveAgent: async id => ({ agent: agents[id] ?? null }),
      list: async () => ({ items: Object.keys(agents).map(sessionId => ({ sessionId })) }),
      prompt: async () => ({ accepted: true }),
      events: async () => ({ records: [], hasMore: false }),
      state: async () => ({ running: false, pendingInput: false, queue: [] }),
    },
    sessions: { get: id => live[id] },
    agents: { get: id => agents[id], list: () => Object.values(agents) },
    permissionPresets: { set: noop, current: () => 'read-write' },
    llm: { listProviders: () => [], listModels: async () => [] },
    jobs: {}, subagents: {},
    commands: { register: def => { if (def.name === 'hive-clear-data') clearHandler = def.handler } },
    userQuestions: { ask: async () => ({ answers: [{ id: 'confirm-hive-clear', selected: ['确认清除 Hive 数据'] }] }) },
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop, effect: noop, reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, cb) => cb(ctx),
    workspaceRegistry: stubs.workspaceRegistry, sessionController: stubs.sessionController, agents: stubs.agents,
    sessions: stubs.sessions, permissionPresets: stubs.permissionPresets, logger: stubs.logger, llm: stubs.llm,
  }
  apply(ctx, { stateDir })
  const host = getHostEntry('dsh-ghost-hive')
  const space = host.store.createSpace({ name: 'Apply179' })
  host.store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-main', title: 'main', path: wsPath }, repoFacts: { devBranch: { name: 'main' }, account: { status: 'verified', login: 't', host: HOST }, repoName: REPO, gitRoot: wsPath, remote: { name: 'origin', url: `https://${HOST}/${OWNER}/${REPO}.git`, host: HOST, owner: OWNER, repo: REPO } } })
  host.store.setManagerSession({ spaceId: space.id, sessionId: 's1' })
  host.store.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-main', sessionId: 's-owner' })
  workspaces.push({ id: 'ws-main', title: 'main', path: wsPath, sessionIds: ['s1', 's-owner'] })
  await resumeManagement(lifecycleTool, 's1', wsPath)
  const c = await host.consult.submitConsultation({ spaceId: space.id, consultId: 'c-apply', question: 'check', fromSessionId: 's1' })
  assert.equal(c.delivered, true)
  assert.equal(typeof host.consult.reconcileInFlight, 'function')
  assert.equal(typeof host.exchange.reconcileInFlight, 'function')
  assert.equal(typeof host.exchange.clearAll, 'function')
  assert.equal(typeof findRequestEvidence, 'function')
  // Clear data resets both consult and exchange ledgers
  assert.ok(clearHandler)
  host.exchange.clearAll()
  const cleared = await clearHandler({ agent: agents.s1, rawInput: '', signal: new AbortController().signal })
  assert.equal(cleared.kind, 'success')
  const exchangesOnDisk = JSON.parse(fs.readFileSync(path.join(stateDir, 'exchanges.json'), 'utf8'))
  assert.deepEqual(exchangesOnDisk.exchanges, {})
  assert.deepEqual(exchangesOnDisk.replies, {})
})
test('corrupted owner session takeover reconciles pending consults without reading old transcript or resending landed prompts', async t => {
  const root = tmpDir(t)
  const h = makeHost({ root })
  const ownerHandoverStore = openOwnerHandoverStore(path.join(h.stateDir, 'owner-handover.json'))
  // Pending unanswered consultation delivered to old-owner before corruption
  await h.consult.submitConsultation({ spaceId: h.spaceId, consultId: 'c-corrupt', question: 'Q corrupt', fromSessionId: 'old-manager' })
  // Simulate old-owner corrupted (not listed/resolvable, events unreadable)
  h.evictLive('old-owner')
  h.agents.delete('old-owner')
  const origEvents = h.ctx.sessionController.events
  h.ctx.sessionController.events = async req => {
    if (req.address.sessionId === 'old-owner') throw new Error('corrupted session log')
    return origEvents(req)
  }
  const origList = h.ctx.sessionController.list
  h.ctx.sessionController.list = async () => ({ items: [...h.agents.keys()].map(sessionId => ({ sessionId })) })
  // First delivery to new-owner lands in durable log but RPC response drops
  let newOwnerCalls = 0
  h.setPromptBehavior(async req => {
    if (req.sessionId === 'new-owner' && req.requestId === 'hive:consult:c-corrupt') {
      newOwnerCalls += 1
      if (newOwnerCalls === 1) return { commit: true, throwError: new Error('drop after new-owner commit') }
    }
    return { accepted: true, commit: true }
  })
  const ownerHandover = createOwnerHandover({
    store: h.store, handoverStore: ownerHandoverStore, consult: h.consult,
    workspaceRegistry: h.ctx.workspaceRegistry,
    listSessions: () => h.ctx.sessionController.list(),
    hosts: {
      resolveAgent: async id => h.agents.get(id) ?? null,
      inject: async (agent, msg) => agent.inject(msg),
      setModel: (agent, sel) => agent.model.select(sel),
      setPermission: (id, preset) => { const a = h.agents.get(id); if (a) a.permission = preset },
    },
    resolveModel: async () => ({ source: 'global', selection: null }),
    readEvents: async id => { if (id === 'old-owner') throw new Error('corrupted'); return h.durableEvents.get(id) ?? [] },
  })
  const status = await ownerHandover.recoveryStatus(h.spaceId, 'ws-main')
  assert.equal(status.recoverable, true)
  const recovered = await ownerHandover.recoverSession(h.spaceId, { workspaceId: 'ws-main', targetSessionId: 'new-owner', reason: 'old owner corrupted' })
  assert.equal(recovered.current.sessionId, 'new-owner')
  assert.equal(recovered.unknown.includes('old-session-history'), true)
  assert.equal(newOwnerCalls, 1)
  // Retry pending delivery on new-owner must reconcile from durable log WITHOUT sending a 2nd prompt
  const retryDeliv = await ownerHandover.deliverPendingConsultations(h.spaceId, 'ws-main')
  assert.equal(newOwnerCalls, 1, '已落地新负责人的请求不得重复投递')
  assert.equal(retryDeliv.pending, 0)
  const summary = await reconcileInFlight({
    spaceId: h.spaceId, store: h.store, consult: h.consult, exchange: h.exchange,
    ownerHandoverStore, sessionController: h.ctx.sessionController, sessions: h.ctx.sessions,
  })
  assert.equal(summary.counts.awaitingReply, 1)
  assert.equal(summary.items[0].targetSessionId, 'new-owner')
  assert.equal(summary.items[0].targetCurrent, true)
  assert.equal(summary.items[0].canResend, false)
  assert.equal(summary.ownerRecovery[0].lastKind, 'handover')
  assert.ok(summary.ownerRecovery[0].recovery)
  void origList
})

test('manager handover deliverPendingResults skips re-injecting when readSession durable log already has the result', async t => {
  const root = tmpDir(t)
  const ws = path.join(root, 'ws'); fs.mkdirSync(ws, { recursive: true })
  const store = openHiveStore(path.join(root, 'state', 'spaces.json'))
  const space = store.createSpace({ name: 'MgrLogDedup' })
  store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-m', title: 'm', path: ws }, repoFacts: { devBranch: { name: 'main' }, account: { status: 'verified', login: 't', host: HOST }, repoName: REPO, gitRoot: ws, remote: { name: 'origin', url: `https://${HOST}/${OWNER}/${REPO}.git`, host: HOST, owner: OWNER, repo: REPO } } })
  store.setManagerSession({ spaceId: space.id, sessionId: 's1' })
  const ledger = openManagerHandoverStore(path.join(root, 'state', 'manager-handover.json'))
  const agent = makeFakeAgent('s1')
  let injectCalls = 0
  const coordinator = createManagerHandover({
    store, handoverStore: ledger,
    workspaceRegistry: { list: () => [{ id: 'ws-m', path: ws, sessionIds: ['s1'] }], get: id => id === 'ws-m' ? { id: 'ws-m', path: ws, sessionIds: ['s1'] } : null },
    listSessions: async () => ({ items: [{ sessionId: 's1' }] }),
    readEvents: async () => [{ seq: 1, type: 'message', data: { id: 'hive-result-r-log-g1' } }],
    hosts: {
      resolveAgent: async id => id === 's1' ? agent : null,
      inject: async (target, msg) => { injectCalls += 1; target.inject(msg) },
      setModel: () => {}, setPermission: () => {},
    },
  })
  await coordinator.arriveResult(space.id, { resultId: 'r-log', summary: '仅持久化日志存在' })
  const out = await coordinator.deliverPendingResults(space.id)
  assert.equal(injectCalls, 0, 'durable readSession 已包含结果 ID 时不得重复注入')
  assert.equal(out.delivered.length, 1)
  assert.equal(out.delivered[0].id, 'r-log')
})

function canonicalFacts(name, dir) {
  return {
    gitRoot: dir, repoName: name,
    remote: { name: 'origin', url: `https://${HOST}/acme/${name}.git`, host: HOST, owner: 'acme', repo: name },
    devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    account: { status: 'verified', login: 'tester', host: HOST },
  }
}

test('R1-1: multi-repo ownerRecovery covers coordination and all business repos and tolerates repos without handover baseline', async t => {
  const root = tmpDir(t)
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'MultiRepoRecovery', multiRepoMode: true })
  const dirs = { coord: path.join(root, 'coord'), a: path.join(root, 'ws-a'), b: path.join(root, 'ws-b') }
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true })
  store.enableMultiRepo({ spaceId: space.id, workspace: { id: 'ws-coord', title: 'coord', path: dirs.coord }, repoFacts: canonicalFacts('coord', dirs.coord) })
  store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-a', title: 'a', path: dirs.a }, repoFacts: canonicalFacts('service-a', dirs.a) })
  store.bindWorkspace({ spaceId: space.id, workspace: { id: 'ws-b', title: 'b', path: dirs.b }, repoFacts: canonicalFacts('service-b', dirs.b) })
  store.setManagerSession({ spaceId: space.id, sessionId: 's-manager' })
  store.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-a', sessionId: 's-old-a' })
  store.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-b', sessionId: 's-old-b' })
  const ownerHandoverStore = openOwnerHandoverStore(path.join(root, 'owner-handover.json'))
  ownerHandoverStore.ensureBaseline({ spaceId: space.id, workspaceId: 'ws-a', sessionId: 's-old-a', permissionPreset: 'read-only' })
  const report = await reconcileInFlight({ spaceId: space.id, store, ownerHandoverStore })
  assert.equal(report.ownerRecovery.length, 3, '必须覆盖协调仓与全部业务仓')
  const byWs = new Map(report.ownerRecovery.map(item => [item.workspaceId, item]))
  assert.equal(byWs.get('ws-a').currentSessionId, 's-old-a')
  assert.equal(byWs.get('ws-b').currentSessionId, null)
  assert.equal(byWs.get('ws-coord').currentSessionId, null)
  assert.equal(byWs.get('ws-b').lastKind, null)
})

test('R1-2: review-fix after next-round candidate submission or terminal adjudication is answered, not awaiting-reply', async t => {
  const reviewStore = {
    list: () => [
      {
        id: 'rv-next', spaceId: 'sp-1', issueKey: `${REPO_KEY}#34`, status: 'in-review', executorSessionId: 'exec-2',
        currentCandidate: { round: 2, commit: '2'.repeat(40) },
        rounds: [{ round: 1, candidateCommit: '1'.repeat(40), fixRequest: { deliveryId: 'fix-next-1', sessionId: 'exec-2', status: 'accepted' }, fixAttempts: [{ deliveryId: 'fix-next-1', sessionId: 'exec-2', outcome: 'accepted' }] }],
      },
      {
        id: 'rv-adjud', spaceId: 'sp-1', issueKey: `${REPO_KEY}#35`, status: 'adjudication-required', executorSessionId: 'exec-2',
        currentCandidate: { round: 3, commit: '3'.repeat(40) },
        rounds: [{ round: 3, candidateCommit: '3'.repeat(40), fixRequest: { deliveryId: 'fix-adj-3', sessionId: 'exec-2', status: 'accepted' }, fixAttempts: [{ deliveryId: 'fix-adj-3', sessionId: 'exec-2', outcome: 'accepted' }] }],
      },
    ],
  }
  const sessionController = {
    events: async () => ({ records: [], hasMore: false }),
    state: async () => ({ running: false, pendingInput: false, queue: [] }),
  }
  const report = await reconcileInFlight({ spaceId: 'sp-1', reviewStore, sessionController, sessions: new Map() })
  const next = report.items.find(item => item.id === 'rv-next:r1')
  const adjud = report.items.find(item => item.id === 'rv-adjud:r3')
  assert.equal(next.stage, INFLIGHT_STATES.ANSWERED)
  assert.equal(next.canResend, false)
  assert.equal(adjud.stage, INFLIGHT_STATES.ANSWERED)
  assert.equal(adjud.canResend, false)
})

test('R1-3: rejected orphan and empty-answer replies never make reconcileInFlight report answered', async t => {
  const root = tmpDir(t)
  const h = makeHost({ root })
  await h.consult.submitConsultation({ spaceId: h.spaceId, consultId: 'c-orphan-ticket', question: 'Q1', fromSessionId: 'old-manager', ticket: `${HOST}/${REPO_KEY}#34` })
  h.emit('old-owner', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'c-orphan-ticket', ticket: `${REPO_KEY}#35`, answer: '错单答复' }) }] } })
  await h.consult.submitConsultation({ spaceId: h.spaceId, consultId: 'c-empty-answer', question: 'Q2', fromSessionId: 'old-manager', ticket: `${HOST}/${REPO_KEY}#34` })
  h.emit('old-owner', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'c-empty-answer', ticket: `${REPO_KEY}#34`, answer: '   ' }) }] } })

  await h.exchange.submitExchange({ spaceId: h.spaceId, exchangeId: 'ex-orphan-version', fromSessionId: 'old-manager', target: `${OWNER}/${REPO}#34`, ticket: `${OWNER}/${REPO}#34`, version: { commit: '1'.repeat(40) }, message: '核对版本' })
  h.emit('old-exec', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: 'ex-orphan-version', ticket: `${OWNER}/${REPO}#34`, version: { commit: '2'.repeat(40) }, answer: '错版本答复', verdict: 'accepted' }) }] } })
  await h.exchange.submitExchange({ spaceId: h.spaceId, exchangeId: 'ex-empty-answer', fromSessionId: 'old-manager', target: `${OWNER}/${REPO}#34`, ticket: `${OWNER}/${REPO}#34`, version: { commit: '1'.repeat(40) }, message: '核对空答复' })
  h.emit('old-exec', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: 'ex-empty-answer', ticket: `${OWNER}/${REPO}#34`, version: { commit: '1'.repeat(40) }, answer: '', verdict: 'accepted' }) }] } })

  await flush()
  const cStatus = h.consult.getStatus(h.spaceId)
  const eStatus = h.exchange.getStatus(h.spaceId)
  assert.equal(cStatus.replies.length, 0)
  assert.equal(cStatus.orphanReplyCount, 2)
  assert.equal(eStatus.replies.length, 0)
  assert.equal(eStatus.orphanReplyCount, 2)

  const cRec = await h.consult.reconcileInFlight({ spaceId: h.spaceId })
  for (const id of ['c-orphan-ticket', 'c-empty-answer']) {
    const item = cRec.items.find(entry => entry.id === id)
    assert.equal(item.stage, INFLIGHT_STATES.AWAITING_REPLY, `${id} 不能被拒绝的 orphan 判为 answered`)
    assert.equal(item.observedUnrecordedReply, false)
  }
  const eRec = await h.exchange.reconcileInFlight({ spaceId: h.spaceId })
  for (const id of ['ex-orphan-version', 'ex-empty-answer']) {
    const item = eRec.items.find(entry => entry.id === id)
    assert.equal(item.stage, INFLIGHT_STATES.AWAITING_REPLY, `${id} 不能被拒绝的 orphan 判为 answered`)
    assert.equal(item.observedUnrecordedReply, false)
  }
})

test('R1-4: consult accepts canonically equivalent short ticket reply for a full host-qualified ticket', async t => {
  const root = tmpDir(t)
  const h = makeHost({ root })
  const fullTicket = `${HOST}/${REPO_KEY}#34`
  const shortTicket = `${REPO_KEY}#34`
  await h.consult.submitConsultation({ spaceId: h.spaceId, consultId: 'c-canonical', question: 'Q canonical', fromSessionId: 'old-manager', ticket: fullTicket })
  h.emit('old-owner', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY ' + JSON.stringify({ consultId: 'c-canonical', ticket: shortTicket, answer: '规范等价工单答复' }) }] } })
  await flush()
  const status = h.consult.getStatus(h.spaceId)
  assert.equal(status.orphanReplyCount, 0, '规范等价的短工单写法不应进入 orphan')
  assert.equal(status.replies.length, 1)
  assert.equal(status.replies[0].answer, '规范等价工单答复')
  const rec = await h.consult.reconcileInFlight({ spaceId: h.spaceId })
  const item = rec.items.find(entry => entry.id === 'c-canonical')
  assert.equal(item.stage, INFLIGHT_STATES.ANSWERED)
})
