import { resumeManagement } from '../resume-management.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openFinalMergeStore } from '../../plugin/dsh-ghost-hive/lib/final-merge-store.js'
import { createExchangeService } from '../../plugin/dsh-ghost-hive/lib/exchange.js'
import { createKeyReportingService, collectKeyReportCandidates, formatKeyReportEnvelope, formatKeyReportSummary, KEY_REPORT_PREFIX, KEY_REPORT_SOURCE_KIND } from '../../plugin/dsh-ghost-hive/lib/reporting/key-reporting.js'

const OWNER = 'acme-org'
const REPO = 'service'
const REPO_KEY = `github.com/${OWNER}/${REPO}`
const SHA_A = 'a'.repeat(40)
const SHA_B1 = '1'.repeat(40)
const HOST_MODULES = '/Applications/Ghost DSH Station.app/Contents/Resources/node_modules'
const pluginDir = path.resolve(import.meta.dirname, '../../plugin/dsh-ghost-hive')

function issueBody(number, title) {
  return { url: `https://github.com/${OWNER}/${REPO}/issues/${number}`, title, state: 'OPEN', labels: [], bodyExcerpt: title, bodyTruncated: false, updatedAt: '2026-12-26T00:00:00.000Z' }
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-key-reg-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openHiveStore(path.join(root, 'spaces.json'))
  const space = store.createSpace({ name: 'M3 回归空间' })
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
  for (const [number, sessionId, worktreePath] of [[34, 'session-exec-a', worktreeA], [35, 'session-exec-b', worktreeB]]) {
    const { record } = executionStore.acquireSeat({ space, intake: { repoKey: REPO_KEY, host: 'github.com', owner: OWNER, repo: REPO, number }, slot: { slotId: `slot-${number}`, status: 'granted', spaceId: space.id, issueKey: `${REPO_KEY}#${number}` } })
    executionStore.update(record.id, next => {
      next.sessionId = sessionId
      next.originalSessionId = sessionId
      next.sessions = [{ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: `ws-wt-${number}` }]
      next.worktreePath = worktreePath
      next.branch = `issue/${number}`
      next.status = 'settled'
    })
  }
  const mainRef = { repoKey: REPO_KEY, host: 'github.com', owner: OWNER, repo: REPO, number: 100 }
  intakeStore.takeOver({ space, ref: mainRef, sessionId: 'session-manager', startRequested: true, issue: issueBody(100, 'M3 主单'), claimMainSession: true })
  intakeStore.takeOver({ space, ref: { ...mainRef, number: 34 }, sessionId: 'session-exec-a', startRequested: true, issue: issueBody(34, '子单 34'), claimMainSession: false })
  intakeStore.takeOver({ space, ref: { ...mainRef, number: 35 }, sessionId: 'session-exec-b', startRequested: true, issue: issueBody(35, '子单 35'), claimMainSession: false })
  const agents = new Map([['session-manager', { id: 'session-manager', status: 'idle', injected: [], inject(message) { this.injected.push(message) } }]])
  const ctx = {
    workspaceRegistry: {
      get(id) {
        const all = this.list()
        return all.find(item => item.id === id)
      },
      list() {
        return [
          { id: 'ws-main', title: 'ws-main', path: mainPath, sessionIds: ['session-owner', 'session-manager'] },
          { id: 'ws-wt-34', title: 'wt-a', path: worktreeA, sessionIds: ['session-exec-a'] },
          { id: 'ws-wt-35', title: 'wt-b', path: worktreeB, sessionIds: ['session-exec-b'] },
        ]
      },
    },
    sessionController: {
      async events() { return { records: [] } },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [{ sessionId: 'session-manager' }] } },
    },
    agents: { get: id => agents.get(id) },
    sessions: { get: id => id === 'session-manager' ? { id } : undefined },
    get(name) { return this[name] },
    on() { return () => {} },
    emit() {},
    effect(fn) { fn() },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }
  const stateDir = path.join(root, 'state')
  const exchange = createExchangeService({ ctx, store, stateDir, executionStore, intakeStore })
  const ledgerFile = path.join(stateDir, 'key-reports.json')
  const gate = { active: true }
  const makeReporter = (extra = {}) => createKeyReportingService({
    ctx, stateDir, store, intakeStore, exchange,
    lifecycle: { canAct: () => gate.active }, ...extra,
  })
  async function addScopeBlocker() {
    const blocker = await exchange.submitExchange({
      spaceId: space.id, exchangeId: `ex-blocker-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      fromSessionId: 'session-exec-a', target: 'session-exec-b', kind: 'scope-request', message: '越界改动需主管决定',
    })
    assert.equal(blocker.escalated, true)
    return blocker
  }
  return { root, stateDir, store, space, spaceId: space.id, intakeStore, exchange, agents, ctx, ledgerFile, gate, makeReporter, addScopeBlocker }
}

async function scopeCandidate(f) {
  const cands = await collectKeyReportCandidates({ spaceId: f.spaceId, store: f.store, intakeStore: f.intakeStore, exchange: f.exchange })
  const candidate = cands.find(c => c.kind === 'blocker')
  assert.ok(candidate, '应派生关键阻塞候选')
  return candidate
}

test('返修 1：pending 重试先落 sending 封条再投递，成功后 delivered 返回 idempotencyKey 而非 undefined', async t => {
  const f = setup(t)
  await f.addScopeBlocker()
  const candidate = await scopeCandidate(f)
  const now = new Date().toISOString()
  fs.mkdirSync(f.stateDir, { recursive: true })
  fs.writeFileSync(f.ledgerFile, JSON.stringify({
    version: 1,
    reports: {
      [candidate.idempotencyKey]: {
        ...candidate,
        envelope: formatKeyReportEnvelope(candidate), summary: formatKeyReportSummary(candidate),
        sessionId: 'session-manager', status: 'pending', deliveredAt: null, error: 'mid-turn', firstSeenAt: now, sealedAt: now, updatedAt: now,
      },
    },
  }, null, 2))
  const manager = f.agents.get('session-manager')
  const origInject = manager.inject.bind(manager)
  let sealSeenAtInject = null
  manager.inject = message => {
    const disk = JSON.parse(fs.readFileSync(f.ledgerFile, 'utf8'))
    sealSeenAtInject = disk.reports[candidate.idempotencyKey]?.status ?? null
    origInject(message)
  }
  const reporter = f.makeReporter()
  const first = await reporter.scan()
  assert.equal(sealSeenAtInject, 'sending', '重试投递瞬间磁盘台账必须先落 sending 封条')
  assert.deepEqual(first.delivered, [candidate.idempotencyKey], '重试成功 delivered 必须返回 idempotencyKey')
  assert.deepEqual(first.retried, [candidate.idempotencyKey])
  assert.equal(manager.injected.length, 1)
  const second = await reporter.scan()
  assert.deepEqual(second.delivered, [])
  assert.equal(manager.injected.length, 1, '已送达事件绝不重发')
})

test('主管离开工作区后不注入也不误记已送达', async t => {
  const f = setup(t)
  await f.addScopeBlocker()
  const manager = f.agents.get('session-manager')
  f.ctx.agents.get = () => undefined
  f.ctx.sessionController.resolveAgent = async () => {
    f.ctx.workspaceRegistry.list = () => []
    return { agent: manager }
  }
  await f.makeReporter().scan()
  assert.equal(manager.injected.length, 0)
  assert.equal(fs.existsSync(f.ledgerFile), false)
})

test('返修 2a：预检 resolveAgent 期间 Hive 停用，零写入且重启后不残留误封条，恢复后正常送达一次', async t => {
  const f = setup(t)
  await f.addScopeBlocker()
  const manager = f.agents.get('session-manager')
  const origGet2a = f.ctx.agents.get
  const origResolve2a = f.ctx.sessionController.resolveAgent
  f.ctx.agents.get = () => undefined
  f.ctx.sessionController.resolveAgent = sessionId => new Promise(resolve => {
    setTimeout(() => { f.gate.active = false; resolve({ agent: manager }) }, 5)
  })
  const reporter = f.makeReporter()
  await reporter.scan()
  assert.equal(manager.injected.length, 0, '停用门禁返回 cancelled-disabled 时未调用 inject')
  assert.equal(fs.existsSync(f.ledgerFile), false, '门禁在封条前失效应零写入，不生成误封条台账')
  // 停用期间再次扫描同样零写入
  await reporter.scan()
  assert.equal(fs.existsSync(f.ledgerFile), false)

  f.ctx.agents.get = origGet2a
  f.ctx.sessionController.resolveAgent = origResolve2a
  f.gate.active = true
  const restored = f.makeReporter()
  const recovered = await restored.scan()
  assert.equal(recovered.delivered.length, 1, '恢复后首次扫描应正常送达，不得因残留 sending 被标 unverified')
  assert.equal(manager.injected.length, 1)
  await restored.scan()
  assert.equal(manager.injected.length, 1, '恢复后重扫不重复投递')
})

test('返修 2b：预检 resolveAgent 期间空间暂停，零写入，恢复 active 后正常送达一次', async t => {
  const f = setup(t)
  await f.addScopeBlocker()
  const manager = f.agents.get('session-manager')
  const origGet2b = f.ctx.agents.get
  const origResolve2b = f.ctx.sessionController.resolveAgent
  f.ctx.agents.get = () => undefined
  f.ctx.sessionController.resolveAgent = sessionId => new Promise(resolve => {
    setTimeout(() => { f.store.setSpaceLifecycle({ spaceId: f.spaceId, state: 'paused' }); resolve({ agent: manager }) }, 5)
  })
  await f.makeReporter().scan()
  assert.equal(manager.injected.length, 0)
  assert.equal(fs.existsSync(f.ledgerFile), false)

  f.ctx.agents.get = origGet2b
  f.ctx.sessionController.resolveAgent = origResolve2b
  f.store.setSpaceLifecycle({ spaceId: f.spaceId, state: 'active' })
  const restored = f.makeReporter()
  const recovered = await restored.scan()
  assert.equal(recovered.delivered.length, 1)
  assert.equal(manager.injected.length, 1)
})

test('返修 2c：sealing 后 attemptNoticeDelivery 内返回 cancelled-disabled，回滚封条且恢复后送达一次', async t => {
  const f = setup(t)
  await f.addScopeBlocker()
  const manager = f.agents.get('session-manager')
  const origWrite = fs.writeFileSync
  let armed = true
  fs.writeFileSync = function (target, ...args) {
    const out = origWrite.call(this, target, ...args)
    if (armed && String(target).startsWith(f.ledgerFile)) {
      armed = false
      queueMicrotask(() => { f.gate.active = false })
    }
    return out
  }
  t.after(() => { fs.writeFileSync = origWrite })
  await f.makeReporter().scan()
  fs.writeFileSync = origWrite
  assert.equal(manager.injected.length, 0)
  // 恢复门禁后用全新实例（从磁盘读）扫描：不得误标 unverified 丢事件
  f.gate.active = true
  const restored = f.makeReporter()
  const recovered = await restored.scan()
  assert.equal(recovered.delivered.length, 1, 'cancelled-disabled 回滚后恢复扫描应送达，不得变 unverified')
  assert.equal(manager.injected.length, 1)
  await restored.scan()
  assert.equal(manager.injected.length, 1)
})

test('返修 3：exchange 工单键兼容三段 github.com/owner/repo#N 与两段 owner/repo#N', async t => {
  const f = setup(t)
  const fakeExchange = {
    getStatus: () => ({
      exchanges: [
        { exchangeId: 'ex-3seg', kind: 'scope-request', ticket: `github.com/${OWNER}/${REPO}#34`, originRepoKey: REPO_KEY, message: '三段规范键', escalation: { escalationId: 'esc-3', reason: 'out-of-scope' } },
        { exchangeId: 'ex-2seg', kind: 'scope-request', ticket: `${OWNER}/${REPO}#35`, originRepoKey: REPO_KEY, message: '两段键', escalation: { escalationId: 'esc-2', reason: 'out-of-scope' } },
      ],
    }),
  }
  const cands = await collectKeyReportCandidates({ spaceId: f.spaceId, store: f.store, intakeStore: f.intakeStore, exchange: fakeExchange })
  const blockers = cands.filter(c => c.kind === 'blocker')
  assert.deepEqual(blockers.map(c => c.number).sort(), [34, 35])
  for (const c of blockers) {
    assert.equal(c.repo, REPO_KEY)
    assert.equal(c.shortRepo, `${OWNER}/${REPO}`)
  }
  const reporter = f.makeReporter({ exchange: fakeExchange })
  const sent = await reporter.scan()
  assert.equal(sent.delivered.length, 2, '三段与两段工单键都应实际送达主管')
  assert.equal(f.agents.get('session-manager').injected.length, 2)
})

function approveFinalMerge(finalMergeStore, spaceId, number, releaseId = 'rel-1') {
  return finalMergeStore.approve({
    spaceId,
    intake: { repoKey: REPO_KEY, number },
    releaseId,
    candidate: { commit: SHA_A },
    target: { branch: 'main', head: SHA_B1, verifiedAt: new Date().toISOString() },
    approvedBy: 'alice',
    instruction: '批准将精确候选合入正式分支并关单',
    source: { kind: 'native-user-turn', sessionId: 'session-manager', seq: 7, at: new Date().toISOString() },
  })
}

test('返修 4a：单仓直提只汇报 confirmed closed 终态（approved/merged未关单/superseded 均不报），带完整仓库/工单/PR/合入证据', async t => {
  const f = setup(t)
  const finalMergeStore = openFinalMergeStore(path.join(f.stateDir, 'final-merges.json'))
  const r1 = approveFinalMerge(finalMergeStore, f.spaceId, 34)
  const r2 = approveFinalMerge(finalMergeStore, f.spaceId, 35, 'rel-2')
  finalMergeStore.approve({
    spaceId: f.spaceId, intake: { repoKey: REPO_KEY, number: 35 }, releaseId: 'rel-2b', supersedes: r2.id,
    candidate: { commit: SHA_A }, target: { branch: 'main', head: SHA_B1, verifiedAt: new Date().toISOString() },
    approvedBy: 'alice', instruction: '新候选取代旧候选', source: { kind: 'native-user-turn', sessionId: 'session-manager', seq: 9, at: new Date().toISOString() },
  })

  const reporter = f.makeReporter({ finalMergeStore })
  assert.deepEqual((await reporter.scan()).delivered, [], 'approved/superseded 不应汇报')
  assert.equal(r1.status, 'approved')

  finalMergeStore.recordReceipt(r1.id, { state: 'confirmed', phase: 'merge', prNumber: 55, prUrl: `https://github.com/${OWNER}/${REPO}/pull/55`, head: SHA_A, base: SHA_B1, eventId: 'merge-ev-1', detail: '已合入' })
  assert.deepEqual((await reporter.scan()).delivered, [], '仅 merged 尚未确认关单时不报最终交付结论')

  finalMergeStore.recordReceipt(r1.id, { state: 'confirmed', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, eventId: 'close-ev-1', detail: '已确认关单' })
  const closed = finalMergeStore.getById(r1.id)
  assert.equal(closed.status, 'closed')

  const sent = await reporter.scan()
  assert.equal(sent.delivered.length, 1)
  const row = reporter.list({ spaceId: f.spaceId })[0]
  assert.equal(row.kind, 'delivery')
  assert.equal(row.repo, REPO_KEY)
  assert.equal(row.number, 34)
  assert.equal(row.shortRepo, `${OWNER}/${REPO}`)
  assert.equal(row.url, issueBody(34).url)
  assert.equal(row.evidence.mergeHeadAfter, SHA_A)
  assert.equal(row.evidence.closeEventId, 'close-ev-1')
  assert.ok(row.evidence.refs.includes(`https://github.com/${OWNER}/${REPO}/pull/55`))
  assert.ok(row.evidence.refs.includes('close:close-ev-1'))
  const manager = f.agents.get('session-manager')
  assert.equal(manager.injected.length, 1)
  assert.equal(manager.injected[0].source.kind, KEY_REPORT_SOURCE_KIND)
  assert.ok(manager.injected[0].content[0].text.startsWith(KEY_REPORT_PREFIX))
  await reporter.scan()
  assert.equal(manager.injected.length, 1, '同终态不重复汇报')
})

for (const archived of [false, true]) test('存档=' + archived + ' 返修 4b：真实插件入口 index.js apply 把 finalMergeStore 接入 keyReporting 并向主管投递单仓终态', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-key-fm-entry-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const stateDir = path.join(tmp, 'state')
  fs.mkdirSync(stateDir, { recursive: true })


  // 预置真实磁盘台账：spaces.json / intakes.json / final-merges.json（路径与 index.js 一致）
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = store.createSpace({ name: '入口单仓空间' })
  const mainPath = path.join(tmp, 'main')
  fs.mkdirSync(mainPath, { recursive: true })
  store.bindWorkspace({
    spaceId: space.id, workspace: { id: 'ws-main', title: 'main', path: mainPath },
    repoFacts: {
      gitRoot: mainPath, repoName: REPO,
      remote: { name: 'origin', url: `https://github.com/${OWNER}/${REPO}.git`, host: 'github.com', owner: OWNER, repo: REPO },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  store.setOwnerSession({ spaceId: space.id, sessionId: 'session-owner', workspaceId: 'ws-main' })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  intakeStore.takeOver({ space, ref: { repoKey: REPO_KEY, host: 'github.com', owner: OWNER, repo: REPO, number: 34 }, sessionId: 'session-exec-a', startRequested: true, issue: issueBody(34, '子单 34'), claimMainSession: false })
  intakeStore.takeOver({ space, ref: { repoKey: REPO_KEY, host: 'github.com', owner: OWNER, repo: REPO, number: 100 }, sessionId: 'session-manager', startRequested: true, issue: issueBody(100, '主单'), claimMainSession: true })
  const finalMergeStore = openFinalMergeStore(path.join(stateDir, 'final-merges.json'))
  const fm = approveFinalMerge(finalMergeStore, space.id, 34)
  finalMergeStore.recordReceipt(fm.id, { state: 'confirmed', phase: 'merge', prNumber: 88, prUrl: `https://github.com/${OWNER}/${REPO}/pull/88`, head: SHA_A, base: SHA_B1, eventId: 'm-88', detail: 'merged' })
  finalMergeStore.recordReceipt(fm.id, { state: 'confirmed', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, eventId: 'c-88', detail: 'closed' })

  if (archived) {
    const issueKey = REPO_KEY + '#34'
    const records = ['execution', 'review', 'delivery'].map((node, i) => ({
      workKey: 'wr-' + String(i + 1).padStart(16, '0'), issueKey, spaceId: space.id, node,
      ref: { key: issueKey, repoKey: REPO_KEY }, status: 'verified', markdown: 'ghost-hive-work-record v1 issue=' + issueKey,
      ...(node === 'delivery' ? { action: 'merge', receiptId: fm.id + ':' + SHA_A, source: { hostAction: { success: true } } } : {}),
    }))
    fs.writeFileSync(path.join(stateDir, 'work-records.json'), JSON.stringify({ version: 1, records }))
  }
  const pkgCopy = path.join(tmp, 'pkg')
  fs.cpSync(pluginDir, pkgCopy, { recursive: true, filter: source => path.basename(source) !== 'node_modules' })
  fs.symlinkSync(HOST_MODULES, path.join(pkgCopy, 'node_modules'), 'dir')
  const mod = await import(pathToFileURL(path.join(pkgCopy, 'index.js')).href)

  const noop = () => {}
  const managerAgent = { id: 'session-manager', status: 'idle', injected: [], inject(msg) { this.injected.push(msg) } }
  const tools = []
  const commands = []
  const ctx = {
    get: name => ctx[name],
    on: noop,
    emit: noop,
    effect: fn => { fn() },
    reflect: { provide: noop },
    inject: (_deps, cb) => cb(ctx),
    tools: { register: def => tools.push(def) },
    commands: { register: def => commands.push(def) },
    userQuestions: { ask: async () => ({ answers: [{ id: 'confirm', selected: ['取消'] }] }) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { get: id => id === 'ws-main' ? { id: 'ws-main', sessionIds: ['session-owner', 'session-manager'] } : undefined, list: () => [{ id: 'ws-main', sessionIds: ['session-owner', 'session-manager'] }] },
    sessionController: { events: async () => ({ records: [] }), resolveAgent: async id => ({ agent: id === 'session-manager' ? managerAgent : null }), list: async () => ({ items: [{ sessionId: 'session-manager' }] }) },
    sessions: { get: id => id === 'session-manager' ? { id: 'session-manager' } : undefined },
    agents: { get: id => id === 'session-manager' ? managerAgent : undefined },
    permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
  }
  const result = mod.apply(ctx, { stateDir })
  await resumeManagement(tools.find(def => def.name === 'hive_lifecycle'), 'session-manager', mainPath)
  t.after(() => { result?.keyReporting?.dispose?.() })
  const scan = await result.keyReporting.scan()
  if (!archived) {
    assert.equal(scan.delivered.length, 0)
    assert.equal(managerAgent.injected.length, 0)
    return
  }
  assert.equal(scan.delivered.length, 1, 'index.js 必须把 finalMergeStore 传入 keyReporting，使单仓 closed 终态可被扫描投递')
  assert.equal(managerAgent.injected.length, 1)
  const text = managerAgent.injected[0].content[0].text
  assert.ok(text.includes(REPO_KEY) && text.includes('"number":34') && text.includes('pull/88'))
})

test('返修 5：lib/clear-data.js 以换行符结尾', () => {
  const text = fs.readFileSync(path.resolve(pluginDir, 'lib/clear-data.js'), 'utf8')
  assert.equal(text.endsWith('\n'), true)
})
