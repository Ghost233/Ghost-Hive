import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { executeTakeover, executeOwnerConvert } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { collectReadyQueue } from '../../plugin/dsh-ghost-hive/lib/ready-queue.js'

const REPO = 'github.com/acme-org/service-alpha'
const refOf = n => parseIssueReference(`acme-org/service-alpha#${n}`)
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
function agentWith(sessionId, text, { cwd = '/repo/service-alpha', headerExtra = {} } = {}) {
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-213-adv-git-'))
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
  fs.writeFileSync(path.join(wtDir, 'app.js'), 'export const value = 2 // uncommitted\n')
  const shas = git(wtDir, 'log', '--format=%H', `${baseCommit}..HEAD`).split('\n').filter(Boolean).reverse()
  return { dir, mainDir, wtDir, baseCommit, deliveredShas: shas }
}
async function seedStartedLeaf(t, { number = 100, command = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-213-adv-intake-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const space = spaceOf()
  const store = openIntakeStore(path.join(dir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const ref = refOf(number)
  const issue = issueOf(ref)
  const readIssue = async ({ ref: r }) => issue.key === r.key ? issue : issueOf(r)
  await executeTakeover({
    listSpaces: () => [space], workspaceRegistry: registryOf(), intakeStore: store,
    agent: agentWith('session-main-1', `接管 acme-org/service-alpha#${number} 并开工`), reference: `acme-org/service-alpha#${number}`, readIssue,
  })
  const wt = makeWorktree(t)
  const intake = store.getTakeover(ref)
  const slot = { slotId: `slot-${number}`, status: 'granted', spaceId: space.id, issueKey: ref.key, resources: [] }
  const acquired = executionStore.acquireSeat({ space, intake, slot })
  executionStore.releaseSeat(acquired.record.id, { reason: 'round-settled' })
  executionStore.update(acquired.record.id, next => { next.status = 'settled'; next.worktreePath = wt.wtDir; next.baseCommit = wt.baseCommit })
  await executeOwnerConvert({
    listSpaces: () => [space], workspaceRegistry: registryOf(), intakeStore: store, executionStore,
    agent: agentWith('session-main-1', command ?? `请将 acme-org/service-alpha#${number} 转为汇总单`),
    reference: `acme-org/service-alpha#${number}`, readIssue,
  })
  assert.equal(store.getTakeover(ref).role, 'summary')
  return { dir, space, store, executionStore, ref, refInput: `acme-org/service-alpha#${number}`, issue, readIssue, wt, intakeFile: path.join(dir, 'intakes.json') }
}
function convertArgs(fx, overrides = {}) {
  return {
    listSpaces: () => [fx.space], workspaceRegistry: registryOf(), intakeStore: fx.store, executionStore: fx.executionStore,
    agent: agentWith('session-main-1', `所有子单已取消，把 ${fx.refInput} 转回执行单`),
    reference: fx.refInput, readIssue: fx.readIssue, ...overrides,
  }
}

test('reverse rejects when a cancelled child still holds an execution seat; succeeds after seat release without reviving child', async t => {
  const fx = await seedStartedLeaf(t)
  const childRef = refOf(201)
  const childIssue = issueOf(childRef, { parent: { key: fx.ref.key } })
  fx.store.refreshPlan({ ref: fx.ref, sessionId: 'session-main-1', plan: { version: 1, items: [{ key: fx.ref.key, parentKey: null, included: true, title: fx.issue.title, role: 'summary', summary: true, readiness: { readyToStart: true }, queue: { ready: true, readyAt: '2026-12-26T00:00:00.000Z' } }, { key: childRef.key, parentKey: fx.ref.key, included: true, title: childIssue.title }], summary: {} } })
  fx.store.takeOver({ space: fx.space, ref: childRef, issue: childIssue, sessionId: 'session-main-1', claimMainSession: false })
  const childAcq = fx.executionStore.acquireSeat({ space: fx.space, intake: fx.store.getTakeover(childRef), slot: { slotId: 'slot-child-201', status: 'granted', spaceId: fx.space.id, issueKey: childRef.key, resources: [] } })
  fx.executionStore.update(childAcq.record.id, next => { next.worktreePath = path.join(fx.wt.dir, 'child-wt') })
  fx.store.adjustScope({ space: fx.space, rootRef: fx.ref, changes: [{ action: 'cancel', ref: childRef, issue: childIssue }], sessionId: 'session-main-1', claimMainSession: false })
  assert.equal(fx.store.getTakeover(childRef).scope.state, 'cancelled')
  assert.equal(fx.executionStore.getByIssue(childRef.repoKey, childRef.number).seats.at(-1).status, 'held')
  const before = fs.readFileSync(fx.intakeFile, 'utf8')
  await assert.rejects(() => executeOwnerConvert(convertArgs(fx)), error => error.code === 'OWNER_CONVERT_CHILDREN_NOT_SETTLED')
  assert.equal(fs.readFileSync(fx.intakeFile, 'utf8'), before, 'rejected reverse conversion must write zero bytes')
  fx.executionStore.releaseSeat(childAcq.record.id, { reason: 'child-stopped' })
  const res = await executeOwnerConvert(convertArgs(fx))
  assert.equal(res.targetKind, 'execution')
  assert.equal(res.uniqueExecutionOwnership.unique, true)
  assert.equal(fx.store.getTakeover(childRef).scope.state, 'cancelled', 'cancelled child never revived')
  const readyKeys = collectReadyQueue(fx.store.listTakeovers()).map(e => e.key)
  assert.ok(readyKeys.includes(fx.ref.key))
  assert.ok(!readyKeys.includes(childRef.key))
})

test('reverse fails closed when GitHub issue/sub-issue read fails, without writing intake state', async t => {
  const fx = await seedStartedLeaf(t)
  const childRef = refOf(202)
  const childIssue = issueOf(childRef)
  fx.store.refreshPlan({ ref: fx.ref, sessionId: 'session-main-1', plan: { version: 1, items: [{ key: fx.ref.key, parentKey: null, included: true, title: fx.issue.title, role: 'summary', summary: true, readiness: { readyToStart: true }, queue: { ready: true, readyAt: '2026-12-26T00:00:00.000Z' } }, { key: childRef.key, parentKey: fx.ref.key, included: true, title: childIssue.title }], summary: {} } })
  fx.store.takeOver({ space: fx.space, ref: childRef, issue: childIssue, sessionId: 'session-main-1', claimMainSession: false })
  fx.store.adjustScope({ space: fx.space, rootRef: fx.ref, changes: [{ action: 'cancel', ref: childRef, issue: childIssue }], sessionId: 'session-main-1', claimMainSession: false })
  const before = fs.readFileSync(fx.intakeFile, 'utf8')
  await assert.rejects(
    () => executeOwnerConvert(convertArgs(fx, { readIssue: async () => { throw new Error('gh api rate limit 403 network timeout') } })),
    error => error.code === 'OWNER_CONVERT_GITHUB_UNVERIFIED',
  )
  assert.equal(fs.readFileSync(fx.intakeFile, 'utf8'), before)
})

test('forward rejects when another active ticket overlaps the same worktree, with zero intake writes', async t => {
  const fx = await seedStartedLeaf(t)
  fx.store.applyOwnerConvert({ space: fx.space, ref: fx.ref, targetKind: 'execution', sessionId: 'session-main-1', remaining: { instruction: 'x' } })
  const otherRef = refOf(203)
  const otherIssue = issueOf(otherRef)
  fx.store.takeOver({ space: fx.space, ref: otherRef, issue: otherIssue, sessionId: 'session-main-1', claimMainSession: false })
  const otherAcq = fx.executionStore.acquireSeat({ space: fx.space, intake: fx.store.getTakeover(otherRef), slot: { slotId: 'slot-other-203', status: 'granted', spaceId: fx.space.id, issueKey: otherRef.key, resources: [] } })
  fx.executionStore.update(otherAcq.record.id, next => { next.worktreePath = fx.wt.wtDir })
  const before = fs.readFileSync(fx.intakeFile, 'utf8')
  await assert.rejects(
    () => executeOwnerConvert(convertArgs(fx, { agent: agentWith('session-main-1', `请将 ${fx.refInput} 转为汇总单`) })),
    error => error.code === 'OWNER_CONVERT_EXECUTION_OVERLAP',
  )
  assert.equal(fs.readFileSync(fx.intakeFile, 'utf8'), before)
})

test('subagent/delegated caller session and mismatched targetKind parameter are rejected without writes', async t => {
  const fx = await seedStartedLeaf(t)
  const before = fs.readFileSync(fx.intakeFile, 'utf8')
  await assert.rejects(
    () => executeOwnerConvert(convertArgs(fx, { agent: agentWith('session-owner-1', `将 ${fx.refInput} 转为执行单`, { headerExtra: { parentSession: 'session-main-1', origin: 'subagent' } }) })),
    error => error.code === 'MAIN_SESSION_REQUIRED',
  )
  await assert.rejects(
    () => executeOwnerConvert(convertArgs(fx, { targetKind: 'summary' })),
    error => error.code === 'OWNER_CONVERT_DIRECTION_MISMATCH',
  )
  assert.equal(fs.readFileSync(fx.intakeFile, 'utf8'), before)
})

test('offline npm pack tarball contains nested convert module and imports cleanly', async () => {
  const pluginDir = path.resolve('plugin/dsh-ghost-hive')
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-213-pack-'))
  try {
    const tarballName = execFileSync('npm', ['pack', '--pack-destination', outDir, '--loglevel=error'], { cwd: pluginDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, npm_config_cache: path.join(outDir, 'npm-cache') } }).trim().split('\n').pop()
    const extractDir = path.join(outDir, 'extract')
    fs.mkdirSync(extractDir)
    execFileSync('tar', ['-xzf', path.join(outDir, tarballName), '-C', extractDir])
    const convertPath = path.join(extractDir, 'package', 'lib', 'owner', 'convert.js')
    assert.ok(fs.existsSync(convertPath), 'packed tarball must include lib/owner/convert.js')
    const mod = await import(pathToFileURL(convertPath).href)
    assert.equal(typeof mod.parseOwnerConvertCommand, 'function')
    assert.equal(mod.parseOwnerConvertCommand('请将 acme-org/service-alpha#100 转为汇总单', refOf(100)).targetKind, 'summary')
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})
