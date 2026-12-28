import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { openOnboardingStore } from '../plugin/dsh-ghost-hive/lib/onboarding.js'
import { openModelSettings } from '../plugin/dsh-ghost-hive/lib/model-settings.js'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'

// The worktree intentionally has no node_modules install; resolve DSH peer packages
// against the installed Host exactly as the profile-linked plugin does at runtime.
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch {
        return nextResolve(specifier, { ...context, parentURL: hostAnchor })
      }
    }
    return nextResolve(specifier, context)
  },
})
const { HiveRemoteService } = await import('../plugin/dsh-ghost-hive/lib/service.js')

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-onboarding-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('onboarding store starts pending and persists skip then completion', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'onboarding.json')
  const store = openOnboardingStore(file)
  assert.deepEqual(store.get(), { version: 1, status: 'pending', completedAt: null, skippedAt: null })
  const skipped = store.skip('2026-12-22T00:00:00.000Z')
  assert.equal(skipped.status, 'skipped')
  assert.equal(skipped.skippedAt, '2026-12-22T00:00:00.000Z')
  // Skipping never blocks later completion ("跳过可后补").
  const completed = store.complete('2026-12-22T01:00:00.000Z')
  assert.equal(completed.status, 'completed')
  assert.equal(completed.completedAt, '2026-12-22T01:00:00.000Z')
  assert.equal(completed.skippedAt, '2026-12-22T00:00:00.000Z')
  // Completion is idempotent and keeps the first completion time.
  const again = store.complete('2026-12-22T02:00:00.000Z')
  assert.equal(again.completedAt, '2026-12-22T01:00:00.000Z')
  // Reopening the same file sees the persisted state.
  const reopened = openOnboardingStore(file)
  assert.equal(reopened.get().status, 'completed')
})

test('onboarding store reset returns to a clean pending marker', (t) => {
  const dir = tempDir(t)
  const store = openOnboardingStore(path.join(dir, 'onboarding.json'))
  store.complete('2026-12-22T00:00:00.000Z')
  const reset = store.reset()
  assert.deepEqual(reset, { version: 1, status: 'pending', completedAt: null, skippedAt: null })
  assert.equal(openOnboardingStore(path.join(dir, 'onboarding.json')).get().status, 'pending')
})

test('onboarding store keeps completion over a later skip', (t) => {
  const dir = tempDir(t)
  const store = openOnboardingStore(path.join(dir, 'onboarding.json'))
  store.complete('2026-12-22T00:00:00.000Z')
  const afterSkip = store.skip()
  assert.equal(afterSkip.status, 'completed')
})

test('onboarding store fails closed on corrupt documents', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'onboarding.json')
  fs.writeFileSync(file, JSON.stringify({ version: 2, status: 'pending' }))
  assert.throws(() => openOnboardingStore(file), /unsupported onboarding version/)
  fs.writeFileSync(file, JSON.stringify({ version: 1, status: 'unknown' }))
  assert.throws(() => openOnboardingStore(file), /invalid onboarding status/)
  fs.writeFileSync(file, 'not-json')
  assert.throws(() => openOnboardingStore(file))
})

function serviceHarness(t) {
  const dir = tempDir(t)
  const store = openHiveStore(path.join(dir, 'spaces.json'))
  const onboardingStore = openOnboardingStore(path.join(dir, 'onboarding.json'))
  const modelSettings = openModelSettings(path.join(dir, 'models.json'))
  const repoDir = path.join(dir, 'repo')
  fs.mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'])
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Fixture'])
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'fixture@example.invalid'])
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# fixture\n')
  execFileSync('git', ['-C', repoDir, 'add', 'README.md'])
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'fixture'])
  execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', 'https://github.com/acme-org/demo.git'])
  execFileSync('git', ['-C', repoDir, 'branch', 'dev'])
  const registry = { list: () => [{ id: 'ws-1', title: 'Demo', path: repoDir }] }
  // No llm on ctx: catalog read fails closed to null, saved model values still show.
  const ctx = { store, registry, onboardingStore, modelSettings }
  return { dir, store, onboardingStore, modelSettings, ctx, repoDir, call: (method, ...args) => HiveRemoteService.prototype[method].call(ctx, ...args) }
}

test('onboarding endpoint composes existing stores read-only and reports supervision as unavailable', async (t) => {
  const { ctx, call } = serviceHarness(t)
  const space = ctx.store.createSpace({ name: '现有空间', multiRepoMode: false })
  ctx.modelSettings.setGlobal({ role: 'execution', selection: { provider: 'p', model: 'm', reasoningEffort: 'low' } })
  const result = await call('onboarding')
  assert.equal(result.state.status, 'pending')
  assert.equal(result.catalog, null)
  assert.equal(result.supervision.status, 'unavailable')
  assert.equal(result.spaces.length, 1)
  assert.equal(result.spaces[0].id, space.id)
  const execution = result.models.roles.find(role => role.role === 'execution')
  assert.equal(execution.selection.model, 'm')
  assert.equal(execution.source, 'global')
  const review = result.models.roles.find(role => role.role === 'review')
  assert.equal(review.selection, null)
})

test('onboarding endpoint reflects persisted model settings and existing space bindings', async (t) => {
  const { ctx, call, repoDir } = serviceHarness(t)
  const space = ctx.store.createSpace({ name: '绑定空间', multiRepoMode: false })
  const workspace = ctx.registry.list()[0]
  const repoFacts = {
    gitRoot: fs.realpathSync(repoDir), remote: { name: 'origin', url: 'https://github.com/acme-org/demo.git', host: 'github.com', owner: 'acme-org', repo: 'demo' },
    account: { status: 'unverified' }, branches: [{ name: 'dev', source: 'local', ref: 'refs/heads/dev' }], defaultBranch: 'main',
    devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
  }
  ctx.store.bindWorkspace({ spaceId: space.id, workspace, repoFacts })
  const result = await call('onboarding')
  assert.equal(result.spaces[0].repo.repoName, 'repo')
  assert.equal(result.state.status, 'pending')
})

test('completeOnboarding and skipOnboarding persist through the remote facade', async (t) => {
  const { ctx, onboardingStore, call } = serviceHarness(t)
  const skipped = call('skipOnboarding')
  assert.equal(skipped.state.status, 'skipped')
  assert.equal(onboardingStore.get().status, 'skipped')
  const completed = await call('completeOnboarding')
  assert.equal(completed.state.status, 'completed')
  const observed = await call('onboarding')
  assert.equal(observed.state.status, 'completed')
  assert.equal(observed.supervision.status, 'unavailable')
})

test('onboarding byRepository summarizes exact repository mode and effective roles per bound workspace', async (t) => {
  const { ctx, modelSettings, call, repoDir, dir } = serviceHarness(t)
  const spaceA = ctx.store.createSpace({ name: '空间A', multiRepoMode: false })
  const workspace = ctx.registry.list()[0]
  const makeFacts = (owner, repo, branch) => ({
    gitRoot: repoDir, remote: { name: 'origin', url: `https://github.com/${owner}/${repo}.git`, host: 'github.com', owner, repo },
    account: { status: 'unverified' }, branches: [{ name: branch, source: 'local', ref: `refs/heads/${branch}` }], defaultBranch: branch,
    devBranch: { name: branch, source: 'local', ref: `refs/heads/${branch}` },
  })
  ctx.store.bindWorkspace({ spaceId: spaceA.id, workspace, repoFacts: makeFacts('acme-org', 'demo', 'dev') })
  modelSettings.setGlobal({ role: 'execution', selection: { provider: 'prov', model: 'global-m', reasoningEffort: 'high' } })
  modelSettings.setRepository({ spaceId: spaceA.id, repoKey: 'github.com/acme-org/demo', mode: 'independent', role: 'execution', selection: { provider: 'prov', model: 'repo-m', reasoningEffort: 'low' } })

  const result = await call('onboarding')
  assert.equal(result.models.byRepository.length, 1)
  const entry = result.models.byRepository[0]
  assert.equal(entry.spaceId, spaceA.id)
  assert.equal(entry.repoKey, 'github.com/acme-org/demo')
  assert.equal(entry.workspaceId, workspace.id)
  assert.equal(entry.mode, 'independent')
  assert.equal(entry.repository, undefined, 'summary must not expose inactive custom fields wholesale')
  assert.equal(entry.roles.find(r => r.role === 'execution').selection.model, 'repo-m')
  assert.equal(entry.roles.find(r => r.role === 'execution').source, 'repository')

  modelSettings.setRepository({ spaceId: spaceA.id, repoKey: 'github.com/acme-org/demo', mode: 'follow' })
  const followed = await call('onboarding')
  const followedEntry = followed.models.byRepository.find(e => e.spaceId === spaceA.id)
  assert.equal(followedEntry.mode, 'follow')
  assert.equal(followedEntry.roles.find(r => r.role === 'execution').selection.model, 'global-m')
  assert.equal(followedEntry.roles.find(r => r.role === 'execution').source, 'global')
  // Read-only: stored independent values are preserved on disk, not mutated by onboarding.
  assert.equal(modelSettings.getRepository({ spaceId: spaceA.id, repoKey: 'github.com/acme-org/demo' }).roles.execution.model, 'repo-m')
  void dir
})
