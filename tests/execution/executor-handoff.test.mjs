import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildDispatchPrompt } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { buildResumePrompt, classifyResume } from '../../plugin/dsh-ghost-hive/lib/resume-guidance.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { createExchangeService } from '../../plugin/dsh-ghost-hive/lib/exchange.js'

const REPO = 'github.com/acme-org/service'
const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const BODY = [
  '## 要构建什么',
  '执行者按角色 Skill 接手本单。',
  '## 验收标准',
  '- [x] 已经核对原单与现场',
  '- [ ] 完成首个可核验动作',
].join('\n')

function makeIntake(overrides = {}) {
  return {
    id: 'intake-22', repoKey: REPO, host: 'github.com', owner: 'acme-org', repo: 'service', number: 22,
    spaceId: 'space-206', spaceName: '执行者空间', url: 'https://github.com/acme-org/service/issues/22',
    title: '执行者按角色 Skill 接手工作', issueState: 'OPEN', bodyExcerpt: BODY, bodyTruncated: false,
    startIntent: { requested: true }, queue: { ready: true },
    baseline: { version: 1, capturedAt: '2026-12-26T00:00:00.000Z', title: '执行者按角色 Skill 接手工作', body: BODY, bodyTruncated: false, state: 'OPEN', labels: [], subIssues: [] },
    ...overrides,
  }
}

function makeRecord() {
  return {
    issueKey: 'acme-org/service#22', dispatchId: 'hive-dispatch-22', worktreePath: '/isolated/worktrees/issue-22',
    branch: 'issue/22-executor-skill', baseCommit: BASE, owner: 'acme-org', repo: 'service', number: 22,
  }
}

test('exchange routing uses the current execution space, never the previous ticket or a guessed ID', () => {
  const prompt = record => buildDispatchPrompt({ record: { ...makeRecord(), ...record }, deliveryId: 'delivery-space', intake: makeIntake() })
  const current = prompt({ spaceId: 'space-current', lastReuse: { fromIssueKey: 'acme-org/service#21', spaceId: 'space-previous' } })
  assert.match(current, /hive_exchange.*spaceId=space-current/)
  assert.doesNotMatch(current, /spaceId=space-previous|spaceId=space-206/)
  assert.match(prompt({}), /hive_list_spaces.*spaceId/)
  assert.doesNotMatch(prompt({}), /spaceId=(?:null|undefined|space-206)/)
})

test('#206 dispatch wake envelope lets the executor locate original ticket, worktree, evidence entry, recipient and role Skill', () => {
  const intake = makeIntake()
  const prompt = buildDispatchPrompt({ record: makeRecord(), deliveryId: 'delivery-206', instruction: '开始本单。', intake })
  assert.match(prompt, /^\[HIVE-DISPATCH issue=acme-org\/service#22 dispatch=hive-dispatch-22 delivery=delivery-206 worktree=\/isolated\/worktrees\/issue-22 branch=issue\/22-executor-skill\]/)
  assert.match(prompt, /排队.*原生能力.*保留证据/)
  assert.match(prompt, /明确的参数、权限或业务拒绝.*不得用补收绕过/)
  assert.match(prompt, /工具缺失、调用中断、超时或回执不明时，不重试.*原生最终回复.*结果摘要.*单行合法 JSON.*敏感参数/)
  assert.ok(prompt.includes('HIVE-RESULT {"tool":"hive_return_task_result","args":'))
  assert.ok(prompt.includes(BODY), 'original ticket body stays verbatim')
  assert.match(prompt, /获准.*持席.*hive_record_work.*role=execution.*tradeoffs.*verification.*evidence/)
  for (const needle of [
    '角色 Skill：hive-executor',
    '执行者协议：',
    '原单：acme-org/service#22',
    'https://github.com/acme-org/service/issues/22',
    '/isolated/worktrees/issue-22',
    'issue/22-executor-skill',
    '首个可核验动作',
    'pwd',
    'git rev-parse --abbrev-ref HEAD',
    'git status --short',
    'git rev-parse HEAD',
    '证据入口',
    '# [HIVE-TEST]',
    'AGENTS.md',
    '不要求整套第三方 Skill',
    '强制规范',
    'modelInvocable=false',
    '仅人工调用',
    '接收人',
    'Hive',
    '正式独立审查',
    'hive_exchange',
    'owner/repo#N',
    'target=owner',
    'repository=acme-org/service',
    '不为咨询启动开发',
    '切回旧单',
    '前一单的临时要求',
    '授权',
    '不得串入',
    '不改变权限',
  ]) assert.ok(prompt.includes(needle), `dispatch prompt missing: ${needle}`)
  assert.ok(prompt.indexOf(BODY) < prompt.indexOf('执行者协议：'), 'role protocol follows the original ticket snapshot')
  assert.ok(prompt.indexOf('执行者协议：') < prompt.indexOf('执行者自主工作指引：'), 'role protocol precedes prior autonomy guidance')
  assert.ok(prompt.trim().endsWith('开始本单。'))
})

test('#206 dispatch wake envelope keeps missing-intake fallback usable and never asks for user re-narration', () => {
  const prompt = buildDispatchPrompt({ record: makeRecord(), deliveryId: 'delivery-206', instruction: '', intake: null })
  assert.match(prompt, /角色 Skill：hive-executor/)
  assert.match(prompt, /acme-org\/service#22/)
  assert.match(prompt, /原始入口.*只读|不请求用户复述/)
  assert.match(prompt, /接收人/)
  assert.ok(prompt.includes('target=owner'))
})

test('#206 resume prompt checks purpose, original entry, cwd, branch, candidate, evidence and recipient without leaking prior ticket terms', () => {
  const intake = makeIntake()
  const record = {
    ...makeRecord(), deliveries: [{ status: 'observed', endKind: 'completed' }], resume: null,
  }
  const classification = classifyResume({ record, intake, evidence: { headCommit: HEAD, commitProgress: 'advanced' } })
  assert.equal(classification.state, 'resumable')
  const prompt = buildResumePrompt({ record, intake, classification, deliveryId: 'hive-resume-22-1' })
  assert.ok(prompt.includes('HIVE-RESULT {"tool":"hive_return_task_result","args":'))
  assert.match(prompt, /^\[HIVE-RESUME issue=acme-org\/service#22 resume=hive-resume-22-1 worktree=\/isolated\/worktrees\/issue-22 branch=issue\/22-executor-skill\]/)
  for (const needle of [
    '角色 Skill：hive-executor',
    '切回旧单核对',
    '目的',
    '执行者按角色 Skill 接手工作',
    '原始入口',
    'https://github.com/acme-org/service/issues/22',
    '当前目录',
    '/isolated/worktrees/issue-22',
    '分支',
    'issue/22-executor-skill',
    '候选',
    'bbbbbbbb',
    'aaaaaaaa',
    '必要证据',
    '# [HIVE-TEST]',
    '交接对象',
    'Hive',
    '正式独立审查',
    'target=owner',
    'owner/repo#N',
    '前一单的临时要求',
    '授权',
    '不得串入',
    '有效成果：',
    '剩余验收：',
    '阻塞：',
  ]) assert.ok(prompt.includes(needle), `resume prompt missing: ${needle}`)
  // #165 contract stays: only the three evidence sections, and no unverified failure claims.
  const sectionCount = (prompt.match(/^(有效成果|剩余验收|阻塞)：$/gm) ?? []).length
  assert.equal(sectionCount, 3)
  assert.doesNotMatch(prompt, /测试失败|未达标/)
  assert.ok(prompt.includes('完成首个可核验动作'))
})

function exchangeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-executor-exchange-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'Executor Exchange Space' })
  const mainPath = path.join(root, 'main')
  fs.mkdirSync(mainPath, { recursive: true })
  store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', title: 'main', path: mainPath },
    repoFacts: {
      gitRoot: mainPath, repoName: 'service',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  store.setOwnerSession({ spaceId: space.id, sessionId: 'session-owner', workspaceId: 'ws-main' })
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const worktreeA = path.join(root, 'worktrees/a')
  const worktreeB = path.join(root, 'worktrees/b')
  fs.mkdirSync(worktreeA, { recursive: true })
  fs.mkdirSync(worktreeB, { recursive: true })
  for (const [number, sessionId, worktreePath] of [[34, 'session-exec-a', worktreeA], [35, 'session-exec-b', worktreeB]]) {
    const intake = { repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', number }
    const { record } = executionStore.acquireSeat({ space, intake, slot: { slotId: `slot-${number}`, status: 'granted', spaceId: space.id, issueKey: `github.com/acme-org/service#${number}` } })
    executionStore.update(record.id, next => {
      next.sessionId = sessionId
      next.originalSessionId = sessionId
      next.sessions = [{ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: `ws-wt-${number}` }]
      next.worktreePath = worktreePath
      next.branch = `issue/${number}`
      next.status = 'settled'
    })
  }
  const workspaceMembers = new Map([
    ['ws-main', new Set(['session-owner', 'session-manager'])],
    ['ws-wt-34', new Set(['session-exec-a'])],
    ['ws-wt-35', new Set(['session-exec-b'])],
  ])
  const workspacePaths = new Map([['ws-main', mainPath], ['ws-wt-34', worktreeA], ['ws-wt-35', worktreeB]])
  const calls = []
  const events = new Map()
  const agents = new Map()
  const liveSessions = new Map()
  let seq = 0
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId).push(event)
    for (const listener of ctx._listeners ?? []) listener({ id: sessionId }, event)
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    workspaceRegistry: {
      get(id) { const members = workspaceMembers.get(id); return members ? { id, title: id, path: workspacePaths.get(id), sessionIds: [...members] } : undefined },
      list() { return [...workspaceMembers.keys()].map(id => ctx.workspaceRegistry.get(id)) },
    },
    sessionController: {
      async prompt(request) {
        calls.push({ type: 'prompt', request: structuredClone(request) })
        emit(request.sessionId, 'user/message', { source: { rpcId: request.requestId }, message: request.content[0] })
        return { accepted: true }
      },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
    },
    agents: { get(sessionId) { return agents.get(sessionId) } },
    sessions: { get(sessionId) { return liveSessions.get(sessionId) } },
    on(name, fn) { if (name === 'session/event') { this._listeners ??= []; this._listeners.push(fn) } },
  }
  for (const id of ['session-owner', 'session-manager', 'session-exec-a', 'session-exec-b']) {
    events.set(id, [])
    agents.set(id, { id, status: 'idle', injected: [], inject(message) { this.injected.push(message); calls.push({ type: 'inject', sessionId: id }) } })
    liveSessions.set(id, { id, snapshotEvents() { return events.get(id) ?? [] } })
  }
  const service = createExchangeService({ ctx, store, stateDir: path.join(root, 'exchange-state'), executionStore, intakeStore })
  const replyText = (exchangeId, extra = {}) => `HIVE-EXCHANGE-REPLY ${JSON.stringify({ exchangeId, answer: `answer-${exchangeId}`, verdict: 'accepted', ...extra })}`
  return { spaceId: space.id, calls, emit, service, replyText }
}

test('#206 exchange wake payload carries recipient role Skill, ticket and reply-to; replies stay bound to the original request', async (t) => {
  const f = exchangeFixture(t)
  const sent = await f.service.submitExchange({
    spaceId: f.spaceId, exchangeId: 'exec-206-int', fromSessionId: 'session-exec-a', target: 'acme-org/service#35',
    kind: 'integration', message: '请核对接口版本与联验证据。',
    version: { branch: 'issue/34', commit: 'abc123' },
    evidence: [{ command: 'node --test tests/execution/executor-handoff.test.mjs', exitCode: 0, summary: 'pass' }],
  })
  assert.equal(sent.delivered, true)
  assert.equal(sent.targetSessionId, 'session-exec-b')
  const request = f.calls.find(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange:exec-206-int').request.content[0].text
  assert.match(request, /^\[HIVE-EXCHANGE-REQUEST\] /)
  const envelope = JSON.parse(request.slice('[HIVE-EXCHANGE-REQUEST] '.length))
  assert.equal(envelope.ticket, 'acme-org/service#34')
  assert.equal(envelope.roleSkill, 'hive-executor')
  assert.match(envelope.rolePointer, /hive-executor.*不改变权限/)
  // Receiver and reply-to reuse the existing flat exchange fields (no duplicate nested envelope).
  assert.equal(envelope.targetSessionId, 'session-exec-b')
  assert.equal(envelope.targetKind, 'executor')
  assert.equal(envelope.targetTicket, 'acme-org/service#35')
  assert.equal(envelope.originSessionId, 'session-exec-a')
  assert.equal(envelope.originTicket, 'acme-org/service#34')
  assert.equal(envelope.recipient, undefined)
  assert.equal(envelope.replyTo, undefined)
  assert.match(envelope.roleNote, /只按本单/)
  assert.match(envelope.roleNote, /不为咨询启动开发/)
  assert.match(envelope.roleNote, /hive_exchange|HIVE-EXCHANGE-REPLY/)

  f.emit('session-exec-b', 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText('exec-206-int') }] } })
  const deadline = Date.now() + 2000
  while (Date.now() < deadline && !f.calls.some(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange-reply:exec-206-int')) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  const reply = f.calls.find(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange-reply:exec-206-int').request.content[0].text
  assert.match(reply, /^\[HIVE-EXCHANGE-REPLY\] /)
  const replyPayload = JSON.parse(reply.slice('[HIVE-EXCHANGE-REPLY] '.length))
  assert.equal(replyPayload.ticket, 'acme-org/service#34')
  assert.equal(replyPayload.roleSkill, 'hive-executor')
  assert.equal(replyPayload.toSessionId, 'session-exec-a')
  assert.equal(replyPayload.replyTo, undefined)
  assert.match(replyPayload.replyNote, /只按本 exchangeId 与原请求核对/)
  assert.match(replyPayload.replyNote, /前一单|其他工单/)
})

test('#206 exchange to repository owner names the owner role Skill and keeps executor recipient routing distinct', async (t) => {
  const f = exchangeFixture(t)
  const sent = await f.service.submitExchange({
    spaceId: f.spaceId, exchangeId: 'exec-206-owner', fromSessionId: 'session-exec-a', target: 'owner',
    ticket: 'acme-org/service#34', kind: 'consult', message: '请确认公共契约测试入口。',
  })
  assert.equal(sent.delivered, true)
  assert.equal(sent.targetSessionId, 'session-owner')
  const text = f.calls.find(call => call.type === 'prompt' && call.request.requestId === 'hive:exchange:exec-206-owner').request.content[0].text
  const envelope = JSON.parse(text.slice('[HIVE-EXCHANGE-REQUEST] '.length))
  assert.equal(envelope.roleSkill, 'hive-repo-owner')
  assert.match(envelope.rolePointer, /hive-repo-owner/)
  assert.equal(envelope.targetKind, 'owner')
  assert.equal(envelope.targetSessionId, 'session-owner')
  assert.equal(envelope.originSessionId, 'session-exec-a')
})
