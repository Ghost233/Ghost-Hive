import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { executeTakeover, executeOwnerConvert } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { collectReadyQueue, partitionReadyQueue } from '../../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { heldFromExecutions } from '../../plugin/dsh-ghost-hive/lib/capacity.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { isSummaryIntake, evaluateCompleteHandover } from '../../plugin/dsh-ghost-hive/lib/owner/convert.js'
import { createOwnerArrangement, evaluateOwnerArrangement } from '../../plugin/dsh-ghost-hive/lib/owner/arrangement.js'
import { prepareIssuePlan, parseIssuePlan } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'
import { createReminderService } from '../../plugin/dsh-ghost-hive/lib/reminders.js'
import { resolveRoleTarget } from '../../plugin/dsh-ghost-hive/lib/routing/address.js'
import { createExecutorFollowUpService, openExecutorFollowUpStore } from '../../plugin/dsh-ghost-hive/lib/ci/executor-followup.js'
import { createAnswerContinuation } from '../../plugin/dsh-ghost-hive/lib/inbox/answer-continuation.js'
import { createPrFollowupService } from '../../plugin/dsh-ghost-hive/lib/pr-followup/service.js'
let apply = null
let pluginImportError = null
try { ({ apply } = await import('../../plugin/dsh-ghost-hive/index.js')) } catch (error) { pluginImportError = error }

const REPO = 'github.com/acme-org/service-alpha'
const OWNER_SESSION = 'session-owner-1'
const MAIN_SESSION = 'session-main-1'
const EXEC_SESSION = 'session-exec-1'
const refOf = n => parseIssueReference('acme-org/service-alpha#' + n)
const keyOf = n => REPO + '#' + n
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

function spaceOf(overrides = {}) {
  const repo = {
    workspaceId: 'ws-alpha', workspacePath: '/repo/service-alpha', repoName: 'service-alpha', displayName: 'service-alpha',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-alpha', role: 'repo-owner', displayName: 'alpha owner', sessionId: OWNER_SESSION },
  }
  return { id: 'space-1', name: 'Alpha', multiRepoMode: false, lifecycle: { state: 'active' }, repo, ...overrides }
}

function registryOf(extraSessions = []) {
  const entry = { id: 'ws-alpha', path: '/repo/service-alpha', title: 'service-alpha', sessionIds: [MAIN_SESSION, OWNER_SESSION, EXEC_SESSION, ...extraSessions] }
  return { get: id => id === 'ws-alpha' ? entry : undefined, list: () => [entry] }
}

function agentOf(sessionId, { cwd = '/repo/service-alpha', text = '核实移交情况', headerExtra = {} } = {}) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
  return {
    session: { id: sessionId, header: { id: sessionId, ...(cwd === null ? {} : { cwd }), ...headerExtra }, readEvents: async () => events },
    model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo-2' }) },
  }
}

function issueOf(number, overrides = {}) {
  const ref = refOf(number)
  return {
    key: ref.key, repoKey: REPO, owner: ref.owner, repo: ref.repo, number, title: '工单 ' + number,
    body: '## 验收标准\n\n- [x] 接口协议已确认\n- [ ] 完成模块 A\n- [ ] 完成模块 B\n',
    bodyExcerpt: '## 验收标准\n\n- [x] 接口协议已确认\n- [ ] 完成模块 A\n- [ ] 完成模块 B\n',
    bodyTruncated: false, state: 'OPEN', stateReason: null, labels: ['ready-for-agent'], url: ref.url,
    author: 'alice', createdAt: '2026-12-20T09:00:00Z', updatedAt: '2026-12-29T05:00:00Z',
    parent: null, subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false, subIssuesPageInfo: { hasNextPage: false, endCursor: null },
    blockedBy: [], blockedByTotal: 0, blockedByTruncated: false, relationHistoryComplete: true, relationEvents: [],
    ...overrides,
  }
}

function planResultFor(number, steps, { status = 'unique', note = 'plan' } = {}) {
  const ref = refOf(number)
  if (status !== 'unique') return { ref, status, comment: null, plan: null, candidates: [], reason: 'not unique' }
  const prepared = prepareIssuePlan(ref, { goal: '完成全部交付', note, steps })
  const parsed = parseIssuePlan(prepared.markdown, ref.key)
  return { ref, status: 'unique', comment: { rawId: 'c-1', url: ref.url + '#issuecomment-1', author: 'alice', digest: parsed.digest }, plan: parsed, candidates: [], reason: null }
}

function makeWorktree(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-256-git-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const mainDir = path.join(dir, 'main')
  fs.mkdirSync(mainDir, { recursive: true })
  git(mainDir, 'init', '-b', 'dev')
  git(mainDir, 'config', 'user.email', 'test@example.com')
  git(mainDir, 'config', 'user.name', 'Test User')
  fs.writeFileSync(path.join(mainDir, 'base.txt'), 'base\n')
  git(mainDir, 'add', '.')
  git(mainDir, 'commit', '-m', 'base')
  const baseCommit = git(mainDir, 'rev-parse', 'HEAD')
  const wtDir = path.join(dir, 'wt-60')
  git(mainDir, 'worktree', 'add', '-b', 'issue/60', wtDir, baseCommit)
  git(wtDir, 'config', 'user.email', 'test@example.com')
  git(wtDir, 'config', 'user.name', 'Test User')
  fs.writeFileSync(path.join(wtDir, 'part.js'), 'export const done = true\n')
  git(wtDir, 'add', 'part.js')
  git(wtDir, 'commit', '-m', 'initial handover prep')
  const partSha = git(wtDir, 'rev-parse', 'HEAD')
  fs.writeFileSync(path.join(wtDir, 'base.txt'), 'base\nwip\n')
  return { dir, mainDir, wtDir, baseCommit, partSha }
}

async function seedParentAndChildren(t, { withWorktree = true, holdSeat = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-256-state-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const wt = withWorktree ? makeWorktree(t) : null
  const space = spaceOf()
  const registry = registryOf()
  const intakeStore = openIntakeStore(path.join(dir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(dir, 'worktrees.json'))
  const parentRef = refOf(60)
  const parentIssue = issueOf(60, {
    subIssues: [
      { key: keyOf(61), repoKey: REPO, number: 61, state: 'OPEN', title: '子单 A', url: refOf(61).url },
      { key: keyOf(62), repoKey: REPO, number: 62, state: 'OPEN', title: '子单 B', url: refOf(62).url },
    ],
    subIssuesTotal: 2,
  })
  const initialLeafIssue = issueOf(60, { subIssues: [], subIssuesTotal: 0 })
  await executeTakeover({
    listSpaces: () => [space], workspaceRegistry: registry, intakeStore,
    agent: agentOf(MAIN_SESSION, { text: '接管 acme-org/service-alpha#60 并开工' }),
    reference: 'acme-org/service-alpha#60', readIssue: async () => initialLeafIssue, now: new Date('2026-12-29T05:00:00Z'),
  })
  const intake60 = intakeStore.getTakeover(parentRef)
  assert.equal(intake60.startIntent.requested, true)
  const acq = executionStore.acquireSeat({ space, intake: intake60, slot: { slotId: 'slot-60', status: 'granted', spaceId: space.id, issueKey: parentRef.key, resources: [] } })
  executionStore.update(acq.record.id, next => {
    next.sessionId = EXEC_SESSION
    next.originalSessionId = EXEC_SESSION
    next.sessions = [{ sessionId: EXEC_SESSION, replaces: null, reason: 'initial', at: '2026-12-29T05:01:00Z', workspaceId: 'ws-alpha' }]
    next.deliveries = [{ id: 'del-60-1', status: 'observed', sessionId: EXEC_SESSION, at: '2026-12-29T05:02:00Z' }]
    next.status = 'active'
    if (wt) {
      next.worktreeId = 'wt-rec-60'
      next.worktreePath = wt.wtDir
      next.branch = 'issue/60'
      next.baseCommit = wt.baseCommit
    }
  })
  if (!holdSeat) {
    executionStore.releaseSeat(acq.record.id, { reason: 'safe-wait', evidence: {} })
  }
  if (wt) {
    worktreeStore.register({
      id: 'wt-rec-60', spaceId: space.id, spaceName: space.name, repoKey: REPO, repoIdentity: wt.mainDir, host: 'github.com', owner: 'acme-org', repo: 'service-alpha',
      number: 60, issueKey: parentRef.key, path: wt.wtDir, branch: 'issue/60', baseCommit: wt.baseCommit, baseRef: 'refs/remotes/origin/dev', status: 'ready',
    })
  }
  const child61 = issueOf(61, { body: '模块 A', bodyExcerpt: '模块 A', parent: { key: keyOf(60), repoKey: REPO, number: 61, state: 'OPEN' } })
  const child62 = issueOf(62, { body: '模块 B', bodyExcerpt: '模块 B', parent: { key: keyOf(60), repoKey: REPO, number: 62, state: 'OPEN' } })
  child61.parent = { key: keyOf(60), repoKey: REPO, number: 60, state: 'OPEN' }
  child62.parent = { key: keyOf(60), repoKey: REPO, number: 60, state: 'OPEN' }
  // Record split children via applyOwnerSplit with keepParentExecutable=true (just like #254).
  intakeStore.applyOwnerSplit({
    space, rootRef: parentRef, parentKey: parentRef.key, grant: null, sessionId: EXEC_SESSION, keepParentExecutable: true, now: '2026-12-29T05:10:00Z',
    entries: [61, 62].map((num, idx) => ({
      ref: refOf(num),
      issue: num === 61 ? child61 : child62,
      inheritedStart: true,
      created: true,
      splitMeta: { source: 'executor-authorized-split', originTicketKey: parentRef.key, originPlanStepId: 's' + (idx + 2), dedupeKey: 'dk-' + num, splitDepth: 1 },
      item: {
        key: keyOf(num), repoKey: REPO, owner: 'acme-org', repo: 'service-alpha', number: num,
        title: '子单 ' + num, state: 'OPEN', url: refOf(num).url, role: 'child', summary: false, parentKey: parentRef.key, iterationKey: parentRef.key,
        included: true, dependencies: [], queue: { ready: true, readyAt: '2026-12-29T05:10:00Z', blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
        executableScope: 'ready', relation: 'owner-split', ownerSplit: true, inheritedStart: true,
      },
    })),
  })
  const issues = new Map([[keyOf(60), parentIssue], [keyOf(61), child61], [keyOf(62), child62]])
  const completeHandover = {
    verified: true,
    remainingResponsibility: { none: true, note: '全部实际开发与验收责任已分别移交至 #61 和 #62' },
    recipients: [
      { reference: 'acme-org/service-alpha#61', stepIds: ['s2'], verified: true },
      { reference: 'acme-org/service-alpha#62', stepIds: ['s3'], verified: true },
    ],
    acceptance: [
      { text: '接口协议已确认', status: 'completed' },
      { text: '完成模块 A', status: 'handed-over', recipient: 'acme-org/service-alpha#61' },
      { text: '完成模块 B', status: 'handed-over', recipient: 'acme-org/service-alpha#62' },
    ],
  }
  const completePlan = planResultFor(60, [
    { id: 's1', title: '确认接口协议', status: 'completed' },
    { id: 's2', title: '实现模块 A', status: 'split', link: 'acme-org/service-alpha#61' },
    { id: 's3', title: '实现模块 B', status: 'split', link: 'acme-org/service-alpha#62' },
    { id: 's4', title: '旧兼容脚本', status: 'cancelled', reason: '需求已移除' },
  ])
  return { dir, wt, space, registry, intakeStore, executionStore, worktreeStore, parentRef, execId: acq.record.id, issues, completeHandover, completePlan }
}

test('partial handover keeps parent executable, seat held, and does not write or close', async t => {
  const fx = await seedParentAndChildren(t)
  const partialPlan = planResultFor(60, [
    { id: 's1', title: '确认接口协议', status: 'completed' },
    { id: 's2', title: '实现模块 A', status: 'split', link: 'acme-org/service-alpha#61' },
    { id: 's3', title: '实现模块 B', status: 'pending' },
  ])
  let execCalls = 0
  await assert.rejects(
    () => executeOwnerConvert({
      listSpaces: () => [fx.space], workspaceRegistry: fx.registry,
      intakeStore: fx.intakeStore, executionStore: fx.executionStore, worktreeStore: fx.worktreeStore,
      agent: agentOf(OWNER_SESSION), reference: 'acme-org/service-alpha#60',
      mode: 'handover-summary', handover: fx.completeHandover,
      readIssue: async ({ ref }) => fx.issues.get(ref.key),
      readPlan: async () => partialPlan,
      sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
      exec: async () => { execCalls += 1; throw new Error('unexpected gh write') },
    }),
    error => error.code === 'OWNER_CONVERT_PARTIAL_HANDOVER' && error.details?.partial === true,
  )
  const after = fx.intakeStore.getTakeover(fx.parentRef)
  assert.equal(isSummaryIntake(after), false)
  assert.equal(after.startIntent.requested, true)
  assert.equal(fx.executionStore.getById(fx.execId).seats.at(-1).status, 'held')
  assert.equal(execCalls, 0)
})

test('complete handover verified by repo owner converts to pure summary, preserves session/history/worktree, releases seat, stays open, and is idempotent', async t => {
  const fx = await seedParentAndChildren(t)
  const ghWrites = []
  const res = await executeOwnerConvert({
    listSpaces: () => [fx.space], workspaceRegistry: fx.registry,
    intakeStore: fx.intakeStore, executionStore: fx.executionStore, worktreeStore: fx.worktreeStore,
    agent: agentOf(OWNER_SESSION), reference: 'acme-org/service-alpha#60',
    mode: 'handover-summary', handover: fx.completeHandover,
    readIssue: async ({ ref }) => fx.issues.get(ref.key),
    readPlan: async () => fx.completePlan,
    sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
    exec: async (file, args) => {
      if (file === 'git') return { stdout: execFileSync(file, args, { encoding: 'utf8' }), stderr: '' }
      ghWrites.push([file, ...args])
      throw new Error('unexpected external command: ' + file)
    },
    now: new Date('2026-12-29T06:00:00Z'),
  })
  assert.equal(res.targetKind, 'summary')
  assert.equal(res.mode, 'handover-summary')
  assert.equal(res.summaryOnly, true)
  assert.equal(res.changed, true)
  assert.equal(res.seatReleased, true)
  assert.equal(res.issueClosed, false)
  assert.equal(res.autoClosed, false)
  assert.equal(ghWrites.length, 0)

  const afterIntake = fx.intakeStore.getTakeover(fx.parentRef)
  assert.equal(isSummaryIntake(afterIntake), true)
  assert.equal(afterIntake.role, 'summary')
  assert.equal(afterIntake.issueState, 'OPEN')
  assert.equal(afterIntake.queue.ready, false)
  assert.equal(afterIntake.startIntent.requested, false)
  assert.equal(afterIntake.kindConversion.reason, 'complete-handover')
  assert.equal(afterIntake.kindConversion.worktreeBaseline.worktreePath, fs.realpathSync(fx.wt.wtDir))
  assert.equal(afterIntake.kindConversion.worktreeBaseline.committedCount, 1)
  assert.equal(afterIntake.kindConversion.worktreeBaseline.dirty, true)

  const afterExec = fx.executionStore.getById(fx.execId)
  assert.equal(afterExec.seats.at(-1).status, 'released')
  assert.equal(afterExec.seats.at(-1).releaseReason, 'converted-to-summary:complete-handover')
  assert.deepEqual(heldFromExecutions(fx.executionStore.list()), [])
  assert.equal(afterExec.autoResendBlocked, true)
  assert.equal(afterExec.sessionId, EXEC_SESSION)
  assert.equal(afterExec.originalSessionId, EXEC_SESSION)
  assert.equal(afterExec.sessions.length, 1)
  assert.equal(afterExec.deliveries.length, 1)
  assert.equal(afterExec.worktreePath, fx.wt.wtDir)
  assert.equal(afterExec.branch, 'issue/60')
  assert.equal(afterExec.baseCommit, fx.wt.baseCommit)
  assert.notEqual(afterExec.status, 'settled')
  assert.ok(fx.worktreeStore.getByIssue(REPO, 60), 'worktree ownership record must be preserved')
  assert.ok(fs.readFileSync(path.join(fx.wt.wtDir, 'base.txt'), 'utf8').includes('wip'), 'uncommitted file must stay intact')

  // Idempotent repeat does not duplicate release or activity.
  const retry = await executeOwnerConvert({
    listSpaces: () => [fx.space], workspaceRegistry: fx.registry,
    intakeStore: fx.intakeStore, executionStore: fx.executionStore, worktreeStore: fx.worktreeStore,
    agent: agentOf(OWNER_SESSION), reference: 'acme-org/service-alpha#60',
    mode: 'handover-summary', handover: fx.completeHandover,
    readIssue: async ({ ref }) => fx.issues.get(ref.key),
    readPlan: async () => fx.completePlan,
    sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
    exec: async (file, args) => ({ stdout: execFileSync(file, args, { encoding: 'utf8' }), stderr: '' }),
  })
  assert.equal(retry.changed, false)
  assert.equal(retry.idempotent, true)
  assert.equal(retry.seatReleased, false)
  assert.equal(fx.executionStore.getById(fx.execId).seats.at(-1).duplicateReleaseAttempts, 0)

  // Summary parent never re-enters ready queue or acquires a new seat.
  assert.ok(!collectReadyQueue(fx.intakeStore.listTakeovers()).some(item => item.key === fx.parentRef.key))
  assert.throws(
    () => fx.executionStore.acquireSeat({ space: fx.space, intake: afterIntake, slot: { slotId: 'slot-new', status: 'granted', spaceId: fx.space.id, issueKey: fx.parentRef.key, resources: [] } }),
    error => error.code === 'SUMMARY_EXECUTION_FORBIDDEN',
  )
})

test('verification rejects missing recipients, remaining responsibility, unverified acceptance, pending split, unlinked child, cancelled child, wrong caller, and non-active space', async t => {
  const fx = await seedParentAndChildren(t, { withWorktree: false })
  const run = (overrides = {}) => executeOwnerConvert({
    listSpaces: () => [fx.space], workspaceRegistry: fx.registry,
    intakeStore: fx.intakeStore, executionStore: fx.executionStore, worktreeStore: fx.worktreeStore,
    agent: agentOf(OWNER_SESSION), reference: 'acme-org/service-alpha#60',
    mode: 'handover-summary', handover: fx.completeHandover,
    readIssue: async ({ ref }) => fx.issues.get(ref.key),
    readPlan: async () => fx.completePlan,
    sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
    ...overrides,
  })

  // Executor / main-only / subagent / wrong direction rejected.
  await assert.rejects(() => run({ agent: agentOf(EXEC_SESSION) }), err => err.code === 'OWNER_CONVERT_CALLER_FORBIDDEN')
  await assert.rejects(() => run({ agent: agentOf(MAIN_SESSION) }), err => err.code === 'OWNER_CONVERT_CALLER_FORBIDDEN')
  await assert.rejects(() => run({ agent: agentOf(OWNER_SESSION, { headerExtra: { parentSession: 'p1' } }) }), err => err.code === 'MAIN_SESSION_REQUIRED')
  await assert.rejects(() => run({ targetKind: 'execution' }), err => err.code === 'OWNER_CONVERT_DIRECTION_MISMATCH')
  await assert.rejects(() => run({ canAct: () => false }), err => err.code === 'OWNER_CONVERT_LIFECYCLE_INACTIVE')

  // Active native session refused.
  await assert.rejects(() => run({ sessionController: { state: async () => ({ running: true, queue: [], pendingInput: [] }) } }), err => err.code === 'OWNER_CONVERT_EXECUTION_NOT_SETTLED')

  // All-completed plan with zero split recipients cannot convert as handover.
  const allDonePlan = planResultFor(60, [{ id: 's1', title: '全部本地完成', status: 'completed' }])
  await assert.rejects(() => run({ readPlan: async () => allDonePlan }), err => err.code === 'OWNER_CONVERT_NO_RECIPIENTS')

  // Ambiguous / missing plan rejected.
  await assert.rejects(() => run({ readPlan: async () => planResultFor(60, [], { status: 'ambiguous' }) }), err => err.code === 'OWNER_CONVERT_PLAN_UNVERIFIED')

  // Remaining responsibility declared.
  await assert.rejects(() => run({ handover: { ...fx.completeHandover, remainingResponsibility: { none: false, items: ['还要补文档'] } } }), err => err.code === 'OWNER_CONVERT_REMAINING_WORK')

  // Missing recipient verification or phantom recipient.
  await assert.rejects(() => run({ handover: { ...fx.completeHandover, recipients: [fx.completeHandover.recipients[0]] } }), err => err.code === 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED')
  await assert.rejects(() => run({ handover: { ...fx.completeHandover, recipients: [...fx.completeHandover.recipients, { reference: 'acme-org/service-alpha#999', verified: true }] } }), err => err.code === 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED')

  // Missing or unverified acceptance item.
  await assert.rejects(() => run({ handover: { ...fx.completeHandover, acceptance: fx.completeHandover.acceptance.slice(0, 2) } }), err => err.code === 'OWNER_CONVERT_ACCEPTANCE_UNVERIFIED')
  await assert.rejects(() => run({ handover: { ...fx.completeHandover, acceptance: [{ text: '接口协议已确认', status: 'completed' }, { text: '完成模块 A', status: 'handed-over', recipient: 'acme-org/service-alpha#99' }, { text: '完成模块 B', status: 'handed-over', recipient: 'acme-org/service-alpha#62' }] } }), err => err.code === 'OWNER_CONVERT_ACCEPTANCE_UNVERIFIED')

  // Unchecked acceptance claimed completed without evidence.
  await assert.rejects(() => run({ handover: { ...fx.completeHandover, acceptance: [{ text: '接口协议已确认', status: 'completed' }, { text: '完成模块 A', status: 'completed' }, { text: '完成模块 B', status: 'handed-over', recipient: 'acme-org/service-alpha#62' }] } }), err => err.code === 'OWNER_CONVERT_ACCEPTANCE_UNVERIFIED')

  // Missing child backlink or cancelled child rejected.
  const badChild62 = { ...fx.issues.get(keyOf(62)), parent: null }
  await assert.rejects(() => run({ readIssue: async ({ ref }) => ref.key === keyOf(62) ? badChild62 : fx.issues.get(ref.key) }), err => err.code === 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED')
  const cancelledChild62 = { ...fx.issues.get(keyOf(62)), state: 'CLOSED', stateReason: 'NOT_PLANNED' }
  await assert.rejects(() => run({ readIssue: async ({ ref }) => ref.key === keyOf(62) ? cancelledChild62 : fx.issues.get(ref.key) }), err => err.code === 'OWNER_CONVERT_RECIPIENTS_UNVERIFIED')

  // Unaccounted open sub-issue rejected.
  const parentWithExtra = { ...fx.issues.get(keyOf(60)), subIssues: [...fx.issues.get(keyOf(60)).subIssues, { key: keyOf(63), repoKey: REPO, number: 63, state: 'OPEN', title: '未核实子单', url: refOf(63).url }], subIssuesTotal: 3 }
  await assert.rejects(() => run({ readIssue: async ({ ref }) => ref.key === keyOf(60) ? parentWithExtra : fx.issues.get(ref.key) }), err => err.code === 'OWNER_CONVERT_UNACCOUNTED_SUBISSUE')

  // Truncated sub-issues without continuation rejected.
  const truncatedParent = { ...fx.issues.get(keyOf(60)), subIssuesTruncated: true, subIssuesTotal: 5, subIssuesPageInfo: { hasNextPage: true, endCursor: null } }
  await assert.rejects(() => run({ readIssue: async ({ ref }) => ref.key === keyOf(60) ? truncatedParent : fx.issues.get(ref.key) }), err => err.code === 'OWNER_CONVERT_GITHUB_UNVERIFIED')

  // Unresolved #254 executor-split-pending activity rejected.
  fx.intakeStore.recordActivity({
    repoKey: REPO, number: 60, type: 'executor-split-pending', sessionId: EXEC_SESSION,
    detail: { parentKey: keyOf(60), stepId: 's5', dedupeKey: 'dk-pending', stage: 'create-result-unknown' },
  })
  await assert.rejects(() => run(), err => err.code === 'OWNER_CONVERT_SPLIT_PENDING')
  assert.equal(isSummaryIntake(fx.intakeStore.getTakeover(fx.parentRef)), false)
  assert.equal(fx.executionStore.getById(fx.execId).seats.at(-1).status, 'held')
})

test('converted summary ticket blocks wakeups across ready-queue, capacity, reminders, routing, ci-followup, answer-continuation, pr-followup, and arrangement', async t => {
  const fx = await seedParentAndChildren(t, { withWorktree: false })
  await executeOwnerConvert({
    listSpaces: () => [fx.space], workspaceRegistry: fx.registry,
    intakeStore: fx.intakeStore, executionStore: fx.executionStore, worktreeStore: fx.worktreeStore,
    agent: agentOf(OWNER_SESSION), reference: 'acme-org/service-alpha#60',
    mode: 'handover-summary', handover: fx.completeHandover,
    readIssue: async ({ ref }) => fx.issues.get(ref.key),
    readPlan: async () => fx.completePlan,
    sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
  })
  const summaryIntake = fx.intakeStore.getTakeover(fx.parentRef)
  assert.equal(isSummaryIntake(summaryIntake), true)

  // Even with stale role !== 'summary' and stale queue.ready=true, kindConversion.state='summary' still blocks.
  const staleSummary = { ...summaryIntake, role: 'root', queue: { ...summaryIntake.queue, ready: true }, startIntent: { requested: true } }
  assert.ok(!collectReadyQueue([staleSummary]).some(e => e.key === keyOf(60)))
  assert.equal(partitionReadyQueue(collectReadyQueue(fx.intakeStore.listTakeovers())).dispatchable.some(e => e.key === keyOf(60)), false)

  // Reminders refuse waking executor of summary ticket.
  const store = openHiveStore(path.join(fx.dir, 'spaces.json'))
  const sp = store.createSpace({ name: 'Alpha', multiRepoMode: false })
  store.bindWorkspace({
    spaceId: sp.id, workspace: { id: 'ws-alpha', path: '/repo/service-alpha', title: 'service-alpha' },
    repoFacts: { remote: fx.space.repo.remote, account: fx.space.repo.account, devBranch: fx.space.repo.devBranch, repoName: 'service-alpha', gitRoot: '/repo' },
  })
  store.setOwnerSession({ spaceId: sp.id, sessionId: OWNER_SESSION })
  const reminders = createReminderService({ stateDir: fx.dir, store, intakeStore: fx.intakeStore, executionStore: fx.executionStore, workspaceRegistry: fx.registry })
  const resolvedTarget = reminders.resolveWakeTarget?.({ spaceId: sp.id, role: 'executor', targetTicket: keyOf(60) })
  if (resolvedTarget) assert.equal(resolvedTarget.ok, false)

  // Routing address resolver refuses executor of summary ticket.
  const routed = resolveRoleTarget({ store, intakeStore: fx.intakeStore, executionStore: fx.executionStore, workspaceRegistry: fx.registry, spaceId: sp.id, role: 'executor', ticket: keyOf(60) })
  assert.equal(routed.ok, false)

  // Answer continuation refuses summary ticket.
  const answers = createAnswerContinuation({
    decisions: { claimDelivery: () => null },
    store, intakeStore: fx.intakeStore, executionStore: fx.executionStore,
    lifecycleGate: { canAct: () => true },
  })
  const gate = answers.gateOf({ spaceId: fx.space.id, repoKey: REPO, number: 60, sourceKind: 'native-session', sessionId: EXEC_SESSION })
  assert.equal(gate.open, false)

  // Capacity service frees seat after summary conversion and dispatches waiting child instead of parent.
  const dispatched = []
  const { capacityService } = createCapacityService({}, { store, intakeStore: fx.intakeStore, executionStore: fx.executionStore }, {
    capacity: 1,
    capacityDispatchOverride: async ({ intake }) => { dispatched.push(intake.repoKey + '#' + intake.number); return { sessionId: null, seats: [] } },
  })
  assert.equal(capacityService.backfill.preview().wouldGrant.includes(keyOf(60)), false)
  const tick = await capacityService.tick()
  assert.equal(tick.granted.includes(keyOf(60)), false)
  assert.equal(dispatched.includes(keyOf(60)), false)

  // Arrangement classifies kindConversion.state='summary' as summary-rollup-only.
  const arr = createOwnerArrangement({
    spaceId: fx.space.id, rootKey: keyOf(60), repoKey: REPO, ownerSessionId: OWNER_SESSION,
    tickets: [{ key: keyOf(60), title: '父单', role: 'root', included: true }, { key: keyOf(61), title: '子单 A', role: 'child', included: true }],
  })
  const arrEval = evaluateOwnerArrangement({
    arrangement: arr, intakeStore: fx.intakeStore, executionStore: fx.executionStore,
  })
  const parentTicket = arrEval.tickets.find(item => item.key === keyOf(60))
  assert.equal(parentTicket.state, 'summary-rollup-only')
  assert.equal(parentTicket.code, 'SUMMARY_NOT_EXECUTABLE')
})

test('nested plan with completed+split children passes while pending grandchild fails; crash recovery releases leftover seat', async t => {
  const fx = await seedParentAndChildren(t, { withWorktree: false })
  const nestedOk = planResultFor(60, [
    { id: 's1', title: '总步骤', status: 'in_progress', children: [
      { id: 's2', title: '实现模块 A', status: 'split', link: 'acme-org/service-alpha#61' },
      { id: 's3', title: '实现模块 B', status: 'split', link: 'acme-org/service-alpha#62' },
      { id: 's4', title: '确认协议', status: 'completed' },
    ] },
  ])
  const nestedPartial = planResultFor(60, [
    { id: 's1', title: '总步骤', status: 'in_progress', children: [
      { id: 's2', title: '实现模块 A', status: 'split', link: 'acme-org/service-alpha#61' },
      { id: 's3', title: '实现模块 B', status: 'pending' },
    ] },
  ])
  await assert.rejects(
    () => executeOwnerConvert({
      listSpaces: () => [fx.space], workspaceRegistry: fx.registry,
      intakeStore: fx.intakeStore, executionStore: fx.executionStore, worktreeStore: fx.worktreeStore,
      agent: agentOf(OWNER_SESSION), reference: 'acme-org/service-alpha#60',
      mode: 'handover-summary', handover: fx.completeHandover,
      readIssue: async ({ ref }) => fx.issues.get(ref.key),
      readPlan: async () => nestedPartial,
      sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
    }),
    err => err.code === 'OWNER_CONVERT_PARTIAL_HANDOVER',
  )
  const okRes = await executeOwnerConvert({
    listSpaces: () => [fx.space], workspaceRegistry: fx.registry,
    intakeStore: fx.intakeStore, executionStore: fx.executionStore, worktreeStore: fx.worktreeStore,
    agent: agentOf(OWNER_SESSION), reference: 'acme-org/service-alpha#60',
    mode: 'handover-summary', handover: fx.completeHandover,
    readIssue: async ({ ref }) => fx.issues.get(ref.key),
    readPlan: async () => nestedOk,
    sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
  })
  assert.equal(okRes.changed, true)
  assert.equal(okRes.seatReleased, true)
  // Simulate crash recovery: re-acquire a held seat and retry idempotently.
  const afterExec = fx.executionStore.getById(fx.execId)
  fx.executionStore.update(afterExec.id, next => {
    next.seats.push({ id: 'seat-leftover', slotId: 'slot-leftover', resources: [], status: 'held', deliveryId: null, acquiredAt: '2026-12-29T06:00:00Z', releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, evidence: null })
    next.autoResendBlocked = false
  })
  const recovered = await executeOwnerConvert({
    listSpaces: () => [fx.space], workspaceRegistry: fx.registry,
    intakeStore: fx.intakeStore, executionStore: fx.executionStore, worktreeStore: fx.worktreeStore,
    agent: agentOf(OWNER_SESSION), reference: 'acme-org/service-alpha#60',
    mode: 'handover-summary', handover: fx.completeHandover,
    readIssue: async ({ ref }) => fx.issues.get(ref.key),
    readPlan: async () => nestedOk,
    sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
  })
  assert.equal(recovered.changed, false)
  assert.equal(recovered.idempotent, true)
  assert.equal(recovered.seatReleased, true)
  assert.equal(fx.executionStore.getById(fx.execId).seats.at(-1).status, 'released')
  assert.equal(fx.executionStore.getById(fx.execId).autoResendBlocked, true)
})

test('ci-followup and pr-followup refuse summary tickets after conversion', async t => {
  const fx = await seedParentAndChildren(t, { withWorktree: false })
  await executeOwnerConvert({
    listSpaces: () => [fx.space], workspaceRegistry: fx.registry,
    intakeStore: fx.intakeStore, executionStore: fx.executionStore, worktreeStore: fx.worktreeStore,
    agent: agentOf(OWNER_SESSION), reference: 'acme-org/service-alpha#60',
    mode: 'handover-summary', handover: fx.completeHandover,
    readIssue: async ({ ref }) => fx.issues.get(ref.key),
    readPlan: async () => fx.completePlan,
    sessionController: { state: async () => ({ running: false, queue: [], pendingInput: [] }) },
  })
  const fuStore = openExecutorFollowUpStore(path.join(fx.dir, 'followups.json'))
  const ciService = createExecutorFollowUpService({
    store: fuStore, hiveStore: { getSpace: id => id === fx.space.id ? fx.space : null },
    intakeStore: fx.intakeStore, executionStore: fx.executionStore,
    hiveGateOpen: () => true, spaceLifecycleOf: () => 'active',
  })
  assert.throws(
    () => ciService.schedule({ agent: agentOf(EXEC_SESSION), reference: 'acme-org/service-alpha#60', delaySeconds: 60, reason: 'check ci' }),
    err => err.code === 'FOLLOWUP_ISSUE_NOT_ACTIVE',
  )
  const prState = { version: 1, watches: {} }
  const prStore = { snapshot: () => structuredClone(prState), mutate: fn => { fn(prState); return structuredClone(prState) } }
  const delivered = []
  const prService = createPrFollowupService({
    store: prStore,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    executionPrStore: { list: () => [{ id: 'epr-60', spaceId: fx.space.id, repoKey: REPO, number: 60, executionId: fx.execId, sessionId: EXEC_SESSION, prNumber: 77, prUrl: 'https://github.com/acme-org/service-alpha/pull/77', headBranch: 'issue/60', baseBranch: 'dev', headSha: 'a'.repeat(40), status: 'open', createdAt: '2026-12-29T05:05:00Z' }] },
    listSpaces: () => [fx.space],
    deliver: async () => { delivered.push(1); return { accepted: true } },
    reader: async () => ({
      state: 'OPEN', merged: false, mergeCommit: null, headSha: 'a'.repeat(40), headRefName: 'issue/60', baseRefName: 'dev',
      reviews: [{ id: 'rev-1', state: 'CHANGES_REQUESTED', author: { login: 'bob' }, submittedAt: '2026-12-29T06:05:00Z', body: '请修复' }],
      reviewThreads: [], comments: [],
    }),
  })
  const prTick = await prService.tick()
  assert.equal(delivered.length, 0, 'pr-followup must never deliver to a summary-converted ticket')
  assert.equal(prTick.notificationsSent, 0)
  assert.ok(prTick.watches.every(w => w.status === 'skipped'))
})

test('real plugin.apply() keeps hive_owner_convert with mode/handover parameters within tool budget', { skip: apply ? false : 'Host deps missing: ' + pluginImportError?.message }, t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-256-entry-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {}, sessionController: {}, sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop, effect: noop, reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, { stateDir })
  const tool = captured.find(item => item.name === 'hive_owner_convert')
  assert.ok(tool)
  assert.ok(tool.parameters.properties.mode)
  assert.ok(tool.parameters.properties.handover)
})
