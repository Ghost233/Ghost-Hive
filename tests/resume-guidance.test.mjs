import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseAcceptanceItems, fingerprintOf, hasNewEvidence, commitProgressOf, classifyResume, planResume, buildResumePrompt, resumeDispatchMetadata, dependencyPlanStateOf, dependencyWaitStampOf, sameDependencyWaitPlan } from '../plugin/dsh-ghost-hive/lib/resume-guidance.js'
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

test('planResume never wakes an executor with an active registered external wait, then resumes after it is released', (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const intake = makeIntake()
  const record = makeRecord(store, intake)
  const evidence = { headCommit: HEAD, commitProgress: 'advanced' }
  const waiting = store.update(record.id, next => {
    next.registeredWait = { active: true, kind: 'external', condition: '等待外部 CI 结果', sessionId: 'sess-1', issueKey: REPO + '#7', registeredAt: '2026-12-21T01:30:00.000Z', resolvedAt: null }
  })
  const blocked = planResume({ record: waiting, intake, evidence })
  assert.equal(blocked.action, 'skip')
  assert.equal(blocked.state, 'waiting-external')
  assert.match(blocked.reason, /等待外部 CI 结果/)
  assert.equal(blocked.deliveryId, undefined)
  assert.equal(blocked.instruction, undefined)
  const released = store.update(record.id, next => { next.registeredWait = { ...next.registeredWait, active: false, resolvedAt: '2026-12-21T01:40:00.000Z' } })
  const resumed = planResume({ record: released, intake, evidence })
  assert.equal(resumed.action, 'resume')
  assert.equal(resumed.state, 'resumable')
  assert.equal(resumed.deliveryId, 'hive-resume-7-1')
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
    multiRepoMode: false,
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

test('planResume: only a cleared persisted dependency wait re-enters without new commits, and never overrides stop or pending input', (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const planItem = dependencyDetails => ({
    key: REPO + '#7', included: true, executableScope: 'ready', iterationKey: REPO + '#6', requirementRevision: 1,
    dependencies: [REPO + '#9'], dependencyDetails, artifactRequirements: [],
  })
  const waitingIntake = makeIntake({
    number: 7,
    plan: { version: 1, items: [planItem([{ key: REPO + '#9', repoKey: REPO, number: 9, status: 'waiting', blockers: ['产物未发布'] }])] },
  })
  const intake = makeIntake({ number: 7, plan: { version: 1, items: [planItem([{ key: REPO + '#9', repoKey: REPO, number: 9, status: 'ready', blockers: [] }])] } })
  const record = makeRecord(store, waitingIntake)
  const withSession = store.update(record.id, next => {
    next.originalSessionId = 'sess-1'
    next.sessionId = 'sess-1'
    next.sessions = [{ sessionId: 'sess-1', openedAt: '2026-12-21T00:30:00.000Z', reason: 'initial', replaces: null, verifiedAt: null, workspaceId: 'ws-1' }]
  })
  const wait = { active: true, kind: 'dependency', blockers: ['前置 ' + REPO + '#9（等待产物）'], plan: dependencyWaitStampOf(waitingIntake), seatId: 'seat-1', sessionId: 'sess-1', worktreePath: withSession.worktreePath, branch: withSession.branch, since: '2026-12-21T02:00:00.000Z', resolvedAt: null, consumedAt: null }
  // Real unresolved dependency blocks resume both before and after the wait is recorded.
  assert.equal(planResume({ record: store.getByIssue(REPO, 7), intake: waitingIntake, evidence: { headCommit: BASE } }).state, 'waiting-dependency')
  store.update(record.id, next => { next.safeWait = { ...wait } })
  assert.equal(planResume({ record: store.getByIssue(REPO, 7), intake: waitingIntake, evidence: { headCommit: BASE } }).state, 'waiting-dependency')
  // The plan is refreshed and the artifact is ready; active-but-not-cleared still waits.
  assert.equal(planResume({ record: store.getByIssue(REPO, 7), intake, evidence: { headCommit: BASE } }).state, 'waiting-decision')
  // A cleared wait is trusted only for the same released original context and no approval/question pending.
  const resolved = { ...wait, active: false, blockers: [], resolvedAt: '2026-12-21T02:05:00.000Z' }
  store.update(record.id, next => { next.safeWait = { ...resolved } })
  assert.equal(planResume({ record: store.getByIssue(REPO, 7), intake, evidence: { headCommit: BASE, pendingInput: ['approval'] } }).state, 'waiting-decision')
  const resumed = planResume({ record: store.getByIssue(REPO, 7), intake, evidence: { headCommit: BASE, pendingInput: [] } })
  assert.equal(resumed.action, 'resume', JSON.stringify(resumed))
  assert.match(resumed.reason, /前置依赖已就绪/)
  assert.equal(resumed.deliveryId, 'hive-resume-7-1')
  // Manual stop always wins over a cleared external wait.
  store.update(record.id, next => { next.manualGate = { active: true, reason: 'stopped', untilSeq: 1, updatedAt: '2026-12-21T02:06:00.000Z' } })
  assert.equal(planResume({ record: store.getByIssue(REPO, 7), intake, evidence: { headCommit: BASE } }).state, 'stopped')
  store.update(record.id, next => { next.manualGate = null })
  // A changed branch/worktree/session means the original scene is not intact: human verification.
  for (const change of [next => { next.branch = 'issue/other' }, next => { next.worktreePath = '/tmp/other-worktree' }, next => { next.safeWait.sessionId = 'other-session' }]) {
    store.update(record.id, next => { next.safeWait = { ...resolved }; change(next) })
    assert.equal(planResume({ record: store.getByIssue(REPO, 7), intake, evidence: { headCommit: BASE } }).action, 'skip')
  }
  // A consumed clearance never prompts again; an ordinary unchanged round stays no-evidence.
  store.update(record.id, next => {
    next.branch = withSession.branch
    next.worktreePath = withSession.worktreePath
    next.safeWait = { ...resolved, consumedAt: '2026-12-21T02:07:00.000Z' }
  })
  assert.equal(planResume({ record: store.getByIssue(REPO, 7), intake, evidence: { headCommit: BASE } }).state, 'no-evidence')
})
test('planResume: child wait resolves through the same-space root plan only; missing/changed/unknown plan evidence never clears it', (t) => {
  const ROOT = REPO + '#6'
  const rootItem = (overrides = {}) => ({
    key: REPO + '#7', included: true, executableScope: 'ready', iterationKey: ROOT, requirementRevision: 1,
    dependencies: [REPO + '#9'], dependencyDetails: [{ key: REPO + '#9', repoKey: REPO, number: 9, status: 'ready', blockers: [] }],
    artifactRequirements: [], ...overrides,
  })
  const readyPlan = { version: 1, items: [rootItem()] }
  const child = makeIntake({ number: 7, parentKey: ROOT })
  // A real child registration has no own plan: that alone is unknown evidence, not "no blockers".
  const bare = dependencyPlanStateOf(child)
  assert.equal(bare.known, false)
  assert.match(bare.blockers[0], /计划缺失/)
  // Attaching the same-space root plan is the only way to judge the leaf item.
  const effective = { ...child, plan: readyPlan, planOwnerKey: ROOT }
  assert.equal(dependencyPlanStateOf(effective).known, true)
  assert.deepEqual(dependencyPlanStateOf(effective).blockers, [])
  const stamp = dependencyWaitStampOf(effective)
  assert.equal(stamp.planRootKey, ROOT)
  assert.equal(stamp.planItemKey, REPO + '#7')
  // Missing leaf, removed leaf and changed condition are distinct non-clear outcomes.
  assert.equal(dependencyPlanStateOf({ ...effective, plan: { version: 1, items: [{ ...rootItem(), key: ROOT }] } }).known, false)
  assert.match(dependencyPlanStateOf({ ...effective, plan: { version: 1, items: [rootItem({ included: false })] } }).blockers[0], /移出或取消/)
  assert.equal(sameDependencyWaitPlan(stamp, dependencyWaitStampOf({ ...effective, plan: { version: 1, items: [rootItem({ requirementRevision: 2 })] } })), false)
  assert.equal(sameDependencyWaitPlan(stamp, dependencyWaitStampOf({ ...effective, plan: { version: 1, items: [rootItem({ dependencies: [REPO + '#10'] })] } })), false)
  // Unknown/missing verification detail is a blocker, never implicit ready.
  assert.ok(dependencyPlanStateOf({ ...effective, plan: { version: 1, items: [rootItem({ dependencyDetails: [] })] } }).blockers.length > 0)
  assert.ok(dependencyPlanStateOf({ ...effective, plan: { version: 1, items: [rootItem({ dependencyDetails: [{ key: REPO + '#9', repoKey: REPO, number: 9, status: 'unknown', blockers: ['只读失败'] }] })] } }).blockers.length > 0)

  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const record = makeRecord(store, child)
  const withSession = store.update(record.id, next => {
    next.originalSessionId = 'sess-1'; next.sessionId = 'sess-1'
    next.sessions = [{ sessionId: 'sess-1', openedAt: '2026-12-21T00:30:00.000Z', reason: 'initial', replaces: null, verifiedAt: null, workspaceId: 'ws-1' }]
  })
  const resolved = {
    active: false, kind: 'dependency', blockers: [], plan: stamp, resolvedAt: '2026-12-21T02:05:00.000Z', consumedAt: null,
    seatId: 'seat-1', sessionId: 'sess-1', worktreePath: withSession.worktreePath, branch: withSession.branch, since: '2026-12-21T02:00:00.000Z',
  }
  store.update(record.id, next => { next.safeWait = { ...resolved } })
  const decision = intake => planResume({ record: store.getByIssue(REPO, 7), intake, evidence: { headCommit: BASE, pendingInput: [] } })
  // Only the effective same-root same-leaf plan with matching condition resumes.
  assert.equal(decision(effective).action, 'resume')
  assert.equal(decision(child).state, 'waiting-dependency')
  assert.equal(decision({ ...child, parentKey: REPO + '#66', plan: readyPlan, planOwnerKey: REPO + '#66' }).state, 'waiting-decision')
  assert.equal(decision({ ...effective, plan: { version: 1, items: [rootItem({ key: REPO + '#6' })] } }).state, 'waiting-dependency')
  assert.equal(decision({ ...effective, plan: { version: 1, items: [rootItem({ included: false })] } }).state, 'waiting-dependency')
  assert.equal(decision({ ...effective, plan: { version: 1, items: [rootItem({ dependencies: [REPO + '#10'] })] } }).state, 'waiting-dependency')
  assert.equal(decision({ ...effective, plan: { version: 1, items: [rootItem({ requirementRevision: 2 })] } }).state, 'waiting-decision')
  // Legacy empty-plan records stay dependency-free for old callers, but can never
  // supply the plan stamp needed to clear a previously recorded dependency wait.
  const legacyEmpty = { ...effective, plan: { version: 1, items: [] } }
  assert.equal(dependencyPlanStateOf(legacyEmpty).known, true)
  assert.equal(dependencyWaitStampOf(legacyEmpty), null)
  assert.equal(decision(legacyEmpty).state, 'waiting-decision')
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
