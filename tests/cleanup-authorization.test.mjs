import { resumeManagement } from './resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { apply } from '../plugin/dsh-ghost-hive/index.js'
import { openStartAuthorizationStore } from '../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { openCleanupAuthStore } from '../plugin/dsh-ghost-hive/lib/permission/cleanup-auth-store.js'
import { evaluateCleanupPolicy, matchCleanupAllowlist } from '../plugin/dsh-ghost-hive/lib/authorization/cleanup-policy.js'
import { DEFAULT_SESSION_IDLE_MS } from '../plugin/dsh-ghost-hive/lib/cleanup-session-archive.js'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openMainSettleStore } from '../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { planFingerprintOf } from '../plugin/dsh-ghost-hive/lib/main-settle.js'
import { prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'

const execFileAsync = promisify(execFile)
const T0 = Date.parse('2026-12-26T00:00:00.000Z')
const IDLE_NOW = T0 + DEFAULT_SESSION_IDLE_MS + 60 * 60 * 1000
const REPO = 'github.com/acme-org/service'

function tmpDir(prefix = 'hive-c126-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function endedTurnEvents(atMs) {
  return [
    { seq: 1, type: 'turn/start', time: atMs - 60000, data: { turn: 1 } },
    { seq: 2, type: 'turn/end', time: atMs, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

function fakeRegistry({ pinned = [], archived = [], active = [] } = {}) {
  return {
    pinnedSessionIds: [...pinned],
    archivedSessionIds: [...archived],
    active: new Set(active),
    archiveCalls: [],
    workspaces: new Map(),
    get(id) { return this.workspaces.get(id) ?? null },
    list() { return [...this.workspaces.values()] },
    async archiveSession(sessionId, options = {}) {
      this.archiveCalls.push({ sessionId, options })
      if (this.active.has(sessionId)) throw Object.assign(new Error('session active'), { code: 'WORKSPACE_ACTIVE_SESSION' })
      if (!this.archivedSessionIds.includes(sessionId)) this.archivedSessionIds.push(sessionId)
      this.pinnedSessionIds = this.pinnedSessionIds.filter(id => id !== sessionId)
    },
  }
}

// ---------- Policy unit tests ----------

test('cleanup policy is independent from merge and forbidden always wins over grants/full', async (t) => {
  const root = tmpDir(); t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openStartAuthorizationStore({ filePath: path.join(root, 'policy.json') })
  const grants = openCleanupAuthStore({ filePath: path.join(root, 'grants.json'), now: () => IDLE_NOW })
  store.setMode({ scope: 'global', id: null }, 'full', { action: 'merge' })
  let d = await evaluateCleanupPolicy({ store, grantStore: grants, repoKey: REPO, issueKey: REPO + '#20', spaceId: 'sp1', planDigest: 'a'.repeat(64) })
  assert.equal(d.effect, 'confirm')
  store.setMode({ scope: 'global', id: null }, 'full', { action: 'cleanup' })
  d = await evaluateCleanupPolicy({ store, grantStore: grants, repoKey: REPO, issueKey: REPO + '#20', spaceId: 'sp1', planDigest: 'a'.repeat(64) })
  assert.deepEqual([d.effect, d.reason, d.action], ['allow', 'full-authorization', 'cleanup'])
  grants.recordGrant({ issueKey: REPO + '#20', repoKey: REPO, spaceId: 'sp1', planDigest: 'a'.repeat(64), policyRevision: store.revision(), source: { sessionId: 's-main' } })
  store.setForbidden({ scope: 'space', id: 'sp1' }, true, { action: 'cleanup' })
  d = await evaluateCleanupPolicy({ store, grantStore: grants, repoKey: REPO, issueKey: REPO + '#20', spaceId: 'sp1', planDigest: 'a'.repeat(64) })
  assert.deepEqual([d.effect, d.reason], ['deny', 'forbidden'])
})

test('cleanup four modes: allowlist exact repo/issue, model allow/deny/uncertain, manual grant bound to preview digest and single-use', async (t) => {
  const root = tmpDir(); t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = openStartAuthorizationStore({ filePath: path.join(root, 'policy.json') })
  let clock = IDLE_NOW
  const grants = openCleanupAuthStore({ filePath: path.join(root, 'grants.json'), ttlMs: 10 * 60 * 1000, now: () => clock })
  const pos = { scope: 'global', id: null }
  const base = { store, grantStore: grants, repoKey: REPO, issueKey: REPO + '#20', spaceId: 'sp1', planDigest: 'b'.repeat(64) }

  store.setMode(pos, 'allowlist', { action: 'cleanup' })
  assert.equal(matchCleanupAllowlist({ repoKey: REPO, issueKey: base.issueKey }, [REPO + '@dev']).hit, false, 'branch-qualified merge entry must not match cleanup')
  assert.equal((await evaluateCleanupPolicy(base)).effect, 'confirm')
  store.addAllow(pos, REPO, { action: 'cleanup' })
  assert.equal((await evaluateCleanupPolicy(base)).reason, 'allowlist-hit')
  assert.equal(matchCleanupAllowlist({ repoKey: REPO, issueKey: REPO + '#99' }, [REPO]).hit, true)
  assert.equal(matchCleanupAllowlist({ repoKey: 'github.com/acme-org/other', issueKey: 'github.com/acme-org/other#20' }, [REPO]).hit, false)

  store.clearScope(pos, { action: 'cleanup' })
  store.setMode(pos, 'model', { action: 'cleanup' })
  assert.equal((await evaluateCleanupPolicy({ ...base, authorizeModel: async () => ({ decision: 'allow', reason: 'ok', provider: 'p', model: 'm' }) })).effect, 'allow')
  assert.equal((await evaluateCleanupPolicy({ ...base, authorizeModel: async () => ({ decision: 'deny', reason: 'no' }) })).reason, 'model-denied')
  assert.equal((await evaluateCleanupPolicy({ ...base, authorizeModel: async () => ({ decision: 'uncertain', reason: 'model-unavailable' }) })).effect, 'confirm')

  store.clearScope(pos, { action: 'cleanup' })
  store.setMode(pos, 'manual', { action: 'cleanup' })
  assert.equal((await evaluateCleanupPolicy(base)).effect, 'confirm')
  grants.recordGrant({ issueKey: base.issueKey, repoKey: base.repoKey, spaceId: base.spaceId, planDigest: 'c'.repeat(64), policyRevision: store.revision(), source: { sessionId: 's-main' } })
  assert.equal((await evaluateCleanupPolicy(base)).effect, 'confirm', 'different planDigest must not match grant')
  const g = grants.recordGrant({ issueKey: base.issueKey, repoKey: base.repoKey, spaceId: base.spaceId, planDigest: base.planDigest, policyRevision: store.revision(), source: { sessionId: 's-main' } })
  const ok = await evaluateCleanupPolicy(base)
  assert.deepEqual([ok.effect, ok.reason, ok.grant.id], ['allow', 'user-confirmed', g.id])
  grants.consumeGrant(g.id)
  assert.equal((await evaluateCleanupPolicy(base)).effect, 'confirm', 'grant is single-use')
  const expired = grants.recordGrant({ issueKey: base.issueKey, repoKey: base.repoKey, spaceId: base.spaceId, planDigest: base.planDigest, policyRevision: store.revision(), source: { sessionId: 's-main' } })
  clock += 11 * 60 * 1000
  assert.equal(grants.findValidGrant({ issueKey: base.issueKey, planDigest: base.planDigest, policyRevision: store.revision() }), null, 'expired grant ignored')
  assert.equal(grants.consumeGrant(expired.id), null, 'expired approval cannot be consumed after a pending preview')
})

import { planSessionArchives as planRoleArchives } from '../plugin/dsh-ghost-hive/lib/cleanup-session-archive.js'

test('session archive planner for this issue scope only selects finished role sessions and excludes ordinary/pinned/keep', async () => {
  const oldAt = T0
  const events = new Map(['s-exec-idle', 's-pinned', 's-active', 's-review'].map(id => [id, endedTurnEvents(oldAt)]))
  const registry = fakeRegistry({ pinned: ['s-pinned'] })
  const plan = await planRoleArchives({
    spaceId: 'sp1', scopeIssueKeys: [REPO + '#20'],
    executionStore: { list: () => [
      { id: 'e1', spaceId: 'sp1', issueKey: REPO + '#20', status: 'settled', seats: [], deliveries: [], sessionId: 's-exec-idle', originalSessionId: 's-exec-idle', sessions: [{ sessionId: 's-exec-idle' }] },
      { id: 'e2', spaceId: 'sp1', issueKey: REPO + '#20', status: 'active', seats: [], deliveries: [], sessionId: 's-active', originalSessionId: 's-active', sessions: [{ sessionId: 's-active' }] },
      { id: 'e3', spaceId: 'sp1', issueKey: REPO + '#20', status: 'settled', seats: [], deliveries: [], sessionId: 's-pinned', originalSessionId: 's-pinned', sessions: [{ sessionId: 's-pinned' }] },
    ] },
    reviewStore: { list: () => [{ id: 'r1', spaceId: 'sp1', issueKey: REPO + '#20', status: 'passed', reviewer: { sessionId: 's-review' }, rounds: [{ reviewerSessionId: 's-review' }] }] },
    adjudicationStore: { list: () => [] },
    workspaceRegistry: registry, readEvents: async id => events.get(id) ?? [], now: () => IDLE_NOW, idleMs: DEFAULT_SESSION_IDLE_MS,
  })
  assert.deepEqual(plan.candidates.map(c => c.sessionId), ['s-exec-idle', 's-review'])
  const excluded = Object.fromEntries(plan.excluded.map(e => [e.sessionId, e.reasons.map(r => r.code)]))
  assert.ok(excluded['s-active'].length > 0 && excluded['s-pinned'].length > 0)
})



// ---------- Real production entry integration ----------

async function git(cwd, args) { return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }) }

async function initGitFixture() {
  const root = tmpDir('hive-c126-git-')
  const remote = path.join(root, 'remote.git')
  const seed = path.join(root, 'seed')
  const checkout = path.join(root, 'checkout')
  await execFileAsync('git', ['init', '--bare', remote])
  fs.mkdirSync(seed)
  await git(seed, ['init', '-b', 'main'])
  await git(seed, ['config', 'user.email', 'hive@example.test'])
  await git(seed, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(seed, 'README.md'), '# fixture\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'initial'])
  await git(seed, ['remote', 'add', 'origin', remote])
  await git(seed, ['push', 'origin', 'main'])
  await git(seed, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(seed, 'dev.txt'), 'dev base\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'dev base'])
  await git(seed, ['push', 'origin', 'dev'])
  await git(seed, ['checkout', 'main'])
  await execFileAsync('git', ['clone', remote, checkout])
  await git(checkout, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/service.git'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  await git(checkout, ['branch', 'dev', 'refs/remotes/origin/dev'])
  const devTip = (await git(checkout, ['rev-parse', 'dev'])).stdout.trim()
  return { root, remote, checkout: fs.realpathSync(checkout), devTip }
}

function localFetchExec(localRemote) {
  return async (file, args, options) => {
    if (file !== 'git' || !args.includes('fetch')) return execFileAsync(file, args, options)
    const i = args.indexOf('fetch')
    const remote = args[i + 2], branch = args[i + 3]
    const cwd = args[args.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...args.slice(0, i), 'fetch', '--no-tags', localRemote, branch], options)
    const head = (await git(cwd, ['rev-parse', 'FETCH_HEAD'])).stdout.trim()
    await git(cwd, ['update-ref', 'refs/remotes/' + remote + '/' + branch, head])
    return result
  }
}

async function mergeInto(checkout, targetBranch, sourceCommit) {
  const target = (await git(checkout, ['rev-parse', targetBranch])).stdout.trim()
  const tree = (await git(checkout, ['merge-tree', '--write-tree', target, sourceCommit])).stdout.trim().split('\n')[0]
  const commit = (await git(checkout, ['commit-tree', tree, '-p', target, '-p', sourceCommit, '-m', 'deliver'])).stdout.trim()
  await git(checkout, ['update-ref', 'refs/heads/' + targetBranch, commit])
  return commit
}

function refOf(number) { return { key: REPO + '#' + number, repoKey: REPO, host: 'github.com', owner: 'acme-org', repo: 'service', number } }
function issueOf(number, state = 'CLOSED') { return { url: 'https://github.com/acme-org/service/issues/' + number, title: 'Issue ' + number, state, labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: new Date(T0).toISOString(), closedAt: state === 'CLOSED' ? new Date(T0).toISOString() : null } }

async function seedMainState({ settled = true } = {}) {
  const fixture = await initGitFixture()
  const stateDir = path.join(fixture.root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hiveStore.createSpace({ name: 'Alpha' })
  hiveStore.bindWorkspace({
    spaceId: created.id,
    workspace: { id: 'ws-1', title: 'checkout', path: fixture.checkout },
    repoFacts: {
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    },
  })
  const space = hiveStore.getSpace(created.id)
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const rootItem = { role: 'root', included: true, cancelled: false, key: REPO + '#20', repoKey: REPO, number: 20 }
  const child21 = { role: 'child', included: true, cancelled: false, key: REPO + '#21', repoKey: REPO, number: 21, parentKey: REPO + '#20' }
  const child22 = { role: 'child', included: true, cancelled: false, key: REPO + '#22', repoKey: REPO, number: 22, parentKey: REPO + '#20' }
  const plan = { version: 1, items: [rootItem, child21, child22] }
  intakeStore.takeOverPlan({ space, rootRef: refOf(20), rootIssue: issueOf(20), plan, included: [
    { ref: refOf(21), issue: issueOf(21), item: child21 },
    { ref: refOf(22), issue: issueOf(22), item: child22 },
  ], sessionId: 's-main', startRequested: true })
  intakeStore.takeOver({ space, ref: refOf(99), issue: issueOf(99), sessionId: 's-main', claimMainSession: false, startRequested: true })
  const rootIntake = intakeStore.getTakeover(refOf(20))
  const childIntake21 = intakeStore.getTakeover(refOf(21))
  const childIntake22 = intakeStore.getTakeover(refOf(22))
  const otherIntake = intakeStore.getTakeover(refOf(99))

  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const iterationStore = openIterationStore(path.join(stateDir, 'iterations.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const mainSettleStore = openMainSettleStore(path.join(stateDir, 'main-settles.json'))
  const mkSlot = intake => ({ slotId: 'slot-' + intake.number, status: 'granted', spaceId: space.id, issueKey: intake.repoKey + '#' + intake.number, acquiredAt: new Date(T0).toISOString() })
  const mkEnv = { env: { PATH: process.env.PATH, HOME: fixture.root } }

  const prep21 = await prepareIssueWorktree({ space, intake: childIntake21, slot: mkSlot(childIntake21), store: worktreeStore, iterationStore, exec: localFetchExec(fixture.remote), ...mkEnv })
  const prep22 = await prepareIssueWorktree({ space, intake: childIntake22, slot: mkSlot(childIntake22), store: worktreeStore, iterationStore, exec: localFetchExec(fixture.remote), ...mkEnv })
  fs.writeFileSync(path.join(prep21.record.path, 'work.txt'), 'work\n')
  await git(prep21.record.path, ['add', '.'])
  await git(prep21.record.path, ['commit', '-m', 'work'])
  const source21 = (await git(prep21.record.path, ['rev-parse', 'HEAD'])).stdout.trim()
  const iterBranch = iterationStore.list()[0].branch
  await git(fixture.checkout, ['update-ref', 'refs/heads/' + iterBranch, source21])
  const delivered = await mergeInto(fixture.checkout, 'dev', source21)
  const exec21 = executionStore.acquireSeat({ space, intake: childIntake21, slot: mkSlot(childIntake21) }).record
  executionStore.update(exec21.id, next => { next.status = 'settled'; next.worktreeId = prep21.record.id; next.worktreePath = prep21.record.path; next.branch = prep21.record.branch; next.sessionId = 's-exec-idle'; next.originalSessionId = 's-exec-idle'; next.sessions = [{ sessionId: 's-exec-idle', replaces: null, reason: 'initial' }] })
  executionStore.releaseSeat(exec21.id, { reason: 'done' })
  const exec22 = executionStore.acquireSeat({ space, intake: childIntake22, slot: mkSlot(childIntake22) }).record
  executionStore.update(exec22.id, next => { next.status = 'settled'; next.worktreeId = prep22.record.id; next.worktreePath = prep22.record.path; next.branch = prep22.record.branch; next.sessionId = 's-pinned'; next.originalSessionId = 's-pinned'; next.sessions = [{ sessionId: 's-pinned', replaces: null, reason: 'initial' }] })
  executionStore.releaseSeat(exec22.id, { reason: 'done' })

  const prep99 = await prepareIssueWorktree({ space, intake: otherIntake, slot: mkSlot(otherIntake), store: worktreeStore, exec: localFetchExec(fixture.remote), ...mkEnv })

  const delivery = mainSettleStore.approve({
    spaceId: space.id, mainKey: REPO, mainNumber: 20, repoKey: REPO, candidateId: 'final-candidate-1',
    pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' },
    approval: { candidateCommit: source21, targetBranch: 'dev', approvedBy: 'alice', approvedAt: new Date(T0).toISOString(), instruction: 'approve', source: { kind: 'native-user-turn', sessionId: 's-main', seq: 5, at: new Date(T0).toISOString() } },
    target: { branch: 'dev', head: fixture.devTip, verifiedAt: new Date(T0).toISOString() },
  })
  mainSettleStore.recordReceipt(delivery.id, { state: 'confirmed', phase: 'merge', prNumber: 1000, prUrl: 'https://github.com/acme-org/service/pull/1000', head: delivered, base: fixture.devTip, detail: 'merged' })
  if (settled) mainSettleStore.saveSummary({
    id: 'main-summary-1', spaceId: space.id, mainKey: REPO, mainNumber: 20, status: 'settled', generatedAt: new Date(T0).toISOString(),
    repos: [{ repoKey: REPO, candidateId: 'final-candidate-1', status: 'delivered', pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' }, approvedVersion: source21, deliveredVersion: delivered, changes: [], risks: [], gaps: [], sources: [], detail: null, approvedBy: 'alice' }],
    remaining: [], mainClose: { at: new Date(T0).toISOString(), eventId: 'evt-main-close' },
    mainCloseAttempt: { number: 20, state: 'closed', closedAt: new Date(T0).toISOString(), responseAt: new Date(T0).toISOString() },
    planFingerprint: planFingerprintOf(rootIntake),
    receipts: [{ state: 'confirmed', eventId: 'evt-main-close', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, detail: 'closed', receivedAt: new Date(T0).toISOString() }],
  })

  const idleAt = Date.now() - 48 * 3600 * 1000
  const eventsBySession = {
    's-exec-idle': endedTurnEvents(idleAt),
    's-pinned': endedTurnEvents(idleAt),
    's-ordinary': endedTurnEvents(idleAt),
    's-main': endedTurnEvents(Date.now()),
  }
  fs.mkdirSync(path.join(fixture.root, 'session-archive'), { recursive: true })
  for (const id of Object.keys(eventsBySession)) fs.writeFileSync(path.join(fixture.root, 'session-archive', id + '.json'), '{}\n')

  const registry = fakeRegistry({ pinned: ['s-pinned', 's-ordinary'] })
  registry.workspaces.set('ws-1', { id: 'ws-1', path: fixture.checkout, sessionIds: ['s-main', ...Object.keys(eventsBySession)] })

  return { fixture, stateDir, space, rootIntake, prep21, prep22, prep99, sessionEvents: eventsBySession, eventsBySession, registry }
}

async function bootProduction(scene) {
  const policyStore = openStartAuthorizationStore({ filePath: path.join(scene.stateDir, 'start-authorization.json') })
  const capturedTools = [], capturedCommands = []
  const noop = () => {}
  const services = {
    tools: { register: def => capturedTools.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: scene.registry,
    sessionController: { events: async ({ address }) => ({ records: scene.eventsBySession[address.sessionId] ?? [], hasMore: false }) },
    sessions: {}, agents: {}, permissionPresets: {}, jobs: {}, subagents: {}, userQuestions: {},
    llm: { stream: () => (async function* () { yield { type: 'text-delta', text: JSON.stringify({ decision: 'allow', reason: 'stub-allow' }) } })() },
    commands: { register: def => { capturedCommands.push(def); return noop } },
  }
  const ctx = {
    get: name => services[name],
    on: noop, emit: noop, effect: noop, reflect: { provide: noop },
    workspaceRegistry: scene.registry,
    tools: services.tools, commands: services.commands, userQuestions: services.userQuestions,
    inject: (_deps, cb) => cb(ctx),
  }
  const applied = apply(ctx, {
    stateDir: scene.stateDir, autoCleanup: true, cleanupKeepSessionIds: ['s-pinned'], startAuthorizationStore: policyStore,
    sessionRecovery: async ({ sessionIds }) => sessionIds.every(id => fs.existsSync(path.join(scene.fixture.root, 'session-archive', id + '.json')))
      ? { recoverable: true, evidence: 'session archives verified outside worktree' }
      : { recoverable: false, reason: 'missing archive' },
  })
  const tool = name => capturedTools.find(t => t.name === name)
  const cmd = name => capturedCommands.find(c => c.name === name)
  const mainAgent = { id: 's-main', session: { id: 's-main', header: { origin: 'user', cwd: scene.fixture.checkout } } }
  await resumeManagement(tool('hive_lifecycle'), mainAgent.id, scene.fixture.checkout)
  return { cleanupService: applied.cleanupService, tool, cmd, mainAgent, policyStore }
}

test('cleanup authorization alone cannot archive sessions before delivery is proven', async t => {
  const scene = await seedMainState({ settled: false })
  t.after(() => fs.rmSync(scene.fixture.root, { recursive: true, force: true }))
  const app = await bootProduction(scene)
  app.policyStore.setMode({ scope: 'global' }, 'full', { action: 'cleanup' })
  const args = { space: scene.space, intake: scene.rootIntake, agent: app.mainAgent }
  assert.equal((await app.cleanupService.previewMain(args)).plan.delivery.settled, false)
  await app.cleanupService.executeMain(args)
  assert.equal(scene.registry.archiveCalls.length, 0)
  assert.equal(fs.existsSync(scene.prep21.record.path), true)
})

test('production entry: preview and unapproved execute preserve scene; forbidden wins over grant; plan changes invalidate grant', async (t) => {
  const scene = await seedMainState()
  t.after(() => fs.rmSync(scene.fixture.root, { recursive: true, force: true }))
  const app = await bootProduction(scene)
  const ref = 'github.com/acme-org/service#20'
  const previewOut = await app.tool('hive_preview_main_cleanup').execute({ main: 'acme-org/service#20' }, { agent: app.mainAgent })
  assert.equal(previewOut.preview.delivery.settled, true, JSON.stringify(previewOut.preview.delivery))
  assert.ok(previewOut.preview.reclaimable.length >= 1, JSON.stringify(previewOut.preview.preserved))
  assert.match(previewOut.preview.planDigest, /^[0-9a-f]{64}$/)
  assert.equal(fs.existsSync(scene.prep21.record.path), true)

  const cmd = app.cmd('hive-cleanup-auth')
  assert.ok(cmd, 'human /hive-cleanup-auth command registered')
  const unauth = await cmd.handler({ rawInput: '/hive-cleanup-auth execute ' + ref, agent: app.mainAgent })
  assert.equal(unauth.kind, 'success', unauth.text)
  assert.equal(fs.existsSync(scene.prep21.record.path), true)
  assert.equal(scene.registry.archiveCalls.length, 0)

  // Non-main session cannot approve a grant.
  const outsider = { id: 's-other', session: { id: 's-other', header: { origin: 'user', cwd: scene.fixture.checkout } } }
  const deniedApprove = await cmd.handler({ rawInput: '/hive-cleanup-auth approve ' + ref, agent: outsider })
  assert.equal(deniedApprove.kind, 'error')

  const approve1 = await cmd.handler({ rawInput: '/hive-cleanup-auth approve ' + ref, agent: app.mainAgent })
  assert.equal(approve1.kind, 'success', approve1.text)
  const policyStore = app.policyStore
  policyStore.setForbidden({ scope: 'space', id: scene.space.id }, true, { action: 'cleanup' })
  await cmd.handler({ rawInput: '/hive-cleanup-auth execute ' + ref, agent: app.mainAgent })
  assert.equal(fs.existsSync(scene.prep21.record.path), true, 'forbidden overrides existing grant')
  assert.equal(scene.registry.archiveCalls.length, 0)
  policyStore.setForbidden({ scope: 'space', id: scene.space.id }, false, { action: 'cleanup' })

  // Dirty a worktree after approve: preview digest changes AND resource is unsafe; old grant never reclaims it.
  fs.writeFileSync(path.join(scene.prep21.record.path, 'dirty.txt'), 'uncommitted\n')
  await cmd.handler({ rawInput: '/hive-cleanup-auth execute ' + ref, agent: app.mainAgent })
  assert.equal(fs.existsSync(scene.prep21.record.path), true)
  fs.rmSync(path.join(scene.prep21.record.path, 'dirty.txt'))
})

test('production entry: auto-settlement unauthorized preserves; authorized full policy reclaims only clean verified items and archives eligible idle sessions natively', async (t) => {
  const scene = await seedMainState()
  t.after(() => fs.rmSync(scene.fixture.root, { recursive: true, force: true }))
  const app = await bootProduction(scene)
  assert.ok(app.cleanupService && typeof app.cleanupService.afterSettlement === 'function')

  const unauth = await app.cleanupService.afterSettlement({ space: scene.space, intake: scene.rootIntake, settlement: { settled: true, reused: false } })
  assert.equal(unauth.status, 'unauthorized')
  assert.equal(fs.existsSync(scene.prep21.record.path), true)
  assert.equal(scene.registry.archiveCalls.length, 0)

  // Dirty #22 so partial selection is proven inside the trusted scope.
  fs.writeFileSync(path.join(scene.prep22.record.path, 'uncommitted.txt'), 'keep me\n')
  app.policyStore.setMode({ scope: 'space', id: scene.space.id }, 'full', { action: 'cleanup' })

  const allowed = await app.cleanupService.afterSettlement({ space: scene.space, intake: scene.rootIntake, settlement: { settled: true, reused: false } })
  assert.equal(allowed.status, 'partial', JSON.stringify(allowed))
  assert.equal(fs.existsSync(scene.prep21.record.path), false, 'clean verified worktree reclaimed')
  assert.equal(fs.existsSync(scene.prep22.record.path), true, 'dirty in-scope worktree preserved')
  assert.equal(fs.existsSync(scene.prep99.record.path), true, 'out-of-scope worktree untouched')
  assert.ok(scene.registry.archivedSessionIds.includes('s-exec-idle'), 'long-idle ended exec session natively archived')
  assert.ok(!scene.registry.archivedSessionIds.includes('s-pinned'), 'pinned session never archived')
  assert.ok(!scene.registry.archivedSessionIds.includes('s-ordinary'), 'ordinary session never archived')
  assert.ok(scene.eventsBySession['s-exec-idle'].length > 0, 'native history retained')

  const receipts = openCleanupAuthStore({ filePath: path.join(scene.stateDir, 'cleanup-authorization.json') }).listReceipts({ limit: 20 })
  assert.ok(receipts.some(r => r.action === 'cleanup' && r.effect === 'allow'), 'independent cleanup receipt persisted')
})
test('production manual grant positive loop: approve then execute reclaims only verified clean items, revokes on policy revision change, archives only eligible native sessions', async (t) => {
  const scene = await seedMainState()
  t.after(() => fs.rmSync(scene.fixture.root, { recursive: true, force: true }))
  const app = await bootProduction(scene)
  const cmd = app.cmd('hive-cleanup-auth')
  const ref = REPO + '#20'

  // 1) Dirty #22 (in scope, unsafe) before preview & approve; grant must only reclaim #21.
  fs.writeFileSync(path.join(scene.prep22.record.path, 'dirty.txt'), 'uncommitted\n')
  const previewCmd = await cmd.handler({ rawInput: '/hive-cleanup-auth preview ' + ref, agent: app.mainAgent })
  assert.equal(previewCmd.kind, 'success', previewCmd.text)
  assert.ok(previewCmd.text.includes('保留'))
  const approve = await cmd.handler({ rawInput: '/hive-cleanup-auth approve ' + ref, agent: app.mainAgent })
  assert.equal(approve.kind, 'success', approve.text)

  // 2) Policy revision changes after grant -> old grant no longer valid, zero deletion.
  app.policyStore.setMode({ scope: 'space', id: scene.space.id }, 'manual', { action: 'cleanup' })
  const afterPolicyChange = await cmd.handler({ rawInput: '/hive-cleanup-auth execute ' + ref, agent: app.mainAgent })
  assert.equal(afterPolicyChange.kind, 'success')
  assert.equal(fs.existsSync(scene.prep21.record.path), true, 'policy revision change invalidates old manual grant')

  // 3) Fresh approve on current preview -> execute reclaims only clean #21 and archives idle exec session.
  const approve2 = await cmd.handler({ rawInput: '/hive-cleanup-auth approve ' + ref, agent: app.mainAgent })
  assert.equal(approve2.kind, 'success', approve2.text)
  const executed = await cmd.handler({ rawInput: '/hive-cleanup-auth execute ' + ref, agent: app.mainAgent })
  assert.equal(executed.kind, 'success', executed.text)
  assert.equal(fs.existsSync(scene.prep21.record.path), false, 'clean verified #21 reclaimed')
  assert.equal(fs.existsSync(scene.prep22.record.path), true, 'dirty #22 preserved')
  assert.equal(fs.existsSync(scene.prep99.record.path), true, 'out-of-scope #99 untouched')
  assert.ok(scene.registry.archivedSessionIds.includes('s-exec-idle'))
  assert.ok(!scene.registry.archivedSessionIds.includes('s-pinned'))
  assert.ok(!scene.registry.archivedSessionIds.includes('s-ordinary'))
  for (const call of scene.registry.archiveCalls) assert.notEqual(call.options?.stopActivity, true)

  // Single-use: a second execute has no remaining manual grant and preserves everything new.
  const second = await cmd.handler({ rawInput: '/hive-cleanup-auth execute ' + ref, agent: app.mainAgent })
  assert.ok(second.text.includes('未授权'), second.text)
})

test('cleanup model mode uses cleanup authorizer only (never merge decision) and fails closed to human on uncertain model reply', async (t) => {
  const scene = await seedMainState()
  t.after(() => fs.rmSync(scene.fixture.root, { recursive: true, force: true }))
  const policyStore = openStartAuthorizationStore({ filePath: path.join(scene.stateDir, 'start-authorization.json') })
  policyStore.setMode({ scope: 'space', id: scene.space.id }, 'model', { action: 'cleanup' })
  const app = await bootProduction(scene)
  let seenAction = null
  const store = app.policyStore
  const base = { store, repoKey: REPO, issueKey: REPO + '#20', spaceId: scene.space.id, planDigest: 'd'.repeat(64) }
  const { evaluateCleanupPolicy } = await import('../plugin/dsh-ghost-hive/lib/authorization/cleanup-policy.js')
  assert.equal((await evaluateCleanupPolicy({ ...base, authorizeModel: async input => { seenAction = input.action; return { decision: 'allow', reason: 'preview clean' } } })).effect, 'allow')
  assert.equal(seenAction, 'cleanup')
  const unc = await evaluateCleanupPolicy({ ...base, authorizeModel: async () => ({ decision: 'uncertain', reason: 'model-unavailable' }) })
  assert.equal(unc.effect, 'confirm')
})

test('a role session shared with an unfinished record in another space is never archived', async () => {
  const idleAt = T0
  const registry = fakeRegistry()
  const plan = await planRoleArchives({
    spaceId: 'sp1', scopeIssueKeys: [REPO + '#20'],
    executionStore: { list: () => [
      { id: 'e1', spaceId: 'sp1', issueKey: REPO + '#20', status: 'settled', seats: [], deliveries: [], sessionId: 's-exec-idle', originalSessionId: 's-exec-idle', sessions: [{ sessionId: 's-exec-idle' }] },
      { id: 'e-other', spaceId: 'sp2', issueKey: REPO + '#888', status: 'active', seats: [{ status: 'held' }], deliveries: [], sessionId: 's-exec-idle', originalSessionId: 's-exec-idle', sessions: [{ sessionId: 's-exec-idle' }] },
    ] },
    reviewStore: { list: () => [] }, adjudicationStore: { list: () => [] },
    workspaceRegistry: registry, readEvents: async () => endedTurnEvents(idleAt), now: () => IDLE_NOW,
  })
  assert.equal(plan.candidates.length, 0)
  assert.equal(plan.excluded[0].sessionId, 's-exec-idle')
})
