import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openModelSettings, matchRoleDefault, validateRoleSelection, readModelCatalog, resolveServiceSelection, SERVICE_MODELS, ModelSettingsError } from '../plugin/dsh-ghost-hive/lib/model-settings.js'

const CATALOG = [
  { provider: 'codex', id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra · ChatGPT', reasoningEfforts: ['off', 'low', 'high'] },
  { provider: 'codex', id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol · ChatGPT', reasoningEfforts: ['off', 'medium'] },
]

function tempFile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-models-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return path.join(root, 'models.json')
}

test('shipped role defaults match exactly one live catalog model by display name', () => {
  assert.deepEqual(matchRoleDefault(CATALOG, 'space-manager'), { provider: 'codex', model: 'gpt-6.3-astra' })
  assert.deepEqual(matchRoleDefault(CATALOG, 'execution'), { provider: 'codex', model: 'gpt-6.2-sol' })
  assert.deepEqual(matchRoleDefault(CATALOG, 'repo-owner'), { provider: 'codex', model: 'gpt-6.2-sol' })
  assert.deepEqual(matchRoleDefault(CATALOG, 'review'), matchRoleDefault(CATALOG, 'execution'))
  const ambiguous = [...CATALOG, { provider: 'other', id: 'sol-2', name: 'Another Sol', reasoningEfforts: [] }]
  assert.equal(matchRoleDefault(ambiguous, 'execution'), null)
  assert.equal(matchRoleDefault([], 'execution'), null)
})

test('a selection must exist in the catalog and its effort must be offered by that exact model', () => {
  assert.equal(validateRoleSelection(CATALOG, { provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'high' }).id, 'gpt-6.3-astra')
  assert.throws(() => validateRoleSelection(CATALOG, { provider: 'codex', model: 'missing' }), (error) => error instanceof ModelSettingsError && error.code === 'MODEL_UNAVAILABLE')
  assert.throws(() => validateRoleSelection(CATALOG, { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'high' }), (error) => error instanceof ModelSettingsError && error.code === 'REASONING_EFFORT_UNAVAILABLE')
  assert.throws(() => validateRoleSelection(CATALOG, { provider: 'codex' }), (error) => error instanceof ModelSettingsError && error.code === 'SELECTION_REQUIRED')
})

test('global changes reach followers but never an independent repository value', (t) => {
  const store = openModelSettings(tempFile(t))
  store.setGlobal({ role: 'execution', selection: { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'medium' } })
  assert.deepEqual(store.resolveRole({ role: 'execution', spaceId: 'space-a', repoKey: 'github.com/acme/a', catalog: CATALOG }), { role: 'execution', source: 'global', selection: { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'medium' }, repositoryMode: null })

  store.setRepository({ spaceId: 'space-b', repoKey: 'github.com/acme/b', role: 'execution', selection: { provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'low' } })
  store.setGlobal({ role: 'execution', selection: { provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'high' } })

  const follower = store.resolveRole({ role: 'execution', spaceId: 'space-a', catalog: CATALOG })
  const independent = store.resolveRole({ role: 'execution', spaceId: 'space-b', repoKey: 'github.com/acme/b', catalog: CATALOG })
  assert.equal(follower.source, 'global')
  assert.equal(follower.selection.reasoningEffort, 'high')
  assert.equal(independent.source, 'repository')
  assert.equal(independent.selection.model, 'gpt-6.3-astra')
  assert.equal(independent.selection.reasoningEffort, 'low')

  store.setRepository({ spaceId: 'space-b', repoKey: 'github.com/acme/b', mode: 'follow' })
  assert.equal(store.resolveRole({ role: 'execution', spaceId: 'space-b', repoKey: 'github.com/acme/b', catalog: CATALOG }).source, 'global')
  assert.equal(store.getRepository({ spaceId: 'space-b', repoKey: 'github.com/acme/b' }).roles.execution.reasoningEffort, 'low', 'stored independent value stays inactive, not erased')
  store.setRepository({ spaceId: 'space-b', repoKey: 'github.com/acme/b', mode: 'independent' })
  assert.equal(store.resolveRole({ role: 'execution', spaceId: 'space-b', repoKey: 'github.com/acme/b', catalog: CATALOG }).selection.reasoningEffort, 'low')
})

test('legacy single-repo entries stay readable and resolve by repository identity', (t) => {
  const file = tempFile(t)
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    global: { roles: { execution: { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'medium' } } },
    repositories: {
      'space-a': { repoKey: 'github.com/acme/a', mode: 'independent', roles: { execution: { provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'low' } }, updatedAt: null },
    },
  }))
  const store = openModelSettings(file)
  assert.equal(store.resolveRole({ role: 'execution', spaceId: 'space-a', repoKey: 'github.com/acme/a', catalog: CATALOG }).source, 'repository')
  assert.equal(store.resolveRole({ role: 'execution', spaceId: 'space-a', repoKey: 'github.com/acme/b', catalog: CATALOG }).source, 'global')
  store.setRepository({ spaceId: 'space-a', repoKey: 'github.com/acme/b', mode: 'follow' })
  assert.equal(store.getRepository({ spaceId: 'space-a', repoKey: 'github.com/acme/b' }).mode, 'follow')
  assert.equal(store.resolveRole({ role: 'execution', spaceId: 'space-a', repoKey: 'github.com/acme/a', catalog: CATALOG }).selection.reasoningEffort, 'low')
})

test('roles without an explicit value fall back to the shipped role default and then the Host default', (t) => {
  const store = openModelSettings(tempFile(t))
  assert.equal(store.resolveRole({ role: 'space-manager', catalog: CATALOG }).source, 'role-default')
  assert.equal(store.resolveRole({ role: 'space-manager', catalog: CATALOG }).selection.model, 'gpt-6.3-astra')
  assert.equal(store.resolveRole({ role: 'review', catalog: CATALOG }).selection.model, 'gpt-6.2-sol')
  assert.deepEqual(store.resolveRole({ role: 'review', catalog: [] }), { role: 'review', source: 'host-default', selection: null, repositoryMode: null })
})

test('two repositories of one space keep independent values without cross-talk', (t) => {
  const store = openModelSettings(tempFile(t))
  store.setGlobal({ role: 'execution', selection: { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'medium' } })
  store.setRepository({ spaceId: 'space-multi', repoKey: 'github.com/acme/a', role: 'execution', selection: { provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'low' } })
  store.setRepository({ spaceId: 'space-multi', repoKey: 'github.com/acme/b', role: 'execution', selection: { provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'off' } })
  const a = store.resolveRole({ role: 'execution', spaceId: 'space-multi', repoKey: 'github.com/acme/a', catalog: CATALOG })
  const b = store.resolveRole({ role: 'execution', spaceId: 'space-multi', repoKey: 'github.com/acme/b', catalog: CATALOG })
  assert.equal(a.selection.reasoningEffort, 'low')
  assert.equal(b.selection.reasoningEffort, 'off')
  store.setGlobal({ role: 'execution', selection: { provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'high' } })
  assert.equal(store.resolveRole({ role: 'execution', spaceId: 'space-multi', repoKey: 'github.com/acme/a', catalog: CATALOG }).selection.reasoningEffort, 'low')
  assert.equal(store.resolveRole({ role: 'execution', spaceId: 'space-multi', repoKey: 'github.com/acme/b', catalog: CATALOG }).selection.reasoningEffort, 'off')
  store.setRepository({ spaceId: 'space-multi', repoKey: 'github.com/acme/a', mode: 'follow' })
  assert.equal(store.resolveRole({ role: 'execution', spaceId: 'space-multi', repoKey: 'github.com/acme/a', catalog: CATALOG }).source, 'global')
  assert.equal(store.resolveRole({ role: 'execution', spaceId: 'space-multi', repoKey: 'github.com/acme/b', catalog: CATALOG }).source, 'repository')
})

test('settings persist atomically and a corrupt document fails closed', (t) => {
  const file = tempFile(t)
  const store = openModelSettings(file)
  store.setGlobal({ role: 'review', selection: { provider: 'codex', model: 'gpt-6.2-sol' } })
  const reopened = openModelSettings(file)
  assert.deepEqual(reopened.getGlobal('review'), { provider: 'codex', model: 'gpt-6.2-sol' })
  assert.throws(() => reopened.setGlobal({ role: 'unknown', selection: { provider: 'codex', model: 'x' } }), /未知模型角色/)
  fs.writeFileSync(file, JSON.stringify({ version: 1, global: { roles: { execution: { provider: '', model: 'x' } } }, repositories: {} }))
  assert.throws(() => openModelSettings(file), /invalid model selection/)
})

test('the live catalog reader folds provider listing and reasoning metadata without inventing entries', async () => {
  const llm = {
    listProviders: () => [{ id: 'codex', name: 'Codex' }],
    listModels: async (provider) => [{ provider, id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol · ChatGPT' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'medium', name: 'Medium' }] } }),
  }
  assert.deepEqual(await readModelCatalog(llm), [{ provider: 'codex', id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol · ChatGPT', reasoningEfforts: ['off', 'medium'] }])
  await assert.rejects(readModelCatalog(null), /未提供模型目录/)
})

test('service model settings persist independently from roles, honor saved > config > none, and fail closed when corrupt', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-service-models-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'models.json')
  const store = openModelSettings(file)

  assert.deepEqual(SERVICE_MODELS.map(item => item.id), ['supervision', 'diagnosis'])
  assert.equal(store.getService('supervision'), null)
  assert.equal(store.getService('diagnosis'), null)
  assert.deepEqual(store.listServices(), { supervision: null, diagnosis: null })
  assert.throws(() => store.getService('execution'), error => error instanceof ModelSettingsError && error.code === 'SERVICE_NOT_FOUND')

  store.setGlobal({ role: 'execution', selection: { provider: 'mock', model: 'exec-v1' } })
  const unconfigured = resolveServiceSelection({ modelSettings: store, service: 'supervision', hostConfig: null, catalog: [{ provider: 'mock', id: 'luna' }] })
  assert.equal(unconfigured.configured, false)
  assert.equal(unconfigured.source, 'none')
  assert.equal(unconfigured.selection, null)

  const fromConfig = resolveServiceSelection({ modelSettings: store, service: 'supervision', hostConfig: { provider: 'cfg', model: 'sup-cfg' }, catalog: [{ provider: 'cfg', id: 'sup-cfg' }] })
  assert.equal(fromConfig.source, 'config')
  assert.deepEqual(fromConfig.selection, { provider: 'cfg', model: 'sup-cfg' })
  assert.equal(fromConfig.inCatalog, true)

  // Save supervision only; diagnosis and the five roles remain untouched.
  store.setService({ service: 'supervision', selection: { provider: 'mock', model: 'codex/luna' } })
  assert.equal(store.getService('diagnosis'), null)
  assert.deepEqual(store.getGlobal('execution'), { provider: 'mock', model: 'exec-v1' })
  assert.equal(store.describe().roles.find(r => r.role === 'execution').selection.model, 'exec-v1')

  // Reopen confirms persistence and saved overrides host config.
  const reopened = openModelSettings(file)
  const effectiveSup = resolveServiceSelection({ modelSettings: reopened, service: 'supervision', hostConfig: { provider: 'cfg', model: 'sup-cfg' }, catalog: [{ provider: 'mock', id: 'other' }] })
  assert.equal(effectiveSup.source, 'saved')
  assert.deepEqual(effectiveSup.selection, { provider: 'mock', model: 'codex/luna' })
  assert.equal(effectiveSup.inCatalog, false)

  // Clearing supervision reverts to host config without affecting diagnosis or roles.
  reopened.setService({ service: 'diagnosis', selection: { provider: 'mock', model: 'sol' } })
  reopened.setService({ service: 'supervision', selection: null })
  assert.equal(reopened.getService('supervision'), null)
  assert.deepEqual(reopened.getService('diagnosis'), { provider: 'mock', model: 'sol' })
  assert.deepEqual(reopened.getGlobal('execution'), { provider: 'mock', model: 'exec-v1' })
  assert.equal(resolveServiceSelection({ modelSettings: reopened, service: 'supervision', hostConfig: { provider: 'cfg', model: 'sup-cfg' } }).source, 'config')

  const corrupt = path.join(dir, 'corrupt.json')
  fs.writeFileSync(corrupt, JSON.stringify({ version: 1, global: { roles: {} }, repositories: {}, services: { unknown: { provider: 'a', model: 'b' } } }))
  assert.throws(() => openModelSettings(corrupt), /unknown service model/)
})
