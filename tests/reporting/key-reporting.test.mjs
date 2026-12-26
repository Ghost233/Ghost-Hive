import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openJointSource } from '../../plugin/dsh-ghost-hive/lib/joint-source.js'
import { openMainSettleStore } from '../../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { createExchangeService } from '../../plugin/dsh-ghost-hive/lib/exchange.js'
import { createKeyReportingService, collectKeyReportCandidates, formatKeyReportSummary, KEY_REPORT_PREFIX, KEY_REPORT_SOURCE_KIND } from '../../plugin/dsh-ghost-hive/lib/reporting/key-reporting.js'

const OWNER = 'acme-org'
const REPO = 'service'
const REPO_KEY = `github.com/${OWNER}/${REPO}`
const MAIN_NUMBER = 100
const SHA_A = 'a'.repeat(40)
const SHA_B1 = '1'.repeat(40)
const SHA_B2 = '2'.repeat(40)

function issueBody(number, title) {
  return { url: `https://github.com/${OWNER}/${REPO}/issues/${number}`, title, state: 'OPEN', labels: [], bodyExcerpt: title, bodyTruncated: false, updatedAt: '2026-12-26T00:00:00.000Z' }
}

function setup(t, { lifecycle = null, mainSessionId = 'session-manager' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-key-report-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openHiveStore(path.join(root, 'hive.json'))
  const space = store.createSpace({ name: 'M3 协作空间' })
  const mainPath = path.join(root, 'main')
  fs.mkdirSync(mainPath, { recursive: true })
  store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', title: 'main', path: mainPath },
    repoFacts: {
      gitRoot: mainPath, repoName: REPO,
      remote: { name: 'origin', url: `https://github.com/${OWNER}/${REPO}.git`, host: 'github.com', owner: OWNER, repo: REPO },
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
  function registerExecutor({ number, sessionId, worktreePath, branch }) {
    const intake = { repoKey: REPO_KEY, host: 'github.com', owner: OWNER, repo: REPO, number }
    const { record } = executionStore.acquireSeat({ space, intake, slot: { slotId: `slot-${number}`, status: 'granted', spaceId: space.id, issueKey: `${REPO_KEY}#${number}` } })
    executionStore.update(record.id, next => {
      next.sessionId = sessionId
      next.originalSessionId = sessionId
      next.sessions = [{ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: `ws-wt-${number}` }]
      next.worktreePath = worktreePath
      next.branch = branch
      next.status = 'settled'
    })
  }
  registerExecutor({ number: 34, sessionId: 'session-exec-a', worktreePath: worktreeA, branch: 'issue/34' })
  registerExecutor({ number: 35, sessionId: 'session-exec-b', worktreePath: worktreeB, branch: 'issue/35' })

  const mainRef = { repoKey: REPO_KEY, host: 'github.com', owner: OWNER, repo: REPO, number: MAIN_NUMBER }
  intakeStore.takeOver({ space, ref: mainRef, sessionId: mainSessionId, startRequested: true, issue: issueBody(MAIN_NUMBER, 'M3 主单'), claimMainSession: mainSessionId !== null })
  intakeStore.takeOver({ space, ref: { ...mainRef, number: 34 }, sessionId: 'session-exec-a', startRequested: true, issue: issueBody(34, '执行单子单 34'), claimMainSession: false })
  intakeStore.takeOver({ space, ref: { ...mainRef, number: 35 }, sessionId: 'session-exec-b', startRequested: true, issue: issueBody(35, '执行单子单 35'), claimMainSession: false })

  const events = new Map()
  const liveSessions = new Map()
  const agents = new Map()
  const workspaceMembers = new Map([
    ['ws-main', new Set(['session-owner', 'session-manager'])],
    ['ws-wt-34', new Set(['session-exec-a'])],
    ['ws-wt-35', new Set(['session-exec-b'])],
  ])
  const workspacePaths = new Map([['ws-main', mainPath], ['ws-wt-34', worktreeA], ['ws-wt-35', worktreeB]])
  const nativeInbox = new Map()
  let seq = 0
  const calls = []
  for (const id of ['session-manager', 'session-owner', 'session-exec-a', 'session-exec-b']) {
    events.set(id, [])
    liveSessions.set(id, { id, snapshotEvents: () => events.get(id) ?? [] })
    agents.set(id, { id, status: 'idle', injected: [], inject(message) { this.injected.push(message) } })
  }
  const allWorkspaces = () => [
    { id: 'ws-main', title: 'main', path: mainPath, sessionIds: [...workspaceMembers] },
    { id: 'ws-wt-34', title: 'wt-a', path: worktreeA, sessionIds: ['session-exec-a'] },
    { id: 'ws-wt-35', title: 'wt-b', path: worktreeB, sessionIds: ['session-exec-b'] },
  ]
  const ctx = {
    _listeners: [],
    workspaceRegistry: {
      get: id => workspaceMembers.has(id) ? { id, title: id, path: workspacePaths.get(id), sessionIds: [...workspaceMembers.get(id)] } : undefined,
      list() { return [...workspaceMembers.keys()].map(id => this.get(id)) },
    },
    sessionController: {
      async prompt(request) {
        calls.push({ type: 'prompt', sessionId: request.sessionId, request: structuredClone(request) })
        emit(request.sessionId, 'user/message', { source: { rpcId: request.requestId }, message: request.content[0] })
        return { accepted: true }
      },
      async events({ address }) {
        const list = nativeInbox.get(address.sessionId) ?? []
        return { records: list.map(text => ({ type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: KEY_REPORT_SOURCE_KIND }, content: [{ type: 'text', text }] }] } })) }
      },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [...liveSessions.keys()].map(sessionId => ({ sessionId })) } },
    },
    agents: { get: id => agents.get(id) },
    sessions: { get: id => liveSessions.get(id) },
    get(name) { return this[name] },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    on(name, fn) { if (name === 'session/event') this._listeners.push(fn) },
  }
  function emit(sessionId, type, data) {
    const event = { seq: ++seq, type, data }
    events.get(sessionId).push(event)
    for (const listener of ctx._listeners) listener({ id: sessionId }, event)
  }
  const stateDir = path.join(root, 'state')
  const exchange = createExchangeService({ ctx, store, stateDir, executionStore, intakeStore })
  const jointSource = openJointSource({ agreementsFile: path.join(stateDir, 'joint-agreements.json'), evidenceFile: path.join(stateDir, 'joint-evidence.json') })
  const mainSettleStore = openMainSettleStore(path.join(stateDir, 'main-settles.json'))
  const ledgerFile = path.join(stateDir, 'key-reports.json')
  const makeReporter = (extra = {}) => createKeyReportingService({
    ctx, stateDir, store, intakeStore, exchange, jointSource, mainSettleStore,
    lifecycle: lifecycle ?? { canAct: () => true }, ...extra,
  })
  const replyText = (exchangeId, extra = {}) => `HIVE-EXCHANGE-REPLY ${JSON.stringify({ exchangeId, answer: '结论', verdict: 'rejected', ...extra })}`
  return { root, stateDir, store, space, spaceId: space.id, executionStore, intakeStore, exchange, jointSource, mainSettleStore, ledgerFile, makeReporter, agents, liveSessions, nativeInbox, emit, calls, ctx, mainRef, replyText, workspaceMembers }
}

async function replyFrom(f, exchangeId, extra) {
  const ex = f.exchange.getStatus(f.spaceId).exchanges.find(item => item.exchangeId === exchangeId)
  f.emit(ex.targetSessionId, 'assistant/message', { message: { content: [{ type: 'text', text: f.replyText(exchangeId, extra) }] } })
  await new Promise(resolve => setTimeout(resolve, 40))
  return f.exchange.getStatus(f.spaceId).exchanges.find(item => item.exchangeId === exchangeId)
}

test('关键阻塞与契约分歧送主管：含空间、完整仓库、工单编号、证据入口和稳定幂等键，重复扫描与重启不重复发', async t => {
  const f = setup(t)
  const blocker = await f.exchange.submitExchange({
    spaceId: f.spaceId, exchangeId: 'ex-scope-blocker', fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'scope-request', message: '需求范围外改动，请总管决定',
  })
  assert.equal(blocker.escalated, true)
  const contract = await f.exchange.submitExchange({
    spaceId: f.spaceId, exchangeId: 'ex-contract-reject', fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'contract-change', message: '回调字段改为 v2',
    contractChange: { field: 'callback', to: 'v2' },
  })
  assert.equal(contract.delivered, true)
  const resolved = await replyFrom(f, 'ex-contract-reject', { verdict: 'rejected', contractStatus: 'rejected' })
  assert.equal(resolved.contract.status, 'rejected')

  const manager = f.agents.get('session-manager')
  assert.equal(manager.injected.length, 0)
  const reporter = f.makeReporter()
  const first = await reporter.scan()
  assert.equal(first.delivered.length, 2)
  assert.equal(manager.injected.length, 2)

  const payloads = manager.injected.map(item => {
    const text = item.content.map(part => part.text).join('')
    assert.ok(text.startsWith(KEY_REPORT_PREFIX), '必须是可识别的关键事件前缀')
    return JSON.parse(text.slice(KEY_REPORT_PREFIX.length))
  })
  assert.deepEqual(payloads.map(p => p.kind).sort(), ['blocker', 'contract'])
  for (const p of payloads) {
    assert.equal(p.spaceId, f.spaceId)
    assert.equal(p.spaceName, 'M3 协作空间')
    assert.equal(p.repo, REPO_KEY, '完整仓库身份 host/owner/repo')
    assert.equal(p.shortRepo, `${OWNER}/${REPO}`)
    assert.ok(Number.isSafeInteger(p.number) && p.number > 0)
    assert.ok(p.ticket === `${OWNER}/${REPO}#${p.number}`)
    assert.equal(p.url, `https://github.com/${OWNER}/${REPO}/issues/${p.number}`)
    assert.equal(p.evidence.url, p.url, '证据入口指向原单')
    assert.ok(Array.isArray(p.evidence.refs) && p.evidence.refs.length > 0)
    assert.ok(typeof p.idempotencyKey === 'string' && p.idempotencyKey.length > 10)
  }
  const blockerPayload = payloads.find(p => p.kind === 'blocker')
  assert.equal(blockerPayload.number, 34, '对应发起阻塞的工单')
  assert.equal(blockerPayload.evidence.exchangeId, 'ex-scope-blocker')
  for (const item of manager.injected) {
    const summary = item.content.map(part => part.text).join('')
    assert.ok(summary.includes(`${OWNER}/${REPO}#`) && summary.includes('https://github.com/acme-org/service/issues/'))
  }

  assert.equal((await reporter.scan()).delivered.length, 0)
  assert.equal(manager.injected.length, 2)
  const reporter2 = f.makeReporter()
  await reporter2.scan()
  assert.equal(manager.injected.length, 2)
  const listed = reporter2.list({ spaceId: f.spaceId })
  assert.equal(listed.length, 2)
  assert.ok(listed.every(row => row.status === 'delivered'))
})

test('普通咨询、普通 integration 交换与未升级回复绝不推送主管，也不落垃圾台账', async t => {
  const f = setup(t)
  await f.exchange.submitExchange({
    spaceId: f.spaceId, exchangeId: 'ex-consult', fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'consult', message: '接口怎么调用？',
  })
  await f.exchange.submitExchange({
    spaceId: f.spaceId, exchangeId: 'ex-integration', fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'integration', message: '分支 issue/34 已推，请联调',
  })
  await replyFrom(f, 'ex-consult', { verdict: 'accepted', answer: '这样调用' })
  await f.exchange.submitExchange({
    spaceId: f.spaceId, exchangeId: 'ex-consult-2', fromSessionId: 'session-exec-a', target: 'session-owner', kind: 'consult', message: '负责人咨询',
  })
  const manager = f.agents.get('session-manager')
  const reporter = f.makeReporter()
  const result = await reporter.scan()
  assert.equal(result.delivered.length, 0)
  assert.equal(manager.injected.length, 0)
  assert.equal(fs.existsSync(f.ledgerFile), false, '无关键事件时不创建 key-reports.json')
})

test('联验就绪：全部参与仓证据 exitCode=0 且绑定当前 pinned commit 才汇报；提交前进后未复验不汇报', async t => {
  const f = setup(t)
  const otherRepoKey = 'github.com/acme-org/gateway'
  const pins = { [REPO_KEY]: SHA_A, [otherRepoKey]: SHA_B1 }
  const agreement = f.jointSource.registerAgreement({ spaceId: f.spaceId, mainKey: REPO_KEY, mainNumber: MAIN_NUMBER, jointId: 'J1', summary: '跨仓端到端下单验证', repos: [REPO_KEY, otherRepoKey] })
  f.jointSource.recordEvidence({ spaceId: f.spaceId, mainKey: REPO_KEY, mainNumber: MAIN_NUMBER, jointId: 'J1', repoKey: REPO_KEY, command: 'node test-a', exitCode: 0, commit: SHA_A, summary: 'alpha pass' })
  f.jointSource.recordEvidence({ spaceId: f.spaceId, mainKey: REPO_KEY, mainNumber: MAIN_NUMBER, jointId: 'J1', repoKey: otherRepoKey, command: 'node test-b', exitCode: 1, commit: SHA_B1, summary: 'beta fail' })

  const manager = f.agents.get('session-manager')
  const reporter = f.makeReporter({ resolvePinned: async ({ repoKey }) => pins[repoKey] ?? null })
  assert.equal((await reporter.scan()).delivered.length, 0, '含 exitCode=1 证据不得算就绪')

  f.jointSource.recordEvidence({ spaceId: f.spaceId, mainKey: REPO_KEY, mainNumber: MAIN_NUMBER, jointId: 'J1', repoKey: otherRepoKey, command: 'node test-b', exitCode: 0, commit: SHA_B1, summary: 'beta pass' })
  const scanPass = await reporter.scan(); assert.equal(scanPass.delivered.length, 1, JSON.stringify(scanPass))
  pins[otherRepoKey] = SHA_B2

  f.jointSource.registerAgreement({ spaceId: f.spaceId, mainKey: REPO_KEY, mainNumber: MAIN_NUMBER, jointId: 'J2', summary: '第二个联验场景', repos: [otherRepoKey] })
  f.jointSource.recordEvidence({ spaceId: f.spaceId, mainKey: REPO_KEY, mainNumber: MAIN_NUMBER, jointId: 'J2', repoKey: otherRepoKey, command: 'node test-b2', exitCode: 0, commit: SHA_B1, summary: 'old commit pass' })
  assert.equal((await reporter.scan()).delivered.length, 0, '旧提交证据不能算当前 pinned 提交就绪')
  f.jointSource.recordEvidence({ spaceId: f.spaceId, mainKey: REPO_KEY, mainNumber: MAIN_NUMBER, jointId: 'J2', repoKey: otherRepoKey, command: 'node test-b2', exitCode: 0, commit: SHA_B2, summary: 'new commit pass' })
  assert.equal((await reporter.scan()).delivered.length, 1, '按新 pinned 提交补齐后再次就绪')

  assert.equal(manager.injected.length, 2)
  const firstPayload = JSON.parse(manager.injected[0].content.map(part => part.text).join('').slice(KEY_REPORT_PREFIX.length))
  assert.equal(firstPayload.kind, 'joint-ready')
  assert.equal(firstPayload.spaceId, f.spaceId)
  assert.equal(firstPayload.number, MAIN_NUMBER)
  assert.equal(firstPayload.url, `https://github.com/${OWNER}/${REPO}/issues/${MAIN_NUMBER}`)
  assert.ok(Array.isArray(firstPayload.evidence.repos) && firstPayload.evidence.repos.length === 2)
  assert.deepEqual(firstPayload.evidence.repos.map(r => r.commit).sort(), [SHA_A, SHA_B1].sort())
  assert.equal(firstPayload.evidence.agreementId, agreement.id)
})

test('最终交付结论：partial 不推送；settled（含关单回执）推送一次且带各仓版本与 PR 入口', async t => {
  const f = setup(t)
  const base = {
    id: 'summary-1', spaceId: f.spaceId, mainKey: REPO_KEY, mainNumber: MAIN_NUMBER, generatedAt: '2026-12-26T01:00:00.000Z',
    repos: [{
      repoKey: REPO_KEY, status: 'delivered', candidateId: 'cand-1', pr: { number: 55, url: 'https://github.com/acme-org/service/pull/55' },
      approvedVersion: SHA_A, deliveredVersion: SHA_A, changes: ['lib/a.js'], risks: [], gaps: [], sources: ['https://github.com/acme-org/service/pull/55'], detail: null, approvedBy: 'alice',
    }],
    remaining: [], mainClose: null, mainCloseAttempt: null, closeWatermark: null, closeSealAt: null,
    receipts: [],
  }
  f.mainSettleStore.saveSummary({ ...base, status: 'partial', remaining: ['等待合并回执'] })
  const reporter = f.makeReporter()
  assert.equal((await reporter.scan()).delivered.length, 0, 'partial 交付不算最终结果')

  f.mainSettleStore.saveSummary({
    ...base, status: 'settled', mainClose: { at: '2026-12-26T01:05:00.000Z', eventId: 'issue-event-close-9001' }, closeWatermark: 'issue-event-close-9001',
    receipts: [{ eventId: 'issue-event-close-9001', state: 'confirmed', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, receivedAt: '2026-12-26T01:05:00.000Z', detail: '主单已关闭' }],
  })
  const scanSettled = await reporter.scan(); assert.equal(scanSettled.delivered.length, 1, JSON.stringify(scanSettled))
  const manager = f.agents.get('session-manager')
  assert.equal(manager.injected.length, 1)
  const payload = JSON.parse(manager.injected[0].content.map(part => part.text).join('').slice(KEY_REPORT_PREFIX.length))
  assert.equal(payload.kind, 'delivery')
  assert.equal(payload.spaceId, f.spaceId)
  assert.equal(payload.repo, REPO_KEY)
  assert.equal(payload.number, MAIN_NUMBER)
  assert.equal(payload.url, `https://github.com/${OWNER}/${REPO}/issues/${MAIN_NUMBER}`)
  assert.ok(payload.evidence.refs.some(ref => String(ref).includes('issue-event-close-9001')), '证据入口包含关单事件')
  assert.ok(JSON.stringify(payload.evidence).includes('pull/55'), '证据包含交付 PR 入口')
  assert.ok(JSON.stringify(payload.evidence).includes(SHA_A))

  await reporter.scan()
  assert.equal(manager.injected.length, 1)
})

test('暂停空间、归档空间、Hive 停用门禁：零投递且零本地写入（不创建台账文件）', async t => {
  for (const mode of ['paused', 'archived', 'lifecycle-closed']) {
    const f = setup(t, { lifecycle: mode === 'lifecycle-closed' ? { canAct: () => false } : null })
    await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: `ex-${mode}`, fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'scope-request', message: '范围外改动' })
    if (mode === 'paused') f.store.setSpaceLifecycle({ spaceId: f.spaceId, state: 'paused', reason: '暂停' })
    if (mode === 'archived') f.store.setSpaceLifecycle({ spaceId: f.spaceId, state: 'archived', reason: '归档' })
    const reporter = f.makeReporter()
    const result = await reporter.scan()
    assert.equal(result.delivered.length, 0, mode)
    assert.equal(f.agents.get('session-manager').injected.length, 0, mode)
    assert.equal(fs.existsSync(f.ledgerFile), false, `${mode} 不得写台账文件`)
  }
})

test('主会话不在原生工作区成员中时失败零写入、零投递；clearAll 清理后重置台账', async t => {
  const f = setup(t)
  await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'ex-scope-untrusted', fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'scope-request', message: '范围外改动' })
  const originalGet = f.ctx.workspaceRegistry.get
  const registryObj = f.ctx.workspaceRegistry
  f.ctx.workspaceRegistry.get = id => {
    const ws = originalGet(id)
    return ws ? { ...ws, sessionIds: ws.sessionIds.filter(s => s !== 'session-manager') } : undefined
  }
  registryObj.list = () => ['ws-main', 'ws-wt-34', 'ws-wt-35'].map(id => f.ctx.workspaceRegistry.get(id))
  const reporter = f.makeReporter()
  await reporter.scan()
  assert.equal(f.agents.get('session-manager').injected.length, 0)
  assert.equal(fs.existsSync(f.ledgerFile), false, '目标不可信时零台账写入')

  f.ctx.workspaceRegistry.get = originalGet
  registryObj.list = () => ['ws-main', 'ws-wt-34', 'ws-wt-35'].map(id => originalGet(id))
  await reporter.scan()
  assert.equal(f.agents.get('session-manager').injected.length, 1)
  assert.equal(fs.existsSync(f.ledgerFile), true)

  assert.equal(typeof reporter.clearAll, 'function')
  reporter.clearAll()
  assert.deepEqual(reporter.list({ spaceId: f.spaceId }), [])
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(f.ledgerFile, 'utf8')).reports).length, 0)
})

test('崩溃窗口恢复：封条为 sending 且原生 inbox 有同 reportId 时只标 delivered 不重发；无回执则标 unverified 不重发', async t => {
  const f = setup(t)
  await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'ex-crash', fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'scope-request', message: '范围外改动' })
  const candidate = (await collectKeyReportCandidates({ spaceId: f.spaceId, store: f.store, intakeStore: f.intakeStore, exchange: f.exchange, jointSource: f.jointSource, mainSettleStore: f.mainSettleStore })).find(c => c.kind === 'blocker')
  assert.ok(candidate)
  fs.mkdirSync(path.dirname(f.ledgerFile), { recursive: true })
  const row = {
    idempotencyKey: candidate.idempotencyKey, kind: candidate.kind, spaceId: candidate.spaceId,
    repo: candidate.repo, repoKey: candidate.repo, number: candidate.number, ticket: candidate.ticket, url: candidate.url,
    sessionId: 'session-manager', envelope: 'payload', summary: formatKeyReportSummary(candidate), status: 'sending', attempts: 1,
    firstSeenAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }
  fs.writeFileSync(f.ledgerFile, JSON.stringify({ version: 1, reports: { [row.idempotencyKey]: row } }))

  const manager = f.agents.get('session-manager')
  f.nativeInbox.set('session-manager', [KEY_REPORT_PREFIX + JSON.stringify({ idempotencyKey: row.idempotencyKey })])
  const reporter = f.makeReporter()
  await reporter.scan()
  assert.equal(manager.injected.length, 0, '原生 inbox 已有回执时绝不重发')
  assert.equal(reporter.list({ spaceId: f.spaceId })[0].status, 'delivered')

  const otherId = row.idempotencyKey + ':other'
  const doc = JSON.parse(fs.readFileSync(f.ledgerFile, 'utf8'))
  doc.reports = { ...doc.reports, [otherId]: { ...row, reportId: otherId, idempotencyKey: otherId } }
  fs.writeFileSync(f.ledgerFile, JSON.stringify(doc))
  f.nativeInbox.set('session-manager', [])
  const reporter2 = f.makeReporter()
  await reporter2.scan()
  assert.equal(manager.injected.length, 0, '不确定窗口不重发')
  assert.equal(reporter2.list({ spaceId: f.spaceId }).find(r => r.idempotencyKey === otherId).status, 'unverified')
})

test('主管 agent 回合中 pending 安静等待不丢弃，空闲后送达一次且信封不重复', async t => {
  const f = setup(t)
  await f.exchange.submitExchange({ spaceId: f.spaceId, exchangeId: 'ex-busy-mgr', fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'scope-request', message: '范围外改动' })
  const manager = f.agents.get('session-manager')
  manager.status = 'running'
  const reporter = f.makeReporter()
  assert.equal((await reporter.scan()).delivered.length, 0)
  assert.equal(manager.injected.length, 0)
  assert.equal(reporter.list({ spaceId: f.spaceId })[0].status, 'pending')
  manager.status = 'idle'
  assert.equal((await reporter.scan()).delivered.length, 1)
  assert.equal(manager.injected.length, 1)
  await reporter.scan()
  assert.equal(manager.injected.length, 1)
})
