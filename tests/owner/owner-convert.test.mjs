import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { executeTakeover, executeOwnerSplit, executeOwnerConvert, executeScopeAdjustment } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { collectReadyQueue, partitionReadyQueue } from '../../plugin/dsh-ghost-hive/lib/ready-queue.js'
import { parseOwnerConvertCommand } from '../../plugin/dsh-ghost-hive/lib/owner/convert.js'

const REPO = 'github.com/acme-org/service-alpha'
const refOf = n => parseIssueReference(`acme-org/service-alpha#${n}`)
const keyOf = n => REPO + '#' + n
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

function spaceOf(overrides = {}) {
  const repo = {
    workspaceId: 'ws-alpha', workspacePath: '/repo/service-alpha', repoName: 'service-alpha', displayName: 'service-alpha',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-alpha', role: 'repo-owner', displayName: 'alpha owner', sessionId: 'session-owner-1' },
  }
  return { id: 'space-1', name: 'Alpha', multiRepoMode: false, repo, ...overrides }
}
function registryOf() {
  const entry = { id: 'ws-alpha', path: '/repo/service-alpha', title: 'service-alpha', sessionIds: ['session-main-1', 'session-owner-1'] }
  return { get: id => id === 'ws-alpha' ? entry : undefined, list: () => [entry] }
}
function agentWith(sessionId, text, { cwd = '/repo/service-alpha' } = {}) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
  return {
    session: { id: sessionId, header: cwd === null ? { id: sessionId } : { id: sessionId, cwd }, readEvents: async () => events },
    model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo-2' }) },
  }
}
function issueOf(ref, overrides = {}) {
  return {
    key: ref.key, repoKey: REPO, owner: 'acme-org', repo: 'service-alpha', number: ref.number, title: '业务单 ' + ref.number, body: '交付业务验收。', bodyExcerpt: '交付业务验收。', bodyTruncated: false,
    state: 'OPEN', stateReason: null, labels: ['ready-for-agent'], url: `https://${REPO}/issues/${ref.number}`,
    author: 'fixture', createdAt: '2026-12-18T09:00:00Z', updatedAt: '2026-12-21T10:00:00Z', parent: null,
    subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false, blockedBy: [], blockedByTotal: 0, blockedByTruncated: false,
    relationHistoryComplete: true, relationEvents: [], ...overrides,
  }
}

function makeWorktree(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-213-git-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const mainDir = path.join(dir, 'main')
  fs.mkdirSync(mainDir, { recursive: true })
  git(mainDir, 'init', '-b', 'dev')
  git(mainDir, 'config', 'user.email', 'test@example.com')
  git(mainDir, 'config', 'user.name', 'Test User')
  fs.writeFileSync(path.join(mainDir, 'app.js'), 'export const value = 1\n')
  git(mainDir, 'add', '.')
  git(mainDir, 'commit', '-m', 'base commit')
  const baseCommit = git(mainDir, 'rev-parse', 'HEAD')
  const wtDir = path.join(dir, 'wt-100')
  git(mainDir, 'worktree', 'add', '-b', 'issue/100', wtDir, baseCommit)
  git(wtDir, 'config', 'user.email', 'test@example.com')
  git(wtDir, 'config', 'user.name', 'Test User')
  fs.writeFileSync(path.join(wtDir, 'part-a.js'), 'export const a = 1\n')
  git(wtDir, 'add', 'part-a.js')
  git(wtDir, 'commit', '-m', 'delivered part A')
  fs.writeFileSync(path.join(wtDir, 'part-b.js'), 'export const b = 1\n')
  git(wtDir, 'add', 'part-b.js')
  git(wtDir, 'commit', '-m', 'delivered part B')
  fs.writeFileSync(path.join(wtDir, 'app.js'), 'export const value = 2 // uncommitted\n')
  fs.writeFileSync(path.join(wtDir, 'draft-notes.txt'), 'unfinished note\n')
  const shas = git(wtDir, 'log', '--format=%H', `${baseCommit}..HEAD`).split('\n').filter(Boolean).reverse()
  return { dir, mainDir, wtDir, baseCommit, deliveredShas: shas }
}

async function seedLeaf(t, { number = 100, start = true, worktree = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-213-intake-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const space = spaceOf()
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const ref = refOf(number)
  const issue = issueOf(ref)
  const readIssue = async ({ ref: r }) => issue.key === r.key ? issue : issueOf(r)
  const text = `接管 acme-org/service-alpha#${number}` + (start ? ' 并开工' : '')
  await executeTakeover({
    listSpaces: () => [space], workspaceRegistry: registryOf(), intakeStore: store,
    agent: agentWith('session-main-1', text), reference: "acme-org/service-alpha#" + number, readIssue,
  })
  const wt = worktree ? makeWorktree(t) : null
  if (start) {
    const intake = store.getTakeover(ref)
    const slot = { slotId: `slot-${number}`, status: 'granted', spaceId: space.id, issueKey: ref.key, resources: [] }
    const acquired = executionStore.acquireSeat({ space, intake, slot })
    executionStore.releaseSeat(acquired.record.id, { reason: 'round-settled' })
    executionStore.update(acquired.record.id, next => { next.status = 'settled'; next.worktreePath = wt?.wtDir ?? null; next.baseCommit = wt?.baseCommit ?? null })
  }
  return { dir, space, store, executionStore, ref, refInput: `acme-org/service-alpha#${number}`, issue, readIssue, wt, intakeFile: path.join(dir, 'intakes.json') }
}

test('parseOwnerConvertCommand requires explicit direction and exact full issue reference', () => {
  const ref = refOf(100)
  assert.deepEqual(parseOwnerConvertCommand('请将 acme-org/service-alpha#100 转为汇总单', ref), { kind: 'convert', targetKind: 'summary', claimed: true, reason: null })
  assert.equal(parseOwnerConvertCommand('所有子单已取消，把 acme-org/service-alpha#100 转回执行单', ref).targetKind, 'execution')
  assert.equal(parseOwnerConvertCommand('https://github.com/acme-org/service-alpha/issues/100 转为执行单', ref).targetKind, 'execution')
  for (const bad of [
    '是否把 acme-org/service-alpha#100 转为汇总单？',
    '不要把 acme-org/service-alpha#100 转为汇总单',
    '先别将 acme-org/service-alpha#100 转为汇总单',
    '他说要把 acme-org/service-alpha#100 转为汇总单',
    '讨论一下 acme-org/service-alpha#100 转汇总单的事',
    '请将 acme-org/service-alpha#999 转为汇总单',
    '转为汇总单',
    '今天天气不错',
  ]) {
    assert.notEqual(parseOwnerConvertCommand(bad, ref).kind, 'convert', bad)
  }
})

test('started execution ticket converts to summary with verified committed+uncommitted outcomes, splits cleanly, and converts back after all children cancel with only remaining work', async t => {
  const fx = await seedLeaf(t)
  // #160 gate blocks splitting a started leaf before kind conversion.
  await assert.rejects(
    () => executeOwnerSplit({ listSpaces: () => [fx.space], workspaceRegistry: registryOf(), intakeStore: fx.store, executionStore: fx.executionStore, agent: agentWith('session-owner-1', '请将 acme-org/service-alpha#100 拆分为子任务'), reference: fx.refInput, children: [{ title: '子任务甲', body: '细化甲' }], readIssue: fx.readIssue }),
    error => error.code === 'OWNER_SPLIT_PARENT_STARTED_VERIFY_FIRST',
  )

  const beforeToSummary = await executeOwnerConvert({
    listSpaces: () => [fx.space], workspaceRegistry: registryOf(), intakeStore: fx.store, executionStore: fx.executionStore,
    agent: agentWith('session-owner-1', '请将 acme-org/service-alpha#100 转为汇总单，拆分剩余工作'), reference: fx.refInput, readIssue: fx.readIssue,
  })
  assert.equal(beforeToSummary.targetKind, 'summary')
  assert.equal(beforeToSummary.started, true)
  assert.equal(beforeToSummary.worktree.worktreePath, fs.realpathSync(fx.wt.wtDir))
  assert.equal(beforeToSummary.worktree.committedCount, 2)
  assert.equal(beforeToSummary.worktree.uncommittedCount, 2)
  assert.ok(beforeToSummary.worktree.uncommitted.some(item => item.path === 'app.js'))
  assert.ok(beforeToSummary.worktree.uncommitted.some(item => item.path === 'draft-notes.txt'))

  const summaryRecord = fx.store.getTakeover(fx.ref)
  assert.equal(summaryRecord.role, 'summary')
  assert.equal(summaryRecord.startIntent.requested, false)
  assert.equal(summaryRecord.kindConversion.originalStartRequested, true)
  assert.deepEqual(summaryRecord.kindConversion.worktreeBaseline.commits.map(c => c.sha), fx.wt.deliveredShas)
  assert.ok(!collectReadyQueue(fx.store.listTakeovers()).some(e => e.key === fx.ref.key), 'summary must never enter ready queue')
  assert.throws(
    () => fx.executionStore.acquireSeat({ space: fx.space, intake: summaryRecord, slot: { slotId: 'slot-summary-x', status: 'granted', spaceId: fx.space.id, issueKey: fx.ref.key, resources: [] } }),
    error => error.code === 'SUMMARY_EXECUTION_FORBIDDEN',
  )
  // Persisted across reopen.
  assert.equal(openIntakeStore(fx.intakeFile).getTakeover(fx.ref).role, 'summary')

  // Now owner split succeeds on the converted summary and children inherit start.
  let nextNum = 201
  const createdIssues = new Map()
  const split = await executeOwnerSplit({
    listSpaces: () => [fx.space], workspaceRegistry: registryOf(), intakeStore: fx.store, executionStore: fx.executionStore,
    agent: agentWith('session-owner-1', '请将 acme-org/service-alpha#100 拆分为剩余子任务'), reference: fx.refInput,
    children: [{ title: '剩余子单甲', body: '细化甲，不修改原验收标准' }, { title: '剩余子单乙', body: '细化乙，不修改原验收标准' }],
    readIssue: async ({ ref: r }) => createdIssues.get(r.key) ?? fx.readIssue({ ref: r }),
    createSubIssue: async ({ title, body }) => {
      const childRef = refOf(nextNum++)
      createdIssues.set(childRef.key, issueOf(childRef, { title, body, bodyExcerpt: body, createdAt: '2026-12-25T12:10:00Z', updatedAt: '2026-12-25T12:10:00Z' }))
      return { ref: childRef, url: childRef.url }
    },
  })
  assert.equal(split.added.length, 2)
  const childKeys = split.added.map(item => item.key)
  const childNumbers = split.added.map(item => Number(item.key.split('#')[1]))
  for (const n of childNumbers) {
    const cr = fx.store.getTakeover(refOf(n))
    assert.equal(cr.scope?.state ?? 'active', 'active')
    assert.equal(cr.startIntent.requested, true, 'split children inherit start permission')
  }

  // Converting back before ALL children cancel is rejected with zero writes.
  const fileBeforeEarly = fs.readFileSync(fx.intakeFile, 'utf8')
  await assert.rejects(
    () => executeOwnerConvert({ listSpaces: () => [fx.space], workspaceRegistry: registryOf(), intakeStore: fx.store, executionStore: fx.executionStore, agent: agentWith('session-owner-1', `请将 acme-org/service-alpha#100 转回执行单`), reference: fx.refInput, readIssue: fx.readIssue }),
    error => error.code === 'OWNER_CONVERT_CHILDREN_NOT_CANCELLED',
  )
  assert.equal(fs.readFileSync(fx.intakeFile, 'utf8'), fileBeforeEarly)

  // Cancel only child 1 -> still rejected; cancel child 2 -> allowed.
  await executeScopeAdjustment({ listSpaces: () => [fx.space], workspaceRegistry: registryOf(), intakeStore: fx.store, agent: agentWith('session-main-1', `acme-org/service-alpha#100 取消 acme-org/service-alpha#${childNumbers[0]}`), reference: fx.refInput, readIssue: fx.readIssue })
  await assert.rejects(
    () => executeOwnerConvert({ listSpaces: () => [fx.space], workspaceRegistry: registryOf(), intakeStore: fx.store, executionStore: fx.executionStore, agent: agentWith('session-owner-1', `请将 acme-org/service-alpha#100 转回执行单`), reference: fx.refInput, readIssue: fx.readIssue }),
    error => error.code === 'OWNER_CONVERT_CHILDREN_NOT_CANCELLED',
  )
  await executeScopeAdjustment({ listSpaces: () => [fx.space], workspaceRegistry: registryOf(), intakeStore: fx.store, agent: agentWith('session-main-1', `acme-org/service-alpha#100 取消 acme-org/service-alpha#${childNumbers[1]}`), reference: fx.refInput, readIssue: fx.readIssue })

  // While summary, external/handoff work adds one more real commit in the preserved worktree: never redo it.
  fs.writeFileSync(path.join(fx.wt.wtDir, 'handoff-extra.js'), 'export const extra = true\n')
  git(fx.wt.wtDir, 'add', 'handoff-extra.js')
  git(fx.wt.wtDir, 'commit', '-m', 'extra delivered while summary')
  const extraSha = git(fx.wt.wtDir, 'rev-parse', 'HEAD')

  const back = await executeOwnerConvert({
    listSpaces: () => [fx.space], workspaceRegistry: registryOf(), intakeStore: fx.store, executionStore: fx.executionStore,
    agent: agentWith('session-owner-1', `所有子单已取消，请将 acme-org/service-alpha#100 转回执行单，仅重派剩余工作`), reference: fx.refInput, readIssue: fx.readIssue,
  })
  assert.equal(back.targetKind, 'execution')
  const restored = fx.store.getTakeover(fx.ref)
  assert.notEqual(restored.role, 'summary')
  assert.equal(restored.startIntent.requested, true, 'original start grant preserved')
  for (const sha of [...fx.wt.deliveredShas, extraSha]) assert.ok(back.remaining.completedCommits.includes(sha), `completed commit ${sha} preserved`)
  assert.ok(back.remaining.baselineUncommittedFiles.includes('app.js'))
  assert.ok(back.remaining.preservedUncommittedFiles.includes('app.js'))
  assert.ok(back.remaining.preservedUncommittedFiles.includes('draft-notes.txt'))
  assert.deepEqual([...back.remaining.cancelledChildKeys].sort(), [...childKeys].sort())
  assert.match(back.remaining.instruction, /不重做|已完成/)
  assert.match(back.remaining.instruction, /剩余/)
  assert.equal(back.uniqueExecutionOwnership.unique, true)
  assert.deepEqual(back.uniqueExecutionOwnership.effectiveOwners, [fx.ref.key])
  assert.equal(back.redispatch.inReadyQueue, true)
  assert.equal(back.redispatch.instruction, back.remaining.instruction)

  const dispatchable = partitionReadyQueue(collectReadyQueue(fx.store.listTakeovers())).dispatchable.map(e => e.key)
  assert.ok(dispatchable.includes(fx.ref.key), 'restored execution ticket re-enters dispatchable queue')
  for (const key of childKeys) {
    assert.ok(!dispatchable.includes(key), `cancelled child ${key} must never re-enter dispatch queue`)
    const cr = fx.store.getTakeover(refOf(Number(key.split('#')[1])))
    assert.equal(cr.scope.state, 'cancelled', 'cancelled child record stays cancelled (never revived)')
    assert.throws(
      () => fx.executionStore.acquireSeat({ space: fx.space, intake: cr, slot: { slotId: 'slot-revive-' + key, status: 'granted', spaceId: fx.space.id, issueKey: key, resources: [] } }),
      error => error.code === 'EXECUTION_SCOPE_CANCELLED',
    )
  }
})

test('conversion to summary refuses active/unsettled original execution or unreadable worktree without partial writes', async t => {
  // 1) Held seat blocks conversion.
  const held = await seedLeaf(t, { number: 110 })
  const exec110 = held.executionStore.getByIssue(held.ref.repoKey, held.ref.number)
  const slot2 = { slotId: 'slot-110-2', status: 'granted', spaceId: held.space.id, issueKey: held.ref.key, resources: [] }
  held.executionStore.acquireSeat({ space: held.space, intake: held.store.getTakeover(held.ref), slot: slot2 })
  const saved110 = fs.readFileSync(held.intakeFile, 'utf8')
  await assert.rejects(
    () => executeOwnerConvert({ listSpaces: () => [held.space], workspaceRegistry: registryOf(), intakeStore: held.store, executionStore: held.executionStore, agent: agentWith('session-owner-1', '请将 acme-org/service-alpha#110 转为汇总单'), reference: held.refInput, readIssue: held.readIssue }),
    error => error.code === 'OWNER_CONVERT_EXECUTION_NOT_SETTLED',
  )
  assert.equal(fs.readFileSync(held.intakeFile, 'utf8'), saved110)
  assert.ok(exec110)

  // 2) Native session still running blocks conversion even if seat was released.
  await assert.rejects(
    () => executeOwnerConvert({
      listSpaces: () => [held.space], workspaceRegistry: registryOf(), intakeStore: held.store, executionStore: held.executionStore,
      agent: agentWith('session-owner-1', '请将 acme-org/service-alpha#110 转为汇总单'), reference: held.refInput, readIssue: held.readIssue,
      sessionController: { state: async () => ({ running: true, queue: ['pending'], pendingInput: [] }) },
    }),
    error => error.code === 'OWNER_CONVERT_EXECUTION_NOT_SETTLED',
  )
  assert.equal(fs.readFileSync(held.intakeFile, 'utf8'), saved110)

  // 3) Worktree path pointing nowhere blocks verification (never pretends clean tree).
  await assert.rejects(
    () => executeOwnerConvert({
      listSpaces: () => [held.space], workspaceRegistry: registryOf(), intakeStore: held.store, executionStore: held.executionStore,
      agent: agentWith('session-owner-1', '请将 acme-org/service-alpha#110 转为汇总单'), reference: held.refInput, readIssue: held.readIssue,
      worktreePath: path.join(held.dir, 'does-not-exist'),
    }),
    error => error.code === 'OWNER_CONVERT_WORKTREE_UNVERIFIED',
  )
  assert.equal(fs.readFileSync(held.intakeFile, 'utf8'), saved110)
})

test('unstarted ticket converts directly to summary without a worktree; model-only or non-active space or wrong caller rejected', async t => {
  const unstarted = await seedLeaf(t, { number: 120, start: false, worktree: false })
  const res = await executeOwnerConvert({
    listSpaces: () => [unstarted.space], workspaceRegistry: registryOf(), intakeStore: unstarted.store, executionStore: unstarted.executionStore,
    agent: agentWith('session-owner-1', '将 acme-org/service-alpha#120 转为汇总单'), reference: unstarted.refInput, readIssue: unstarted.readIssue,
  })
  assert.equal(res.started, false)
  assert.equal(unstarted.store.getTakeover(unstarted.ref).role, 'summary')

  // Model-only command in assistant message never authorizes.
  const modelOnly = await seedLeaf(t, { number: 121, start: false, worktree: false })
  const badAgent = agentWith('session-owner-1', '好的')
  badAgent.session.readEvents = async () => [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } },
    { type: 'assistant/message', seq: 3, data: { role: 'assistant', content: [{ type: 'text', text: '请将 acme-org/service-alpha#121 转为汇总单' }] } },
    { type: 'step/start', seq: 4, data: { turn: 1, step: 1 } },
  ]
  const saved121 = fs.readFileSync(modelOnly.intakeFile, 'utf8')
  await assert.rejects(
    () => executeOwnerConvert({ listSpaces: () => [modelOnly.space], workspaceRegistry: registryOf(), intakeStore: modelOnly.store, executionStore: modelOnly.executionStore, agent: badAgent, reference: modelOnly.refInput, readIssue: modelOnly.readIssue }),
    error => error.code === 'OWNER_CONVERT_EXPLICIT_COMMAND_REQUIRED',
  )
  assert.equal(fs.readFileSync(modelOnly.intakeFile, 'utf8'), saved121)

  // Wrong caller session (neither owner nor main session).
  await assert.rejects(
    () => executeOwnerConvert({ listSpaces: () => [modelOnly.space], workspaceRegistry: registryOf(), intakeStore: modelOnly.store, executionStore: modelOnly.executionStore, agent: agentWith('session-stranger', '将 acme-org/service-alpha#121 转为汇总单'), reference: modelOnly.refInput, readIssue: modelOnly.readIssue }),
    error => ['OWNER_CONVERT_CALLER_FORBIDDEN', 'WORKSPACE_MISMATCH'].includes(error.code),
  )
  // Owner session with wrong cwd rejected.
  await assert.rejects(
    () => executeOwnerConvert({ listSpaces: () => [modelOnly.space], workspaceRegistry: registryOf(), intakeStore: modelOnly.store, executionStore: modelOnly.executionStore, agent: agentWith('session-owner-1', '将 acme-org/service-alpha#121 转为汇总单', { cwd: '/tmp/other' }), reference: modelOnly.refInput, readIssue: modelOnly.readIssue }),
    error => error.code === 'WORKSPACE_MISMATCH',
  )

  // Paused / archived space rejected.
  for (const state of ['paused', 'archived']) {
    const paused = await seedLeaf(t, { number: 122, start: false, worktree: false })
    const inactiveSpace = spaceOf({ lifecycle: { state, since: '2026-12-25T12:00:00Z', reason: 'test' } })
    await assert.rejects(
      () => executeOwnerConvert({ listSpaces: () => [inactiveSpace], workspaceRegistry: registryOf(), intakeStore: paused.store, executionStore: paused.executionStore, agent: agentWith('session-owner-1', '将 acme-org/service-alpha#122 转为汇总单'), reference: paused.refInput, readIssue: paused.readIssue }),
      error => error.code === 'SPACE_CONVERT_LIFECYCLE_INACTIVE',
    )
    assert.notEqual(paused.store.getTakeover(paused.ref).role, 'summary')
  }
})
