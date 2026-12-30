import { waitForReconciliation } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { startIndependentReview, submitReviewRound } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { createReviewAutoFix } from '../../plugin/dsh-ghost-hive/lib/review/auto-fix.js'

const execFileAsync = promisify(execFile)
const BRANCH = 'issue/135-entry-auto-fix'
async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

async function makeEntryScene(t, { beforeApply = null, startRequested = true, promptReceipt = { accepted: true } } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-review-entry-'))
  const repo = path.join(root, 'checkout')
  fs.mkdirSync(repo)
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'hive@example.test'])
  await git(repo, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), '# entry fixture\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'initial'])
  await git(repo, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(repo, 'dev.txt'), 'dev base\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'dev base'])
  const worktree = path.join(root, 'worktree')
  await git(repo, ['worktree', 'add', '-b', BRANCH, worktree, 'dev'])
  fs.writeFileSync(path.join(worktree, 'feature.js'), 'export const value = 1\n')
  await git(worktree, ['add', 'feature.js'])
  await git(worktree, ['commit', '-m', 'feat: candidate'])
  const base = await git(worktree, ['rev-parse', 'HEAD'])
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })

  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = store.createSpace({ name: 'Entry Space' })
  const executionSpace = {
    ...space,
    repo: {
      workspaceId: 'ws-1', workspacePath: worktree,
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
    },
  }
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const ref = { repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', number: 135 }
  const { record: intake } = intakeStore.takeOver({
    space, ref, sessionId: 'session-main', startRequested,
    issue: { url: 'https://github.com/acme-org/service/issues/135', title: 'M4 auto fix return', state: 'OPEN', labels: [], bodyExcerpt: '审查失败自动送修。', bodyTruncated: false, updatedAt: '2026-12-25T10:00:00.000Z' },
  })
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const acquired = executionStore.acquireSeat({ space: executionSpace, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: space.id, issueKey: intake.repoKey + '#' + intake.number, resources: [] } })
  const executionId = acquired.record.id
  executionStore.update(executionId, next => {
    next.worktreeId = 'worktree-1'
    next.worktreePath = worktree
    next.branch = BRANCH
    next.baseCommit = base
    next.status = 'settled'
    next.sessionId = 'session-executor'
    next.originalSessionId = 'session-executor'
    next.sessions = [{ sessionId: 'session-executor', openedAt: '2026-12-25T10:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-25T10:01:01.000Z', workspaceId: 'ws-1' }]
  })
  executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })

  const rows = [
    { sessionId: 'session-executor', parentSessionId: undefined, running: false, agentAvailable: true },
    { sessionId: 'session-reviewer', parentSessionId: 'session-main' },
    { sessionId: 'session-main', parentSessionId: undefined },
  ]
  const prompts = []
  const eventsBySession = new Map()
  const sessionController = {
    async list() { return { items: rows.map(row => ({ ...row })) } },
    async prompt(request) {
      prompts.push({ sessionId: request.sessionId, deliveryId: request.requestId, text: request.content?.[0]?.text ?? '' })
      return promptReceipt
    },
    async events(request) {
      const list = eventsBySession.get(request.address.sessionId) ?? []
      return { records: list.map(event => ({ type: 'event', event: structuredClone(event) })), hasMore: false }
    },
    async state() { return { running: false, queue: [], pendingInput: [], active: true } },
    push(sessionId, event) {
      const list = eventsBySession.get(sessionId) ?? []
      const next = { seq: list.length + 1, ...event }
      list.push(next)
      eventsBySession.set(sessionId, list)
      return next
    },
  }
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const started = await startIndependentReview({
    space: executionSpace, intake, reviewStore, executionStore, sessionController, executionId,
    reviewer: { sessionId: 'session-reviewer' },
    requirements: { source: 'https://github.com/acme-org/service/issues/135', title: 'M4 auto fix return', body: '审查者提交失败结论即可结束回合；当前有效执行者核验修复。' },
  })
  const reviewId = started.record.id
  const axes = Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ' checked' }]))
  if (typeof beforeApply === 'function') {
    await beforeApply({ reviewStore, executionStore, intakeStore, stateDir, space, reviewId, axes, sessionController })
  }

  // Boot the real plugin entry over the isolated state directory. Its registered
  // tools, capacity service, stores and native session controller are production paths.
  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {}, sessionController, sessions: {},
    agents: { get: id => id === 'session-executor' ? { id, status: 'idle', whenIdle: async () => {} } : null },
    subagents: { waitForTreeWork: async () => false },
    permissionPresets: {}, llm: {},
    jobs: { list: () => [] }, commands: { register: noop }, userQuestions: {},
  }
  const cleanups = []
  const handlers = {}
  const ctx = {
    get: name => stubs[name], on: (name, handler) => { handlers[name] = handler }, emit: noop, reflect: { provide: noop },
    effect: factory => { const cleanup = factory(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  // Stage a copy of the plugin beside the real DSH package so its defineTool import resolves.
  const staged = path.join(root, 'staged')
  fs.mkdirSync(staged, { recursive: true })
  fs.cpSync(path.resolve('plugin/dsh-ghost-hive'), path.join(staged, 'plugin'), { recursive: true })
  fs.symlinkSync('/Applications/Ghost DSH Station.app/Contents/Resources/node_modules', path.join(staged, 'node_modules'), 'dir')
  const { apply } = await import(pathToFileURL(path.join(staged, 'plugin', 'index.js')).href)
  apply(ctx, { stateDir, capacityDispatchOverride: async () => ({ dispatched: false }) })
  const { getHostEntry } = await import(pathToFileURL(path.join(staged, 'plugin', 'lib', 'host-registry.js')).href)
  const remote = getHostEntry('dsh-ghost-hive').hiveRemote
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) { try { cleanup() } catch { /* already disposed */ } }
    await new Promise(resolve => setTimeout(resolve, 30))
    fs.rmSync(root, { recursive: true, force: true })
  })
  await waitForReconciliation(captured.find(def => def.name === 'hive_lifecycle'))
  await remote.changeScheduling('resume', await remote.schedulingStatus(), true)
  return { remote, stateDir, store, space, executionSpace, executionId, reviewId, prompts, sessionController, handlers, captured, axes, submitTool: captured.find(item => item.name === 'hive_submit_review_round'), resumeTool: captured.find(item => item.name === 'hive_resume_space'), pauseTool: captured.find(item => item.name === 'hive_pause_space') }
}

test('the real plugin entry auto-returns a failed registered review round to the current executor exactly once', async (t) => {
  const scene = await makeEntryScene(t)
  const { prompts, axes, submitTool, reviewId, executionId } = scene
  assert.ok(submitTool, 'registered review submit tool exists')
  const result = await submitTool.execute({ reviewId, axes, findings: [{ category: 'requirement-omission', summary: '缺少失败路径', evidence: '候选未覆盖失败路径。', location: 'feature.js:1' }], tests: [] }, { agent: { id: 'session-reviewer' }, signal: new AbortController().signal })
  assert.equal(result.verdict, 'fail')
  assert.equal(result.autoFix.status, 'sent')
  assert.equal(result.autoFix.targetSessionId, 'session-executor')
  assert.match(submitTool.output.render({}, result)[0].text, /返工投递已确认/)
  assert.equal(result.autoFix.targetSessionId === 'session-reviewer', false, 'reviewer stays independent')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, 'session-executor')
  assert.equal(prompts[0].deliveryId, result.autoFix.deliveryId)
  assert.match(prompts[0].text, /HIVE-REVIEW-FIX/)
  assert.match(prompts[0].text, /round=1\/3 repair=1\/2 executor=session-executor/)
  const execution = openExecutionStore(path.join(scene.stateDir, 'executions.json')).getById(executionId)
  assert.equal(execution.deliveries.length, 1)
  assert.equal(execution.seats.at(-1).status, 'held')
  assert.equal(execution.seats.at(-1).deliveryId, result.autoFix.deliveryId)
  const reopened = openReviewStore(path.join(scene.stateDir, 'reviews.json')).getById(reviewId)
  assert.equal(reopened.status, 'fix-requested')
  assert.equal(reopened.rounds[0].autoFix.status, 'sent')
  const fixTool = scene.captured.find(item => item.name === 'hive_request_review_fix')
  const fixArgs = { reviewId, deliveryId: result.autoFix.deliveryId }
  const replay = await fixTool.execute(fixArgs, { agent: { id: 'session-reviewer' } })
  assert.equal(replay.resent, false)
  assert.deepEqual(replay.fixRequest, reopened.rounds[0].fixRequest)
  const [receipt] = fixTool.output.render(fixArgs, replay)
  assert.match(receipt.text, /回执 accepted · 稳定键已落定，未重发/)
  assert.equal(prompts.length, 1)
  // Repeating the same round through the registered entry does not send or start again.
  await assert.rejects(submitTool.execute({ reviewId, axes, findings: [], tests: [] }, { agent: { id: 'session-reviewer' } }))
  assert.equal(prompts.length, 1)
  // A stranger session cannot submit for the reviewer and gets no auto-fix push.
  await assert.rejects(submitTool.execute({ reviewId, axes, findings: [], tests: [] }, { agent: { id: 'session-executor' } }), /不是登记的独立审查者/)
  assert.equal(prompts.length, 1)
})

test('the submit receipt distinguishes unauthorized, unknown, and rejected real deliveries', async t => {
  const cases = [
    { name: 'unauthorized', options: { startRequested: false }, status: 'stopped', attempts: 0, text: /返工未投递，缺少正式授权/ },
    { name: 'unknown receipt', options: { promptReceipt: {} }, status: 'unknown', attempts: 1, text: /返工投递回执未知/ },
    { name: 'rejected receipt', options: { promptReceipt: { accepted: false } }, status: 'rejected', attempts: 1, text: /返工投递被拒绝/ },
  ]
  for (const scenario of cases) {
    await t.test(scenario.name, async t => {
      const { prompts, axes, submitTool, reviewId } = await makeEntryScene(t, scenario.options)
      const result = await submitTool.execute({
        reviewId, axes, tests: [],
        findings: [{ category: 'requirement-omission', summary: '缺少失败路径', evidence: '候选未覆盖失败路径。' }],
      }, { agent: { id: 'session-reviewer' }, signal: AbortSignal.timeout(30_000) })
      assert.equal(result.verdict, 'fail')
      assert.equal(result.autoFix.status, scenario.status)
      if (scenario.name === 'unauthorized') assert.equal(result.autoFix.reason, 'unauthorized')
      assert.equal(result.record.rounds[0].fixRequest, null)
      assert.equal(prompts.length, scenario.attempts)
      const [{ text }] = submitTool.output.render({}, result)
      assert.match(text, /审查轮次已登记/)
      assert.match(text, scenario.text)
      assert.doesNotMatch(text, /已退回|返工投递已确认/)
    })
  }
})

test('the submit renderer requires receipt evidence on current and legacy rounds', async t => {
  const { submitTool, reviewId } = await makeEntryScene(t)
  const cases = [
    { round: { fixRequest: { status: 'accepted' } }, text: /返工投递已确认/ },
    { round: { fixRequest: { status: 'observed' } }, text: /返工投递已确认/ },
    { round: { autoFix: { status: 'received', receipt: 'observed' } }, text: /返工投递已确认/ },
    { round: { autoFix: { status: 'queued', reason: 'paused' } }, text: /返工已排队.*尚未投递/ },
    { round: { autoFix: { status: 'sent' } }, outcome: { sent: true }, text: /尚无可确认的返工投递回执/ },
    { round: { fixAttempts: [{ outcome: 'unknown' }] }, text: /返工投递回执未知/ },
    { round: {}, outcome: { reason: 'local-trigger-error' }, text: /返工投递失败/ },
  ]
  for (const { round, outcome, text } of cases) {
    const [{ text: receipt }] = submitTool.output.render({}, {
      record: { id: reviewId, rounds: [{ round: 1, ...round }] },
      round: { round: 1 }, verdict: 'fail', remainingRepairRounds: 2, autoFixOutcome: outcome,
    })
    assert.match(receipt, text)
  }
})

test('the real hive_resume_space tool drains a paused space review fix once after restoring the space', async (t) => {
  let queuedFix = null
  const scene = await makeEntryScene(t, {
    beforeApply: async ({ reviewStore, executionStore, intakeStore, reviewId, axes, sessionController, stateDir, space }) => {
      openHiveStore(path.join(stateDir, 'spaces.json')).setSpaceLifecycle({ spaceId: space.id, state: 'paused' })
      // Seed the persisted backlog caused by the space being paused before restart:
      // the round was queued but no fix has been delivered yet.
      const failed = await submitReviewRound({ reviewStore, reviewId, reviewerSessionId: 'session-reviewer', axes, findings: [{ category: 'requirement-omission', summary: '缺少失败路径', evidence: '候选未覆盖失败路径。', location: 'feature.js:1' }], tests: [], nativeTestRuns: [] })
      assert.equal(failed.round.verdict, 'fail')
      const pending = createReviewAutoFix({
        reviewStore, executionStore, intakeStore,
        nativeServices: () => ({ sessionController }),
        canAct: () => ({ allowed: false, paused: true, reason: 'space-paused' }),
        capacity: () => ({ allowed: false, reason: 'space-paused' }),
      })
      queuedFix = await pending.trigger({ reviewId })
      assert.equal(queuedFix.autoFix.status, 'queued')
    },
  })
  const { prompts, axes, submitTool, resumeTool, store, space, reviewId, executionId, stateDir } = scene
  assert.ok(resumeTool, 'registered space resume tool exists')
  assert.ok(scene.pauseTool, 'registered space pause tool exists')
  let userText = '暂停空间 Entry Space'
  const agent = {
    session: {
      id: 'session-main',
      header: { id: 'session-main', cwd: '/tmp', parentSession: undefined },
      readEvents: async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }],
    },
  }
  assert.equal(queuedFix.queued, true)
  assert.equal(prompts.length, 0, 'a paused space backlog is queued without any push')
  const paused = await scene.pauseTool.execute({ spaceId: space.id }, { agent, signal: new AbortController().signal })
  assert.equal(paused.space.lifecycle.state, 'paused')
  assert.equal(prompts.length, 0, 'a paused space never sends the queued review fix')
  userText = '恢复空间 Entry Space'
  const resumed = await resumeTool.execute({ spaceId: space.id }, { agent, signal: new AbortController().signal })
  assert.equal(resumed.space.lifecycle.state, 'active')
  assert.equal(prompts.length, 1, 'space resume automatically continues the queued round once')
  assert.equal(prompts[0].sessionId, 'session-executor')
  assert.equal(prompts[0].deliveryId, queuedFix.autoFix.deliveryId)
  const reopened = openReviewStore(path.join(stateDir, 'reviews.json')).getById(reviewId)
  assert.equal(reopened.rounds[0].autoFix.status, 'sent')
  const execution = openExecutionStore(path.join(stateDir, 'executions.json')).getById(executionId)
  assert.equal(execution.deliveries.length, 1)
  assert.equal(execution.seats.at(-1).status, 'held')
  assert.equal(execution.seats.at(-1).deliveryId, queuedFix.autoFix.deliveryId)
  // Another resume/tick cannot resend or restart the same round.
  await resumeTool.execute({ spaceId: space.id }, { agent, signal: new AbortController().signal })
  assert.equal(prompts.length, 1)
})


test('the real plugin entry auto-advances a committed fix into one real re-review and briefs the reviewer with change evidence', async (t) => {
  const scene = await makeEntryScene(t)
  const { prompts, axes, submitTool, reviewId, executionId, stateDir, space, resumeTool, pauseTool, sessionController, handlers } = scene
  const failed = await submitTool.execute({ reviewId, axes, findings: [{ category: 'requirement-omission', summary: '缺少失败路径', evidence: '候选未覆盖失败路径。', location: 'feature.js:1' }], tests: [] }, { agent: { id: 'session-reviewer' }, signal: new AbortController().signal })
  assert.equal(failed.verdict, 'fail')
  assert.equal(failed.autoFix.status, 'sent')
  assert.equal(prompts.length, 1)
  const execution = openExecutionStore(path.join(stateDir, 'executions.json')).getById(executionId)
  fs.writeFileSync(path.join(execution.worktreePath, 'feature.js'), 'export const value = 3\nexport function failPath() { return false }\n')
  await git(execution.worktreePath, ['add', 'feature.js'])
  await git(execution.worktreePath, ['commit', '-m', 'fix: cover failure path'])
  const fixedCommit = await git(execution.worktreePath, ['rev-parse', 'HEAD'])
  assert.notEqual(fixedCommit, failed.record.currentCandidate.commit)
  // The executor is still working on the fix: native turn events hold the seat and no re-review starts.
  const deliveryId = failed.autoFix.deliveryId
  sessionController.push('session-executor', { type: 'turn/start', data: { turn: 1 }, time: '2026-12-26T01:00:00.000Z' })
  sessionController.push('session-executor', { type: 'user/message', data: { source: { rpcId: deliveryId } }, time: '2026-12-26T01:00:01.000Z' })
  sessionController.push('session-executor', { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '修复并复验' }] } }, time: '2026-12-26T01:00:02.000Z' })
  handlers['session/event']({ id: 'session-executor' })
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(prompts.length, 1, 'a held executor seat never advances or briefs')
  assert.equal(openReviewStore(path.join(stateDir, 'reviews.json')).getById(reviewId).status, 'fix-requested')
  await scene.remote.setReviewCapacityOverride(0)
  sessionController.push('session-executor', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, time: '2026-12-26T01:00:03.000Z' })
  // The native settle path releases the seat and marks the round settled; the next sync advances once.
  const deadline = Date.now() + 10000
  while (Date.now() < deadline && !scene.remote.capacity().settings.review.waiting.length) {
    handlers['session/event']({ id: 'session-executor' })
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  assert.equal(scene.remote.capacity().settings.review.waiting.length, 1)
  assert.equal(prompts.length, 1)
  assert.equal(openReviewStore(path.join(stateDir, 'reviews.json')).getById(reviewId).status, 'fix-requested')
  await scene.remote.setReviewCapacityOverride(1)
  while (Date.now() < deadline) {
    handlers['session/event']({ id: 'session-executor' })
    await new Promise(resolve => setTimeout(resolve, 40))
    if (openReviewStore(path.join(stateDir, 'reviews.json')).getById(reviewId).status === 'in-review' && prompts.length === 2) break
  }
  assert.equal(prompts.length, 2, 'the settled committed fix advances one round and delivers one reviewer briefing')
  assert.equal(prompts[1].sessionId, 'session-reviewer')
  assert.match(prompts[1].text, /第 2 轮（复审）/)
  assert.ok(prompts[1].text.includes(fixedCommit), 'briefing pins the new candidate commit')
  assert.match(prompts[1].text, /变更文件/)
  assert.match(prompts[1].text, /feature\.js/)
  assert.match(prompts[1].text, /受影响证据/)
  assert.match(prompts[1].text, /缺少失败路径/)
  const reopened = openReviewStore(path.join(stateDir, 'reviews.json')).getById(reviewId)
  assert.equal(reopened.status, 'in-review')
  assert.equal(reopened.currentCandidate.round, 2)
  assert.equal(reopened.currentCandidate.commit, fixedCommit)
  assert.equal(reopened.currentCandidate.ownerSessionId, 'session-executor')
  const pool = JSON.parse(fs.readFileSync(path.join(stateDir, 'review-pool.json'), 'utf8'))
  assert.equal(pool.entries.filter(entry => entry.kind === 're-review' && entry.status === 'running').length, 1)
  assert.equal(reopened.briefings.at(-1).outcome, 'accepted')
  assert.equal(reopened.briefings.at(-1).round, 2)
  assert.equal(reopened.manualChanges.at(-1).effect, 'round-advance')
  // A repeated pause/resume tick (same current candidate) neither adds a round nor resends the briefing.
  let userText = '暂停空间 Entry Space'
  const agent = {
    session: {
      id: 'session-main',
      header: { id: 'session-main', cwd: '/tmp', parentSession: undefined },
      readEvents: async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }],
    },
  }
  userText = '暂停空间 Entry Space'
  await pauseTool.execute({ spaceId: space.id }, { agent, signal: new AbortController().signal })
  userText = '恢复空间 Entry Space'
  await resumeTool.execute({ spaceId: space.id }, { agent, signal: new AbortController().signal })
  assert.equal(prompts.length, 2)
  const repeated = openReviewStore(path.join(stateDir, 'reviews.json')).getById(reviewId)
  assert.equal(repeated.currentCandidate.round, 2)
  assert.equal(repeated.rounds.length, 1)
})
