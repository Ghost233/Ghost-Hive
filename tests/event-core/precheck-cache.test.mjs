import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openCapacitySettings } from '../../plugin/dsh-ghost-hive/lib/capacity-settings.js'
import { openCapacityBackfill } from '../../plugin/dsh-ghost-hive/lib/scheduler.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { assertStandaloneScene } from '../../plugin/dsh-ghost-hive/lib/standalone/scene.js'
import { createPrecheckCache, precheckKeyOf } from '../../plugin/dsh-ghost-hive/lib/precheck-cache.js'

function tempRoot(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-event-core-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function initRepo(dir, name) {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-b', 'dev'])
  git(dir, ['config', 'user.email', 'hive@example.test'])
  git(dir, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(dir, 'README.md'), '# ' + name + '\n')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'initial'])
  git(dir, ['remote', 'add', 'origin', 'https://github.com/acme-org/' + name + '.git'])
}

function waitTick() {
  return new Promise(resolve => setImmediate(resolve))
}

test('precheckCache coalesces concurrent refreshes and discards stale in-flight results on invalidation', async (t) => {
  const calls = []
  const resolvers = []
  const changes = []
  const cache = createPrecheckCache({
    load: async (item) => {
      const index = calls.length
      calls.push(item.fingerprint)
      return await new Promise(resolve => resolvers.push(() => resolve({ headCommit: 'sha-' + index, commitProgress: 'same', ok: true })))
    },
    onChange: (keys) => changes.push(keys),
  })
  t.after(() => cache.dispose())

  const item = { spaceId: 'sp1', repoKey: 'github.com/acme/a', number: 1, fingerprint: 'fp-1' }
  const key = precheckKeyOf(item)
  assert.equal(cache.get(item), null)

  const p1 = cache.ensure(item, { notify: true })
  const p2 = cache.ensure(item, { notify: true })
  assert.equal(calls.length, 1, 'concurrent ensure calls coalesce into one load')

  // Invalidate while first load is in flight: stale result must be discarded and reloaded.
  cache.invalidateIssue(item.repoKey, item.number, { spaceId: item.spaceId })
  resolvers[0]()
  await waitTick()
  assert.equal(calls.length, 2, 'invalidation during load triggers exactly one follow-up load')

  resolvers[1]()
  await Promise.all([p1, p2])
  const cached = cache.get(item)
  assert.ok(cached)
  assert.equal(cached.headCommit, 'sha-1', 'only the post-invalidation result is committed')
  assert.deepEqual(changes.flat(), [key])

  // Fingerprint change invalidates the cached read immediately without calling load.
  assert.equal(cache.get({ ...item, fingerprint: 'fp-2' }), null)
})

test('precheckCache invalidateSpace and reconcile timer respect pause/dispose', async (t) => {
  let paused = false
  const counts = new Map()
  const items = [
    { spaceId: 'sp1', repoKey: 'github.com/acme/a', number: 1, fingerprint: 'fp-a1' },
    { spaceId: 'sp2', repoKey: 'github.com/acme/b', number: 2, fingerprint: 'fp-b2' },
  ]
  const cache = createPrecheckCache({
    load: async (item) => {
      const k = precheckKeyOf(item)
      counts.set(k, (counts.get(k) ?? 0) + 1)
      return { headCommit: 'h-' + counts.get(k), commitProgress: 'same' }
    },
    listItems: () => items,
    isPaused: () => paused,
    reconcileIntervalMs: 30,
  })
  t.after(() => cache.dispose())

  await cache.ensureAll(items)
  assert.equal(counts.get(precheckKeyOf(items[0])), 1)
  assert.equal(counts.get(precheckKeyOf(items[1])), 1)

  cache.invalidateSpace('sp1')
  assert.equal(cache.get(items[0]), null, 'sp1 invalidated')
  assert.ok(cache.get(items[1]), 'sp2 untouched')

  // Pause prevents reconcile timer from spawning loads.
  paused = true
  const beforePause = counts.get(precheckKeyOf(items[1]))
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(counts.get(precheckKeyOf(items[1])), beforePause, 'paused timer does not run loads')

  paused = false
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.ok(counts.get(precheckKeyOf(items[0])) >= 2, 'unpaused reconcile refreshes stale entry')

  cache.dispose()
  const afterDispose = counts.get(precheckKeyOf(items[0]))
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(counts.get(precheckKeyOf(items[0])), afterDispose, 'disposed cache stops timer')
})

test('assertStandaloneScene checks registered branch via injected async exec with zero sync git', async (t) => {
  const root = tempRoot(t)
  const bizDir = path.join(root, 'alpha')
  const wtDir = path.join(root, 'wt-42')
  initRepo(bizDir, 'alpha')
  git(bizDir, ['worktree', 'add', '-b', 'issue/42', wtDir, 'dev'])
  const bizRepo = {
    workspaceId: 'ws-biz', workspacePath: bizDir,
    remote: { name: 'origin', url: 'https://github.com/acme-org/alpha.git', host: 'github.com', owner: 'acme-org', repo: 'alpha' },
    owner: { id: 'owner-biz', sessionId: 'session-owner', role: 'repo-owner' },
  }
  const space = { id: 'sp-1', name: 'Multi', multiRepoMode: true, coordinationRepo: { workspaceId: 'ws-coord' }, businessRepos: [bizRepo], repo: bizRepo, lifecycle: { state: 'active' } }
  const intake = {
    id: 'intake-42', spaceId: space.id, repoKey: 'github.com/acme-org/alpha', host: 'github.com', owner: 'acme-org', repo: 'alpha', number: 42,
    standalone: {
      version: 1, kind: 'business-repo-standalone', workspaceId: 'ws-biz', repoKey: 'github.com/acme-org/alpha',
      ownerId: 'owner-biz', ownerSessionId: 'session-owner', managerRole: 'repo-owner',
      initiatedBy: { kind: 'ordinary-main', sessionId: 'session-origin', workspaceId: 'ws-biz' },
      createdAt: '2026-12-26T00:00:00.000Z',
    },
  }
  const execution = { spaceId: space.id, repoKey: intake.repoKey, number: 42, worktreePath: wtDir, branch: 'issue/42' }
  const execCalls = []
  const fakeExec = async (cmd, args) => {
    execCalls.push([cmd, ...args])
    const joined = args.join(' ')
    if (joined.includes('rev-parse --show-toplevel')) return { stdout: args[1] + '\n' }
    if (joined.includes('remote get-url --all origin')) return { stdout: 'https://github.com/acme-org/alpha.git\n' }
    if (joined.includes('rev-parse --git-common-dir')) return { stdout: path.join(bizDir, '.git') + '\n' }
    if (joined.includes('symbolic-ref --quiet HEAD')) return { stdout: 'refs/heads/issue/other\n' }
    return { stdout: '' }
  }
  await assert.rejects(
    assertStandaloneScene({ space, intake, execution, exec: fakeExec }),
    { code: 'STANDALONE_WORKTREE_MISMATCH' },
  )
  assert.ok(execCalls.some(call => call.includes('symbolic-ref')), 'branch check must execute through async exec, not execFileSync')
})

test('openCapacityBackfill preview never calls precheck while tick awaits precheck first', async () => {
  const order = []
  let ready = false
  const backfill = openCapacityBackfill({
    intakeStore: {
      listTakeovers: () => [{
        id: 'i1', spaceId: 'sp1', repoKey: 'github.com/acme/a', number: 1, title: 'T', issueState: 'OPEN',
        takeover: { state: 'taken-over' }, startIntent: { requested: true }, queue: { ready: true },
      }],
    },
    executionStore: { list: () => [], getByIssue: () => null },
    resumeOf: () => ready ? { action: 'resume', deliveryId: 'd1', instruction: 'go' } : { action: 'skip', state: 'precheck-pending' },
    precheck: async () => { order.push('precheck'); ready = true },
    dispatch: async () => { order.push('dispatch'); return { sessionId: 's1', deliveries: [{ id: 'd1', status: 'accepted' }], seats: [{ status: 'held' }] } },
  })
  backfill.preview()
  assert.deepEqual(order, [], 'preview must never invoke async precheck')
  await backfill.tick()
  assert.deepEqual(order, ['precheck', 'dispatch'])
})

test('capacityService isPaused reads flag directly, settings performs zero git, and dispatch re-verifies standalone scene fresh', async (t) => {
  const root = tempRoot(t)
  const bizDir = path.join(root, 'alpha')
  const wtDir = path.join(root, 'wt-42')
  initRepo(bizDir, 'alpha')
  git(bizDir, ['worktree', 'add', '-b', 'issue/42', wtDir, 'dev'])
  const baseCommit = git(wtDir, ['rev-parse', 'HEAD'])
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const settings = openCapacitySettings({ filePath: path.join(stateDir, 'capacity.json'), capacity: 2 })
  const repoKey = 'github.com/acme-org/alpha'
  const bodyText = '# Task\n- [x] step 1\n- [ ] step 2\n'
  const bizRepo = {
    workspaceId: 'ws-biz', workspacePath: bizDir,
    remote: { name: 'origin', url: 'https://github.com/acme-org/alpha.git', host: 'github.com', owner: 'acme-org', repo: 'alpha' },
    owner: { id: 'owner-biz', sessionId: 'session-owner', role: 'repo-owner' },
  }
  const space = { id: 'sp-1', name: 'Multi', multiRepoMode: true, coordinationRepo: { workspaceId: 'ws-coord' }, businessRepos: [bizRepo], repo: bizRepo, lifecycle: { state: 'active' } }
  const intake = {
    id: 'intake-42', spaceId: space.id, repoKey, host: 'github.com', owner: 'acme-org', repo: 'alpha', number: 42,
    url: 'https://github.com/acme-org/alpha/issues/42', title: 'Standalone', issueState: 'OPEN',
    bodyExcerpt: bodyText, takeover: { state: 'taken-over', sessionId: 'session-origin' },
    startIntent: { requested: true, sessionId: 'session-origin' }, queue: { ready: true },
    standalone: {
      version: 1, kind: 'business-repo-standalone', workspaceId: 'ws-biz', repoKey,
      ownerId: 'owner-biz', ownerSessionId: 'session-owner', managerRole: 'repo-owner',
      initiatedBy: { kind: 'ordinary-main', sessionId: 'session-origin', workspaceId: 'ws-biz' },
      createdAt: '2026-12-26T00:00:00.000Z',
    },
  }
  const slot = { slotId: 'slot-seed-1', status: 'granted', spaceId: space.id, issueKey: repoKey + '#42' }
  const { record: execRecord } = executionStore.acquireSeat({ space, intake, slot })
  executionStore.update(execRecord.id, next => {
    next.sessionId = 'session-exec'
    next.originalSessionId = 'session-exec'
    next.worktreePath = wtDir
    next.branch = 'issue/42'
    next.baseCommit = baseCommit
    next.sessions = [{ sessionId: 'session-exec', openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: null, workspaceId: 'ws-wt' }]
    next.deliveries = [{ id: 'd-0', sessionId: 'session-exec', status: 'observed', endKind: 'completed', userSeq: 1, endSeq: 3 }]
  })
  executionStore.releaseSeat(execRecord.id, { reason: 'test-settled' })

  let gitSpawnCount = 0
  const origPath = process.env.PATH
  const fakeBin = path.join(root, 'bin')
  fs.mkdirSync(fakeBin, { recursive: true })
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  const gitLog = path.join(root, 'git.log')
  fs.writeFileSync(path.join(fakeBin, 'git'), '#!/bin/sh\necho x >> ' + JSON.stringify(gitLog) + '\nexec ' + JSON.stringify(realGit) + ' "$@"\n', { mode: 0o755 })
  process.env.PATH = fakeBin + path.delimiter + origPath
  t.after(() => { process.env.PATH = origPath })
  const countGit = () => fs.existsSync(gitLog) ? fs.readFileSync(gitLog, 'utf8').trim().split('\n').filter(Boolean).length : 0

  const registry = { get: id => id === 'ws-biz' ? { id, path: bizDir } : id === 'ws-wt' ? { id, path: wtDir } : null }
  const sessionController = {
    state: async () => ({ running: false, pendingInput: [], queue: [] }),
    list: async () => ({ items: [{ sessionId: 'session-exec', cwd: wtDir }] }),
    events: async () => ({ records: [], hasMore: false }),
    prompt: async () => ({ accepted: true }),
  }
  const ctx = {
    get: name => name === 'workspaceRegistry' ? registry : name === 'sessionController' ? sessionController : name === 'agents' ? { get: () => ({ status: 'idle' }) } : name === 'subagents' ? { waitForTreeWork: async () => false } : null,
    on: () => {},
  }
  const { capacityService } = createCapacityService(ctx, {
    store: { getSpace: () => space },
    intakeStore: { listTakeovers: () => [structuredClone(intake)] },
    executionStore,
    worktreeStore: null,
    nativeServices: () => ({ sessionController, agents: { get: () => ({ status: 'idle' }) }, subagents: { waitForTreeWork: async () => false }, jobs: null }),
  }, {
    capacity: 2,
    capacitySettings: settings,
    capacityExecutionStore: executionStore,
    capacityResolveSpace: () => space,
    capacityReadIssue: async () => ({ state: 'OPEN', body: bodyText, bodyExcerpt: bodyText, bodyTruncated: false }),
    precheckReconcileMs: 0,
  })

  // isPaused reads the flag directly without running git or preview.
  assert.equal(capacityService.isPaused(), false)
  capacityService.pause()
  assert.equal(capacityService.isPaused(), true)
  gitSpawnCount = countGit()
  const pausedSettings = capacityService.settings()
  assert.equal(pausedSettings.paused, true)
  assert.equal(countGit() - gitSpawnCount, 0, 'settings() while paused must execute zero git commands')

  // settings() while unpaused and uncached must ALSO execute zero git commands.
  settings.setPaused(false)
  capacityService.backfill.setPaused(false)
  gitSpawnCount = countGit()
  const unpausedSettings = capacityService.settings()
  assert.equal(unpausedSettings.paused, false)
  assert.equal(countGit() - gitSpawnCount, 0, 'settings() must execute zero git commands even on cache miss')

  // After explicit async precheck, settings() still executes zero git commands.
  await capacityService.precheckCandidates()
  assert.ok(countGit() > 0, 'async precheck performed git verification')
  gitSpawnCount = countGit()
  capacityService.settings()
  assert.equal(countGit() - gitSpawnCount, 0, 'settings() with warm cache must execute zero git commands')

  // Unchanged execution-mutation invalidation on a clean cached entry must NOT spawn git.
  gitSpawnCount = countGit()
  const skippedInv = capacityService.invalidateIssue(repoKey, 42, { spaceId: space.id, reason: 'execution-mutation' })
  assert.equal(skippedInv.invalidated, false)
  assert.equal(skippedInv.skipped, 'unchanged-fingerprint')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(countGit() - gitSpawnCount, 0, 'unchanged execution-mutation must not spawn git')

  // Force-fresh check on dispatch: mutate branch AFTER precheck cache was warmed.
  git(wtDir, ['switch', '-c', 'issue/other'])
  const tickResult = await capacityService.tick()
  // Must NOT dispatch on stale cache: either precheck or dispatch catches mismatch.
  const dispatched = (tickResult.results ?? []).filter(item => item.ok === true)
  assert.equal(dispatched.length, 0, 'must never dispatch after branch mismatch')
})

test('invalidateIssue does not spawn git for held or closed tickets', async (t) => {
  let loadCalls = 0
  const item = { spaceId: 'sp1', repoKey: 'github.com/acme/a', number: 9, fingerprint: 'fp-9' }
  const cache = createPrecheckCache({
    load: async () => { loadCalls += 1; return { headCommit: 'h1', commitProgress: 'same' } },
    lookupItem: () => null,
    reconcileIntervalMs: 0,
  })
  t.after(() => cache.dispose())
  await cache.ensure(item)
  assert.equal(loadCalls, 1)
  const inv = cache.invalidateIssue(item.repoKey, item.number, { spaceId: item.spaceId, reason: 'git-change' })
  assert.equal(inv.invalidated, true)
  assert.equal(cache.get(item), null, 'existing entry still marked dirty')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(loadCalls, 1, 'ineligible ticket must not trigger async git load')
})

test('capacity-service.js contains no execFileSync or assertStandaloneSceneSync', () => {
  const source = fs.readFileSync(path.resolve('plugin/dsh-ghost-hive/lib/capacity-service.js'), 'utf8')
  assert.equal(/\bexecFileSync\b/.test(source), false, 'execFileSync must be removed from capacity-service.js')
  assert.equal(/\bassertStandaloneSceneSync\b/.test(source), false, 'assertStandaloneSceneSync must be removed from capacity-service.js')
})
