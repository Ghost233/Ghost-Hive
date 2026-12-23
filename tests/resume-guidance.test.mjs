import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseAcceptanceItems, fingerprintOf, hasNewEvidence, commitProgressOf, classifyResume, planResume, buildResumePrompt, resumeDispatchMetadata } from '../plugin/dsh-ghost-hive/lib/resume-guidance.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openCapacityBackfill } from '../plugin/dsh-ghost-hive/lib/scheduler.js'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'

const REPO = 'github.com/acme-org/service-alpha'
const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)

const BODY = [
  '## 验收标准',
  '',
  '- [x] 第一项已完成',
  '- [ ] 第二项待做',
  '- [ ] 第三项待做',
].join('\n')

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-resume-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeIntake(overrides = {}) {
  return {
    repoKey: REPO,
    number: 7,
    spaceId: 'space-a',
    spaceName: '工作',
    title: '续做验收工单',
    issueState: 'OPEN',
    issueUpdatedAt: '2026-12-21T00:00:00.000Z',
    bodyExcerpt: BODY,
    bodyTruncated: false,
    startIntent: { requested: true },
    queue: { ready: true },
    ...overrides,
  }
}

function makeRecord(store, intake, overrides = {}) {
  const { record } = store.acquireSeat({
    space: { id: intake.spaceId, name: intake.spaceName },
    intake,
    slot: { slotId: 'slot-1', status: 'granted', spaceId: intake.spaceId, issueKey: REPO + '#' + intake.number },
  })
  store.update(record.id, next => {
    next.worktreePath = '/tmp/worktree-7'
    next.branch = 'issue/7'
    next.baseCommit = BASE
    next.deliveries.push({ id: 'd1', sessionId: 'sess-1', requestedAt: '2026-12-21T01:00:00.000Z', acceptedAt: '2026-12-21T01:00:01.000Z', userSeq: 3, turn: 1, endSeq: 9, endKind: 'completed', status: 'observed', error: null })
    next.seats.at(-1).deliveryId = 'd1'
  })
  const released = store.releaseSeat(record.id, { reason: 'settled' })
  return store.update(released.record.id, () => {})
}

test('parseAcceptanceItems reads only the acceptance heading and skips fenced blocks', () => {
  const items = parseAcceptanceItems(BODY)
  assert.equal(items.length, 3)
  assert.deepEqual(items.map(item => item.done), [true, false, false])
  const withNoise = [
    '## 复现步骤',
    '- [x] 普通清单不算验收',
    '## 验收标准',
    '- [ ] 真验收项',
    '```md',
    '- [x] fenced 样例不算',
    '```',
    '## 其它',
    '- [x] 标题外也不算',
  ].join('\n')
  const filtered = parseAcceptanceItems(withNoise)
  assert.deepEqual(filtered.map(item => ({ text: item.text, done: item.done })), [{ text: '真验收项', done: false }])
  assert.deepEqual(parseAcceptanceItems('没有标题\n- [x] 无验收标题'), [])
})

test('fingerprintOf only moves on real commits and checked acceptance growth', () => {
  const a = fingerprintOf({ headCommit: BASE, checkedCount: 0 })
  assert.equal(a, fingerprintOf({ headCommit: BASE, checkedCount: 0 }))
  assert.notEqual(a, fingerprintOf({ headCommit: HEAD, checkedCount: 0 }))
  assert.notEqual(a, fingerprintOf({ headCommit: BASE, checkedCount: 1 }))
  // 时间戳不再是证据信号
  assert.equal(a, fingerprintOf({ headCommit: BASE, checkedCount: 0, issueUpdatedAt: 't0' }))
})

test('hasNewEvidence: timestamps and unreadable heads never count as progress', () => {
  assert.equal(hasNewEvidence({ headCommit: HEAD, baseCommit: BASE, checkedCount: 1, baselineChecked: 1 }), true)
  assert.equal(hasNewEvidence({ headCommit: BASE, baseCommit: BASE, checkedCount: 2, baselineChecked: 1 }), true)
  assert.equal(hasNewEvidence({ headCommit: BASE, baseCommit: BASE, checkedCount: 1, baselineChecked: 1 }), false)
  // 同一 HEAD、仅时间戳变化：无进展
  assert.equal(hasNewEvidence({ headCommit: BASE, baseCommit: BASE, checkedCount: 1, baselineChecked: 1, issueUpdatedAt: 't9' }), false)
  // HEAD 不可读（null）与 base 比较：未知不算进展
  assert.equal(hasNewEvidence({ headCommit: null, baseCommit: BASE, checkedCount: 1, baselineChecked: 1 }), false)
  // 勾选数未增长：无进展
  assert.equal(hasNewEvidence({ headCommit: HEAD, baseCommit: BASE, checkedCount: 1, baselineChecked: 1 }), true)
})

test('classifyResume: completed when the issue is closed', () => {
  const result = classifyResume({ record: {}, intake: makeIntake({ issueState: 'CLOSED' }), evidence: {} })
  assert.equal(result.state, 'completed')
})

test('classifyResume: completed when every acceptance item is checked', () => {
  const body = BODY.replace('- [ ] 第二项待做', '- [x] 第二项待做').replace('- [ ] 第三项待做', '- [x] 第三项待做')
  const result = classifyResume({ record: {}, intake: makeIntake({ bodyExcerpt: body }), evidence: { body } })
  assert.equal(result.state, 'completed')
  assert.equal(result.reason, '验收项已全部勾选')
})

test('classifyResume: waiting-dependency when a declared prerequisite artifact is not ready', () => {
  const intake = makeIntake({
    plan: { version: 1, items: [{ key: REPO + '#7', included: true, executableScope: 'ready', dependencyDetails: [{ key: REPO + '#9', repoKey: REPO, number: 9, status: 'waiting', blockers: ['产物未发布'] }] }] },
  })
  const result = classifyResume({ record: {}, intake, evidence: { headCommit: HEAD } })
  assert.equal(result.state, 'waiting-dependency')
  assert.match(result.reason, /等待产物/)
})

test('classifyResume: stopped when the delivered round did not end completed', () => {
  const record = { deliveries: [{ status: 'observed', endKind: 'stopped' }], baseCommit: BASE }
  const result = classifyResume({ record, intake: makeIntake(), evidence: { headCommit: HEAD } })
  assert.equal(result.state, 'stopped')
})

test('classifyResume: an accepted-but-unended latest round never resumes, even with a new HEAD', () => {
  const record = {
    deliveries: [
      { status: 'observed', endKind: 'completed' },
      { status: 'accepted', endKind: null },
    ],
    baseCommit: BASE,
  }
  const result = classifyResume({ record, intake: makeIntake(), evidence: { headCommit: HEAD } })
  assert.equal(result.state, 'waiting-decision')
  assert.match(result.reason, /未确认|不明|等待/)
})

test('classifyResume: waiting-decision on pending input and on missing acceptance list', () => {
  const record = { deliveries: [{ status: 'observed', endKind: 'completed' }], baseCommit: BASE }
  const pending = classifyResume({ record, intake: makeIntake(), evidence: { headCommit: HEAD, pendingInput: ['confirm'] } })
  assert.equal(pending.state, 'waiting-decision')
  const noList = classifyResume({ record, intake: makeIntake({ bodyExcerpt: '随便写写，没有验收标题', bodyTruncated: false }), evidence: { headCommit: HEAD } })
  assert.equal(noList.state, 'waiting-decision')
})

test('classifyResume: same HEAD with only a timestamp change is not new evidence', () => {
  const record = { deliveries: [{ status: 'observed', endKind: 'completed' }], baseCommit: BASE }
  const result = classifyResume({
    record,
    intake: makeIntake({ issueUpdatedAt: '2026-12-21T00:00:00.000Z' }),
    evidence: { headCommit: BASE, issueUpdatedAt: '2026-12-22T09:00:00.000Z' },
  })
  assert.equal(result.state, 'no-evidence')
})

test('classifyResume: an unreadable HEAD keeps the round unverified (待核实), not resumable', () => {
  const record = { deliveries: [{ status: 'observed', endKind: 'completed' }], baseCommit: BASE }
  const result = classifyResume({ record, intake: makeIntake(), evidence: { headCommit: null } })
  assert.equal(result.state, 'waiting-decision')
  assert.match(result.reason, /待核实/)
})

test('classifyResume: no-evidence repeats are never re-prompted', () => {
  const record = { deliveries: [{ status: 'observed', endKind: 'completed' }], baseCommit: BASE, resume: { fingerprint: fingerprintOf({ headCommit: HEAD, checkedCount: 1 }), attempts: 1, deliveryId: 'hive-resume-7-1', at: '2026-12-21T02:00:00.000Z', checkedCount: 1, headCommit: HEAD } }
  const same = classifyResume({ record, intake: makeIntake(), evidence: { headCommit: HEAD } })
  assert.equal(same.state, 'no-evidence')
})

test('classifyResume: resumable only with new evidence and remaining acceptance', (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const intake = makeIntake()
  const record = makeRecord(store, intake)
  const result = classifyResume({ record, intake, evidence: { headCommit: HEAD, commitProgress: 'advanced' } })
  assert.equal(result.state, 'resumable')
  assert.deepEqual(result.acceptance.remaining, ['第二项待做', '第三项待做'])
  const idle = classifyResume({ record, intake, evidence: { headCommit: BASE } })
  assert.equal(idle.state, 'no-evidence')
})

test('planResume returns a fresh stable delivery key and a three-section prompt', (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const intake = makeIntake()
  const record = makeRecord(store, intake)
  const plan = planResume({ record, intake, evidence: { headCommit: HEAD, commitProgress: 'advanced' } })
  assert.equal(plan.action, 'resume')
  assert.equal(plan.deliveryId, 'hive-resume-7-1')
  const prompt = plan.instruction
  assert.match(prompt, /^\[HIVE-RESUME issue=/)
  assert.match(prompt, /有效成果：/)
  assert.match(prompt, /剩余验收：/)
  assert.match(prompt, /阻塞：/)
  assert.match(prompt, /✅ 第一项已完成/)
  assert.match(prompt, /☐ 第二项待做/)
  const sectionCount = (prompt.match(/^(有效成果|剩余验收|阻塞)：$/gm) ?? []).length
  assert.equal(sectionCount, 3)
  const retry = planResume({ record, intake, evidence: { headCommit: HEAD, commitProgress: 'advanced' } })
  assert.equal(retry.deliveryId, 'hive-resume-7-1')
  const advanced = planResume({ record: { ...record, resume: resumeDispatchMetadata({ classification: plan, deliveryId: plan.deliveryId, attempts: 0 }) }, intake, evidence: { headCommit: 'c'.repeat(40), commitProgress: 'advanced' } })
  assert.equal(advanced.deliveryId, 'hive-resume-7-2')
})

test('buildResumePrompt never claims a test failure without explicit failed-test evidence', (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const intake = makeIntake({ bodyExcerpt: '## 验收标准\n- [ ] 只有一项', bodyTruncated: false })
  const record = makeRecord(store, intake)
  const plan = planResume({ record, intake, evidence: { headCommit: HEAD, commitProgress: 'advanced' } })
  assert.doesNotMatch(plan.instruction, /测试失败/)
  assert.doesNotMatch(plan.instruction, /未达标/)
})

test('the execution store persists resume guidance metadata', (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const intake = makeIntake()
  const record = makeRecord(store, intake)
  const plan = planResume({ record, intake, evidence: { headCommit: HEAD, commitProgress: 'advanced' } })
  store.update(record.id, next => { next.resume = resumeDispatchMetadata({ classification: plan, deliveryId: plan.deliveryId, attempts: 0 }) })
  const reread = openExecutionStore(path.join(dir, 'executions.json'))
  assert.equal(reread.getByIssue(REPO, 7).resume.deliveryId, 'hive-resume-7-1')
  assert.throws(() => store.update(record.id, next => { next.resume = { fingerprint: '' } }), /invalid resume guidance/)
})

test('backfill: settled rounds are re-queued only with a resume plan, else keep distinct skip reasons', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const intakes = [
    makeIntake({ number: 1, bodyExcerpt: '## 验收标准\n- [x] 已完成项\n- [ ] 剩余项', bodyTruncated: false }),
    makeIntake({ number: 2, bodyExcerpt: '## 验收标准\n- [ ] 待办项', bodyTruncated: false }),
    makeIntake({ number: 3, bodyExcerpt: '## 验收标准\n- [ ] 依赖项', bodyTruncated: false, plan: { version: 1, items: [{ key: REPO + '#3', included: true, executableScope: 'ready', dependencyDetails: [{ key: REPO + '#9', repoKey: REPO, number: 9, status: 'waiting' }] }] } }),
    makeIntake({ number: 4, bodyExcerpt: '## 验收标准\n- [ ] 停止项', bodyTruncated: false }),
  ]
  const records = intakes.map(intake => makeRecord(store, intake))
  store.update(records[3].id, next => { next.deliveries[0].endKind = 'stopped' })
  // #1 settles with no new commit; #2/#3/#4 present new-commit evidence.
  const headByNumber = new Map([[1, BASE], [2, HEAD], [3, HEAD], [4, HEAD]])
  const progressByNumber = new Map([[1, 'same'], [2, 'advanced'], [3, 'advanced'], [4, 'advanced']])
  const calls = []
  const backfill = openCapacityBackfill({
    intakeStore: { listTakeovers: () => intakes },
    executionStore: store,
    dispatch: async args => { calls.push(args) },
    capacity: 10,
    resolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
    resumeOf: (entry, intakeRecord, executionRecord) => planResume({ record: executionRecord, intake: intakeRecord, evidence: { headCommit: headByNumber.get(intakeRecord.number) ?? BASE, commitProgress: progressByNumber.get(intakeRecord.number) ?? 'same' } }),
  })
  const result = await backfill.tick()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].deliveryId, 'hive-resume-2-1')
  assert.match(calls[0].instruction, /\[HIVE-RESUME/)
  assert.equal(calls[0].resume.deliveryId, 'hive-resume-2-1')
  const skipped = Object.fromEntries(result.skipped.map(item => [item.key, item.reason]))
  assert.equal(skipped[REPO + '#1'], 'no-evidence')
  assert.equal(skipped[REPO + '#3'], 'waiting-dependency')
  assert.equal(skipped[REPO + '#4'], 'stopped')
})

test('backfill without a resumeOf screener keeps the T20b completed behavior', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const intakes = [makeIntake({ number: 1 }), makeIntake({ number: 2 })]
  makeRecord(store, intakes[0])
  const calls = []
  const backfill = openCapacityBackfill({
    intakeStore: { listTakeovers: () => intakes },
    executionStore: store,
    dispatch: async args => { calls.push(args) },
    capacity: 10,
    resolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
  })
  const result = await backfill.tick()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].intake.repoKey + '#' + calls[0].intake.number, REPO + '#2')
  assert.equal(result.skipped.find(item => item.key === REPO + '#1')?.reason, 'completed')
})

// --- capacity-service final verify (lead tightening, item 2) -------------------
// The harness runs the REAL production path: real git checkout, real worktree
// preparation, real dispatch. The loopback session controller only stands in for
// the native session service; fresh issue evidence is injected as complete data.
import { execFileSync } from 'node:child_process'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'

function makeResumeServiceHarness(t, { evidenceError = null, sessionStateError = null, dropSessionInEvidence = false, revokeInEvidence = false } = {}) {
  const dir = tempDir(t)
  const checkout = path.join(dir, 'checkout')
  fs.mkdirSync(checkout)
  const git = args => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(['init', '-b', 'dev'])
  git(['config', 'user.email', 'resume@test.invalid'])
  git(['config', 'user.name', 'Resume Test'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), 'fixture\n')
  git(['add', '-A'])
  git(['commit', '-m', 'base'])
  const baseCommit = git(['rev-parse', 'HEAD'])

  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(dir, 'worktrees.json'))
  const intake = makeIntake({
    number: 7,
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T00:00:00.000Z', sessionId: 'session-main', model: null },
  })
  const space = {
    id: 'space-a',
    name: '工作',
    homeRepoMode: false,
    repo: {
      workspaceId: 'ws-main',
      workspaceTitle: 'checkout',
      workspacePath: checkout,
      repoName: 'service-alpha',
      displayName: 'service-alpha',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      account: { status: 'verified', login: 'probe', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'Owner' },
    },
  }
  const sessions = new Map()
  const created = []
  const prompted = []
  const workspaces = []
  let stateError = sessionStateError
  const sessionController = {
    async create({ workspaceId }) {
      const workspace = workspaces.find(item => item.id === workspaceId)
      const id = 'session-' + (sessions.size + 1)
      sessions.set(id, { id, cwd: workspace?.path ?? null, running: false })
      created.push({ id, workspaceId })
      return { sessionId: id }
    },
    async prompt(request) {
      prompted.push(request)
      sessions.get(request.sessionId).running = false
      return { accepted: true }
    },
    async state({ sessionId }) {
      if (stateError) throw stateError
      const session = sessions.get(sessionId)
      if (!session) { const error = new Error('Session not found'); error.name = 'ApiSessionNotFound'; throw error }
      return { running: session.running, active: true, queue: [], pendingInput: [] }
    },
    async list() {
      return { items: [...sessions.values()].map(session => ({ sessionId: session.id, cwd: session.cwd, running: session.running, agentAvailable: true, blank: false })) }
    },
    async events({ address }) {
      if (!sessions.has(address.sessionId)) { const error = new Error('Session not found'); error.name = 'ApiSessionNotFound'; throw error }
      return { records: [], hasMore: false }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'sessionController') return sessionController
      if (name === 'workspaceRegistry') return {
        list: () => [...workspaces],
        get: id => workspaces.find(item => item.id === id),
        async create(workspacePath, title) { const workspace = { id: 'ws-' + (workspaces.length + 1), path: workspacePath, title, sessionIds: [], attachSession: async id => workspace.sessionIds.push(id) }; workspaces.push(workspace); return workspace },
      }
      if (name === 'agents') return { get: id => ({ id, status: 'idle', whenIdle: async () => {} }) }
      if (name === 'subagents') return { waitForTreeWork: async () => false }
      return undefined
    },
    on() {},
  }
  const { capacityService } = createCapacityService(ctx, {
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: repo => repo.remote.host + '/' + repo.remote.owner + '/' + repo.remote.repo },
    store: { getSpace: () => space },
    intakeStore: { listTakeovers: () => [structuredClone(intake)] },
    executionStore: store,
    worktreeStore,
    nativeServices: () => ({ sessionController, agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: null }),
  }, {
    capacity: 10,
    capacityResolveSpace: () => space,
    capacityExecutionStore: store,
    capacityResumeEvidence: async (targetSpace, targetIntake, targetRecord) => {
      if (dropSessionInEvidence && targetRecord.sessionId) sessions.delete(targetRecord.sessionId)
      if (revokeInEvidence) intake.scope = { state: 'cancelled' }
      if (evidenceError) throw evidenceError
      return { headCommit: currentHead(), issueState: 'OPEN', body: intake.bodyExcerpt }
    },
  })
  const record = () => store.getByIssue(REPO, 7)
  const currentHead = () => {
    const worktree = record()?.worktreePath
    if (!worktree || !fs.existsSync(worktree)) return null
    try { return execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null }
  }
  const commit = message => {
    const worktree = record().worktreePath
    fs.writeFileSync(path.join(worktree, 'progress.txt'), message + '\n')
    execFileSync('git', ['-C', worktree, 'add', '-A'])
    execFileSync('git', ['-C', worktree, 'commit', '-m', message])
    return currentHead()
  }
  // Round 1 settle: mark the delivered round observed + completed and release.
  const settleRound1 = () => {
    const current = record()
    store.update(current.id, next => {
      const delivery = next.deliveries[0]
      delivery.status = 'observed'
      delivery.endKind = 'completed'
    })
    store.releaseSeat(current.id, { reason: 'test-settled' })
  }
  return { store, intake, space, service: capacityService, prompted, created, sessions, record, commit, settleRound1, baseCommit }
}

test('final verify dispatches with the fresh decision key/instruction and records its fingerprint', async (t) => {
  const h = makeResumeServiceHarness(t)
  await h.service.tick()
  h.settleRound1()
  const head = h.commit('feat: real progress')
  const result = await h.service.tick()
  const resumeCall = result.results.find(item => String(item.deliveryId ?? '').startsWith('hive-resume-'))
  assert.ok(resumeCall, 'resume round dispatched: ' + JSON.stringify(result.results))
  assert.equal(resumeCall.deliveryId, 'hive-resume-7-1')
  assert.equal(h.prompted.length, 2)
  assert.equal(h.prompted[1].requestId, 'hive-resume-7-1')
  assert.match(h.prompted[1].content[0].text, /\[HIVE-RESUME/)
  const after = h.record()
  assert.equal(after.resume.deliveryId, 'hive-resume-7-1')
  assert.equal(after.resume.fingerprint, fingerprintOf({ headCommit: head, checkedCount: 1 }))
})

test('final verify waits when evidence reads are blocked instead of falling back to a stale snapshot', async (t) => {
  const h = makeResumeServiceHarness(t, { evidenceError: new Error('gh unavailable') })
  await h.service.tick()
  h.settleRound1()
  h.commit('feat: real progress')
  const result = await h.service.tick()
  const failed = result.results.find(item => !item.ok)
  assert.ok(failed, JSON.stringify(result.results))
  assert.match(failed.error, /resume-screen-changed:evidence-unreadable/)
  assert.equal(h.prompted.length, 1, 'no resume prompt while evidence is unreadable')
  assert.equal(h.created.length, 1, 'no replacement session while waiting')
})

test('an unrecoverable original session never opens a replacement session; explicit recovery is #27', async (t) => {
  const h = makeResumeServiceHarness(t)
  await h.service.tick()
  const firstSession = h.record().sessionId
  h.sessions.delete(firstSession)
  h.settleRound1()
  h.commit('feat: real progress')
  const result = await h.service.tick()
  const failed = result.results.find(item => !item.ok)
  assert.ok(failed, JSON.stringify(result.results))
  assert.match(failed.error, /resume-screen-changed:session-unrecoverable/)
  assert.equal(h.created.length, 1, 'dispatchIssueExecution must not create a replacement session')
  assert.equal(h.prompted.length, 1, 'no resume prompt to a missing session')
})

test('a session lost after the preflight never opens a replacement inside the per-issue lock', async (t) => {
  const h = makeResumeServiceHarness(t, { dropSessionInEvidence: true })
  await h.service.tick()
  h.settleRound1()
  h.commit('feat: real progress')
  const result = await h.service.tick()
  const failed = result.results.find(item => !item.ok)
  assert.ok(failed, JSON.stringify(result.results))
  assert.match(failed.error, /不另开|不可恢复/)
  assert.equal(h.created.length, 1, 'no replacement session inside the lock')
  assert.equal(h.prompted.length, 1, 'no resume prompt sent')
  assert.equal(h.record().seats.at(-1).status, 'released', 'the round seat is returned')
})

test('a held or scope-revoked intake never resumes', async (t) => {
  const h = makeResumeServiceHarness(t)
  await h.service.tick()
  h.settleRound1()
  h.intake.queue.hold = 'scope-revoked'
  h.commit('feat: real progress')
  const result = await h.service.tick()
  assert.equal(result.granted.length, 0)
  assert.equal(result.results.length, 0)
  assert.equal(h.prompted.length, 1, 'held/revoked intake must not receive a resume prompt')
})

test('a cancellation during an asynchronous evidence read invalidates the saved intake snapshot', async (t) => {
  const h = makeResumeServiceHarness(t, { revokeInEvidence: true })
  await h.service.tick()
  h.settleRound1()
  h.commit('feat: real progress')
  const result = await h.service.tick()
  assert.match(result.results[0].error, /resume-screen-changed:revoked-or-held/)
  assert.equal(h.prompted.length, 1)
  assert.equal(h.record().seats.at(-1).status, 'released')
})
// --- lead tightening round 2: ancestry evidence + lock-held session constraint ---

function makeGitFixture(t) {
  const dir = tempDir(t)
  const repo = path.join(dir, 'repo')
  fs.mkdirSync(repo)
  const git = args => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(['init', '-b', 'dev'])
  git(['config', 'user.email', 'ancestry@test.invalid'])
  git(['config', 'user.name', 'Ancestry Test'])
  fs.writeFileSync(path.join(repo, 'f.txt'), '0\n')
  git(['add', '-A'])
  git(['commit', '-m', 'A'])
  const A = git(['rev-parse', 'HEAD'])
  fs.writeFileSync(path.join(repo, 'f.txt'), '1\n')
  git(['add', '-A'])
  git(['commit', '-m', 'B'])
  const B = git(['rev-parse', 'HEAD'])
  fs.writeFileSync(path.join(repo, 'f.txt'), '2\n')
  git(['add', '-A'])
  git(['commit', '-m', 'C'])
  const C = git(['rev-parse', 'HEAD'])
  return { repo, git, A, B, C }
}

test('commitProgressOf: forward advance counts; reset/rewrite/divergence/unknown stay unverified', (t) => {
  const fx = makeGitFixture(t)
  assert.equal(commitProgressOf({ worktreePath: fx.repo, from: fx.A, to: fx.C }), 'advanced')
  assert.equal(commitProgressOf({ worktreePath: fx.repo, from: fx.C, to: fx.C }), 'same')
  // 真实成果回退：reset 到 A 后，相对上次登记的 B 不再是祖先
  fx.git(['reset', '--hard', fx.A])
  assert.equal(commitProgressOf({ worktreePath: fx.repo, from: fx.B, to: fx.A }), 'diverged')
  // 分叉：从 B 拉新分支再提交，与 C 互相不为祖先
  fx.git(['reset', '--hard', fx.C])
  fx.git(['checkout', '-b', 'side', fx.B])
  fs.writeFileSync(path.join(fx.repo, 'side.txt'), 's\n')
  fx.git(['add', '-A'])
  fx.git(['commit', '-m', 'D'])
  const D = fx.git(['rev-parse', 'HEAD'])
  assert.equal(commitProgressOf({ worktreePath: fx.repo, from: fx.C, to: D }), 'diverged')
  // 证据未知：基线或当前不可读、仓库缺失
  assert.equal(commitProgressOf({ worktreePath: fx.repo, from: null, to: D }), 'unknown')
  assert.equal(commitProgressOf({ worktreePath: path.join(fx.repo, 'missing'), from: fx.A, to: D }), 'unknown')
})

test('lead repro: base A, last resume.headCommit=B, HEAD reverted to A, last round observed/completed => NOT resumable', (t) => {
  const fx = makeGitFixture(t)
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const intake = makeIntake({ number: 7 })
  const record = makeRecord(store, intake)
  // 工作树指向真实夹具，起点 A；上次续做登记现场为 B（回退前）。
  store.update(record.id, next => {
    next.worktreePath = fx.repo
    next.baseCommit = fx.A
    next.resume = { fingerprint: fingerprintOf({ headCommit: fx.B, checkedCount: 1 }), headCommit: fx.B, checkedCount: 1, deliveryId: 'hive-resume-7-1', attempts: 1, at: '2026-12-21T02:00:00.000Z' }
  })
  // 当前 HEAD 回退到 A（真实成果被回退）。
  fx.git(['reset', '--hard', fx.A])
  const decision = planResume({ record: store.getByIssue(REPO, 7), intake, evidence: { headCommit: fx.A } })
  assert.notEqual(decision.action, 'resume')
  assert.equal(decision.state, 'waiting-decision')
  assert.match(decision.reason, /待核实|回退/)
  const withMoreChecks = planResume({
    record: store.getByIssue(REPO, 7), intake,
    evidence: { headCommit: fx.A, body: '## 验收\n- [x] A\n- [x] B\n- [ ] C' },
  })
  assert.equal(withMoreChecks.state, 'waiting-decision')
})

test('normal forward progress on the real worktree is resumable; a bare difference without ancestry is not', (t) => {
  const fx = makeGitFixture(t)
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const intake = makeIntake({ number: 7 })
  const record = makeRecord(store, intake)
  store.update(record.id, next => { next.worktreePath = fx.repo; next.baseCommit = fx.A })
  // 真实前进：A -> C，祖先核实通过，生产路径（无 commitProgress 注入）判定可续做
  const forward = planResume({ record: store.getByIssue(REPO, 7), intake, evidence: { headCommit: fx.C } })
  assert.equal(forward.action, 'resume')
  // 回退：C -> B 之后以 C 为基线，不再可续做
  fx.git(['reset', '--hard', fx.B])
  store.update(record.id, next => { next.resume = { fingerprint: 'x', headCommit: fx.C, checkedCount: 1, deliveryId: 'hive-resume-7-1', attempts: 1, at: '2026-12-21T02:00:00.000Z' } })
  const reverted = planResume({ record: store.getByIssue(REPO, 7), intake, evidence: { headCommit: fx.B } })
  assert.notEqual(reverted.action, 'resume')
})
