import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createSupervisionService } from '../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { createDiagnosisService } from '../plugin/dsh-ghost-hive/lib/diagnosis.js'
import { fingerprintOf } from '../plugin/dsh-ghost-hive/lib/resume-guidance.js'
import {
  FOLLOWUP_TRIGGER_REASON, openFollowupVerificationStore, planFollowupVerification,
  classifyFollowupVerification, followupEpisodeId,
} from '../plugin/dsh-ghost-hive/lib/supervision/followup.js'

const REPO = 'github.com/acme-org/service-followup'
const EXEC_SESSION = 'executor-7'
const SUPERVISOR_SESSION = 'supervisor-session-1'
const SUPERVISOR_SELECTION = { provider: 'magpie-responses', model: 'codex/gpt-6-luna' }
const SOL_SELECTION = { provider: 'sol-independent', model: 'sol-readonly-v1' }
const BODY = ['## 验收标准', '', '- [ ] 实现剩余验收项', '- [ ] 补交可核对的真实结果'].join('\n')
const clone = value => JSON.parse(JSON.stringify(value))

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-followup-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function gitWorktree(t) {
  const root = tempDir(t)
  const worktree = path.join(root, 'worktree-7')
  fs.mkdirSync(path.join(worktree, 'src'), { recursive: true })
  fs.writeFileSync(path.join(worktree, 'src/feature.js'), 'export function remaining() { return "NOT DELIVERED" }\n')
  const git = args => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(['init', '-q'])
  git(['add', 'src/feature.js'])
  git(['-c', 'user.name=Local Test', '-c', 'user.email=local@example.invalid', 'commit', '-q', '-m', 'isolated baseline'])
  return { root, worktree, head: git(['rev-parse', 'HEAD']) }
}

function buildFixture(t) {
  const g = gitWorktree(t)
  const fingerprint = fingerprintOf({ headCommit: g.head, checkedCount: 0 })
  const record = {
    id: 'execution-7', spaceId: 'space-1', repoKey: REPO, number: 7, issueKey: REPO + '#7', status: 'settled',
    seats: [{ id: 'seat-7', slotId: 'slot-7', status: 'released', acquiredAt: '2026-12-21T10:00:00.000Z', releasedAt: '2026-12-21T10:01:00.000Z' }],
    sessions: [{ sessionId: EXEC_SESSION, reason: 'initial', workspaceId: 'ws-exec-7' }],
    sessionId: EXEC_SESSION, originalSessionId: EXEC_SESSION, worktreePath: g.worktree, branch: 'issue/7', baseCommit: g.head,
    deliveries: [{ id: 'hive-recall-7-1', sessionId: EXEC_SESSION, status: 'observed', userSeq: 5, turn: 1, endSeq: 9, endKind: 'completed', acceptedAt: '2026-12-21T10:02:00.000Z', requestedAt: '2026-12-21T10:01:30.000Z' }],
    handoffRecall: {
      status: 'delivered', kind: 'omission', fingerprint, deliveryId: 'hive-recall-7-1', attempts: 1,
      requestedAt: '2026-12-21T10:01:10.000Z', deliveredAt: '2026-12-21T10:01:20.000Z',
      targetSessionId: EXEC_SESSION, roundKey: 'round-before:4', lastRoundId: 'round-before',
      headCommit: g.head, checkedCount: 0, remainingCount: 2,
    },
    compaction: { count: 0 }, tests: [],
  }
  const intake = {
    id: 'intake-7', spaceId: 'space-1', repoKey: REPO, number: 7, issueKey: REPO + '#7',
    title: '核对无收益重复后的监督处置', issueState: 'OPEN', bodyExcerpt: BODY, bodyTruncated: false,
  }
  const workspace = { id: 'ws-exec-7', path: g.worktree, sessionIds: [EXEC_SESSION] }
  const worktree = { repoKey: REPO, number: 7, path: g.worktree, branch: record.branch, baseCommit: record.baseCommit, initialization: { status: 'done' } }
  const events = [
    { seq: 5, type: 'user/message', data: { source: { rpcId: 'hive-recall-7-1' }, content: [{ type: 'text', text: '跟进已交付的遗漏' }] } },
    { seq: 6, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '下一步我会继续处理。' }] } } },
    { seq: 9, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]
  return { ...g, worktreePath: g.worktree, record, intake, workspace, worktree, events }
}

function createLocalHost(fx) {
  const workspaceList = [fx.workspace]
  const registry = { list: () => workspaceList, get: id => workspaceList.find(item => item.id === id) ?? null }
  const agents = new Map()
  const sessions = new Map()
  const calls = { create: [], selectModel: [], prompt: [], injected: [], permission: [] }
  let counter = 0
  const addSession = (id, extra = {}) => {
    const session = { id, events: [] }
    sessions.set(id, session)
    const agent = {
      id, session: { id, snapshotEvents: () => clone(session.events) }, status: 'idle',
      inject(message) {
        calls.injected.push({ sessionId: id, message: clone(message) })
        append(session, 'agent/inbox/spliced', { inserted: [clone(message)] })
      },
    }
    agents.set(id, agent)
    if (extra.workspace && !extra.workspace.sessionIds.includes(id)) extra.workspace.sessionIds.push(id)
  }
  const nextSeq = session => (session.events.at(-1)?.seq ?? 0) + 1
  const append = (session, type, data = {}) => { session.events.push({ seq: nextSeq(session), type, data }) }
  const sourceText = fs.readFileSync(path.join(fx.worktreePath, 'src/feature.js'), 'utf8')
  const emitRead = (session, callId) => {
    append(session, 'tool/call', { callId, name: 'read', arguments: { file_path: 'src/feature.js' } })
    append(session, 'tool/result', { callId, message: { toolCallId: callId, isError: false, content: [{ type: 'text', text: sourceText }] } })
  }
  const controller = {
    async create(request) {
      calls.create.push(clone(request))
      const workspace = workspaceList.find(item => item.id === request.workspaceId)
      if (!workspace) throw new Error('workspace missing')
      const id = 'sol-independent-session-' + (++counter)
      addSession(id, { workspace })
      return { sessionId: id }
    },
    async selectModel(request) { calls.selectModel.push(clone(request)); return { selected: { provider: request.provider, model: request.model } } },
    async state({ sessionId }) {
      if (!sessions.has(sessionId)) throw new Error('session not found')
      return { running: false, pendingInput: [], queue: [] }
    },
    async events({ address: { sessionId } }) {
      const session = sessions.get(sessionId)
      if (!session) throw new Error('session not found')
      return { records: clone(session.events).map(event => ({ type: 'event', event })), hasMore: false }
    },
    async prompt(request) {
      calls.prompt.push(clone(request))
      const session = sessions.get(request.sessionId)
      const text = request.content?.[0]?.text ?? ''
      append(session, 'agent/inbox/spliced', { inserted: [{ id: 'prompt-' + calls.prompt.length, role: 'user', content: request.content, source: { kind: 'user', rpcId: request.requestId } }] })
      if (text.includes('[HIVE-DIAGNOSIS]')) {
        append(session, 'turn/start')
        emitRead(session, 'sol-read-1')
        append(session, 'assistant/message', { message: { content: [{ type: 'text', text: 'DIAGNOSIS=solution\nCAUSE=反复跳过剩余验收且未登记真实等待。\nACTION=回到原工作树补齐剩余验收并提交可核对结果。\nEVIDENCE=read src/feature.js' }] } })
        append(session, 'turn/end', { reason: { kind: 'completed' } })
        return { accepted: true }
      }
      throw new Error('unexpected prompt')
    },
  }
  addSession(EXEC_SESSION)
  return {
    calls, agents, sessions, registry, controller,
    services: { sessionController: controller, agents, sessions: { get: id => sessions.get(id) ?? null }, permissionPresets: { set(session, preset) { calls.permission.push({ sessionId: session.id, preset }) } }, workspaceRegistry: registry },
  }
}

function createHarness(t, { agentFindings }) {
  const fx = buildFixture(t)
  const host = createLocalHost(fx)
  let record = clone(fx.record)
  const executionStore = {
    list: () => [clone(record)],
    getByIssue: () => clone(record),
    getById: () => clone(record),
    update: (id, mutate) => { const next = clone(record); mutate(next); record = next; return clone(record) },
  }
  const intakeStore = { listTakeovers: () => [clone(fx.intake)] }
  const reviewStore = { getLatestByIssue: () => null, list: () => [] }
  const spaces = { getSpace: id => id === 'space-1' ? { id: 'space-1', lifecycle: { state: 'active' } } : null, listSpaces: () => [] }
  const stateDir = path.join(fx.root, 'state')
  let nowMs = Date.parse('2026-12-21T12:00:00.000Z')
  const observeCalls = []
  let observerUnavailable = false
  const observer = {
    observe: async target => {
      observeCalls.push(clone(target))
      if (observerUnavailable) return { status: 'unavailable', reason: 'supervisor-turn-timeout', sessionId: SUPERVISOR_SESSION }
      return { status: 'deviation', rawVerdict: 'deviation', reason: null, sessionId: SUPERVISOR_SESSION, evidence: ['read src/feature.js'], findings: agentFindings, response: 'VERDICT=deviation\nEVIDENCE=read src/feature.js\nFINDING=' + agentFindings.join('\nFINDING=') }
    },
  }
  const diagnosis = createDiagnosisService({
    stateDir, intakeStore, executionStore, reviewStore, spaces, nativeServices: () => host.services,
    selection: SOL_SELECTION, timeoutMs: 5000, pollMs: 2, now: () => nowMs, isPaused: () => false,
  })
  const makeService = () => createSupervisionService({
    stateDir, intakeStore, executionStore, worktreeStore: { getByIssue: () => fx.worktree },
    reviewStore, spaces, nativeServices: () => host.services, supervisionSessions: observer, diagnosis,
    config: { ...SUPERVISOR_SELECTION, enabled: true, fallbackIntervalMs: 300000 },
    readEvents: async () => clone(fx.events), now: () => nowMs,
    isPaused: () => false, timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
  })
  const task = () => ({ record: clone(record), intake: clone(fx.intake), worktree: clone(fx.worktree), events: clone(fx.events), eventsReadable: true })
  return { fx, host, stateDir, executionStore, diagnosis, observer, observeCalls, makeService, task, getRecord: () => clone(record), failObserver: value => { observerUnavailable = value === true }, setNow: value => { nowMs = value } }
}

test('followup planner is keyed to a delivered ineffective recall and ignores usage counters', t => {
  const fx = buildFixture(t)
  const recall = fx.record.handoffRecall
  const planned = planFollowupVerification({ record: fx.record, marker: recall, decision: { state: 'recalled', suppressed: true }, now: Date.parse('2026-12-21T12:00:00.000Z') })
  assert.equal(planned.action, 'verify')
  assert.equal(planFollowupVerification({ record: fx.record, marker: { ...recall, deliveryId: 'unrelated' }, decision: { state: 'recalled', suppressed: true } }).action, 'skip')
  assert.equal(planFollowupVerification({ record: fx.record, marker: { ...recall, status: 'resolved', resolvedReason: 'progress-resumed' }, decision: { state: 'recall-resumed', suppressed: true } }).action, 'verify')
  assert.equal(planned.reason, FOLLOWUP_TRIGGER_REASON)
  assert.equal(planned.id, followupEpisodeId({ issueKey: fx.record.issueKey, marker: recall }))
  assert.equal(planFollowupVerification({ record: fx.record, marker: { ...recall, status: 'requested' }, decision: { state: 'requested' } }).action, 'skip')
  const pendingWithStats = classifyFollowupVerification({ result: { status: 'unavailable' }, native: null, diagnosis: null, usage: { toolCalls: 999, files: 999, tokens: 999999 } })
  assert.equal(pendingWithStats.status, 'pending-retry', 'usage counts never prove progress, omission or repeated failure')
  assert.equal(classifyFollowupVerification({ result: { status: 'online' }, native: { status: 'deviation', findings: ['仅缺少一次验收结果补交'] }, diagnosis: { action: 'correction', status: 'corrected' }, usage: { toolCalls: 999 } }).disposition, 'return-to-original-role')
  assert.equal(classifyFollowupVerification({ result: { status: 'online' }, native: { status: 'deviation', findings: ['复杂阻塞', '第二轮重复无进展'] }, diagnosis: { action: 'diagnosis', status: 'fix-requested', requestId: 'diagnosis-1' }, usage: { toolCalls: 0 } }).disposition, 'escalated-independent-diagnosis')
})

test('followup verification ledger persists atomically and deduplicates one episode', t => {
  const dir = tempDir(t)
  const file = path.join(dir, 'supervision-followups.json')
  const store = openFollowupVerificationStore(file)
  const request = {
    id: 'episode-1', issueKey: REPO + '#7', repoKey: REPO, number: 7, spaceId: 'space-1',
    recallDeliveryId: 'hive-recall-7-1', fingerprint: 'f'.repeat(64), targetSessionId: EXEC_SESSION,
  }
  const first = store.ensure(request, '2026-12-21T12:00:00.000Z')
  const second = store.ensure({ ...request, status: 'ignored-by-caller' }, '2026-12-21T12:00:01.000Z')
  assert.equal(first.created, true)
  assert.equal(second.created, false)
  assert.equal(store.list().length, 1)
  const updated = store.update(request.id, next => { next.status = 'verified'; next.disposition = 'return-to-original-role' })
  assert.equal(updated.status, 'verified')
  const reopened = openFollowupVerificationStore(file)
  assert.equal(reopened.get(request.id).disposition, 'return-to-original-role')
  assert.equal(reopened.list().length, 1)
})

test('ordinary omission after a delivered recall gets verified on site and returns to original executor without Sol', async t => {
  const h = createHarness(t, { agentFindings: ['原会话未补交剩余验收，属于普通遗漏，应回原角色继续。'] })
  const service = h.makeService()
  const first = await service.scan('manual', { tasks: [h.task()] })
  assert.equal(h.observeCalls.length, 1)
  assert.equal(h.observeCalls[0].path, fs.realpathSync(h.fx.worktreePath), 'supervisor receives the actual managed worktree')
  assert.equal(h.observeCalls[0].id, REPO + '#7')
  assert.match(h.observeCalls[0].requirement.text, /实现剩余验收项/)
  assert.equal(h.host.calls.create.length, 0, 'ordinary omission never starts independent Sol')
  assert.equal(first.checked.length, 1)
  assert.ok(first.checked[0].triggers.includes(FOLLOWUP_TRIGGER_REASON))
  const disposition = first.checked[0].followupVerification
  assert.equal(disposition.status, 'verified')
  assert.equal(disposition.disposition, 'return-to-original-role')
  assert.equal(disposition.route.kind, 'original-role')
  assert.equal(disposition.supervisor.sessionId, SUPERVISOR_SESSION)
  assert.equal(h.host.calls.injected.length, 1)
  assert.equal(h.host.calls.injected[0].sessionId, EXEC_SESSION)
  const correction = JSON.stringify(h.host.calls.injected[0].message)
  assert.match(correction, /hive-deviation-correction/)
  assert.match(correction, /普通遗漏|补交|原角色/)
  assert.equal(service.followups().length, 1)
  assert.equal(service.store.get(REPO + '#7').checks.at(-1).selection.provider, 'magpie-responses')
  assert.equal(service.store.get(REPO + '#7').checks.at(-1).selection.model, 'codex/gpt-6-luna')
  const second = await service.scan('manual', { tasks: [h.task()] })
  assert.equal(h.observeCalls.length, 1, 'verified episode is never checked again')
  assert.equal(h.host.calls.injected.length, 1, 'original executor is not nudged again')
  assert.ok(second.recalls.every(item => item.followup?.status === 'verified'))
  const restarted = h.makeService()
  await restarted.scan('manual', { tasks: [h.task()] })
  assert.equal(h.observeCalls.length, 1, 'restart keeps the verified disposition and does not replay')
  assert.equal(h.host.calls.injected.length, 1)
  assert.equal(restarted.followups().length, 1)
})

test('an unavailable supervisor observation stays pending and retries the same episode without nudging or calling Sol', async t => {
  const h = createHarness(t, { agentFindings: ['原会话未补交剩余验收，属于普通遗漏。'] })
  h.failObserver(true)
  const service = h.makeService()
  const first = await service.scan('manual', { tasks: [h.task()] })
  assert.equal(h.observeCalls.length, 1)
  assert.equal(first.checked[0].followupVerification.status, 'pending-retry')
  assert.equal(first.checked[0].followupVerification.pendingReason, 'timeout')
  assert.equal(h.host.calls.create.length, 0, 'unreadable supervisor observation never starts Sol')
  assert.equal(h.host.calls.injected.length, 0, 'unverified episode never nudges the executor')
  assert.equal(service.followups().length, 1)
  const episodeId = service.followups()[0].id
  assert.equal(first.recalls[0].followup.id, episodeId, 'recall references the durable episode before its verification settles')
  h.failObserver(false)
  h.setNow(Date.parse('2026-12-21T12:05:01.000Z'))
  const retried = await service.scan('manual', { tasks: [h.task()] })
  assert.equal(h.observeCalls.length, 2)
  assert.equal(retried.checked[0].followupVerification.status, 'verified')
  assert.equal(retried.checked[0].followupVerification.id, episodeId)
  assert.equal(retried.checked[0].followupVerification.disposition, 'return-to-original-role')
  assert.equal(service.followups().length, 1, 'retry reuses the same durable episode')
  assert.equal(h.host.calls.create.length, 0)
  assert.equal(h.host.calls.injected.length, 1, 'only the verified disposition sends one correction')
  const restarted = h.makeService()
  await restarted.scan('manual', { tasks: [h.task()] })
  assert.equal(h.observeCalls.length, 2)
  assert.equal(h.host.calls.injected.length, 1)
})

test('repeated no-progress after follow-up escalates once to an independent Sol diagnosis and persists route', async t => {
  const h = createHarness(t, { agentFindings: ['反复无进展：原会话仍未补齐剩余验收且未登记真实等待', '多轮停滞仍无根因说明'] })
  const service = h.makeService()
  const first = await service.scan('manual', { tasks: [h.task()] })
  assert.equal(h.observeCalls.length, 1)
  assert.equal(h.observeCalls[0].path, fs.realpathSync(h.fx.worktreePath))
  assert.equal(h.host.calls.create.length, 1)
  assert.equal(h.host.calls.selectModel.length, 1)
  assert.deepEqual({ provider: h.host.calls.selectModel[0].provider, model: h.host.calls.selectModel[0].model }, SOL_SELECTION)
  assert.ok(h.host.calls.prompt.some(call => call.content?.[0]?.text?.includes('[HIVE-DIAGNOSIS]')))
  const disposition = first.checked[0].followupVerification
  assert.equal(disposition.status, 'verified')
  assert.equal(disposition.disposition, 'escalated-independent-diagnosis')
  assert.equal(disposition.route.kind, 'independent-diagnosis')
  const requests = h.diagnosis.requests()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].status, 'fix-requested')
  assert.equal(disposition.route.requestId, requests[0].id)
  assert.match(requests[0].diagnosis.sessionId, /^sol-independent-session-/)
  assert.notEqual(requests[0].diagnosis.sessionId, EXEC_SESSION)
  assert.notEqual(requests[0].diagnosis.sessionId, SUPERVISOR_SESSION)
  assert.equal(h.host.calls.injected.length, 1)
  assert.equal(h.host.calls.injected[0].sessionId, EXEC_SESSION)
  assert.match(JSON.stringify(h.host.calls.injected[0].message), /hive-diagnosis-fix/)
  assert.equal(service.followups()[0].status, 'verified')
  assert.equal(service.followups()[0].route.requestId, requests[0].id)
  await service.scan('manual', { tasks: [h.task()] })
  assert.equal(h.observeCalls.length, 1, 'verified escalation is not re-observed')
  assert.equal(h.host.calls.prompt.length, 1, 'Sol is not re-prompted for one episode')
  assert.equal(h.host.calls.injected.length, 1)
  const restarted = h.makeService()
  await restarted.scan('manual', { tasks: [h.task()] })
  assert.equal(h.observeCalls.length, 1)
  assert.equal(h.host.calls.create.length, 1)
  assert.equal(h.host.calls.prompt.length, 1)
  assert.equal(restarted.followups()[0].disposition, 'escalated-independent-diagnosis')
  assert.equal(restarted.followups()[0].route.requestId, requests[0].id)
})
