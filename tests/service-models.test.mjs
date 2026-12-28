import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openModelSettings, resolveServiceSelection } from '../plugin/dsh-ghost-hive/lib/model-settings.js'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { HiveRemoteService } from '../plugin/dsh-ghost-hive/lib/service.js'
import { createDiagnosisService } from '../plugin/dsh-ghost-hive/lib/diagnosis.js'
import { createSupervisionService } from '../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { createSupervisionSessionService } from '../plugin/dsh-ghost-hive/lib/supervision-session.js'

function makeCatalogLlm(models = [
  { provider: 'mock', id: 'codex/luna', name: 'Luna' },
  { provider: 'mock', id: 'codex/sol', name: 'Sol' },
]) {
  const streamed = []
  return {
    streamed,
    listProviders: () => [...new Set(models.map(item => item.provider))].map(id => ({ id, name: id })),
    listModels: async provider => models.filter(item => item.provider === provider).map(item => ({ ...item })),
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high' }, { id: 'low' }] } }),
    stream: async function* (request) {
      streamed.push({ provider: request.provider, model: request.model, reasoningEffort: request.reasoningEffort })
      yield { type: 'text-delta', text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

test('HiveRemoteService.setServiceModel persists independently, rejects invalid models, and applies live to supervision and diagnosis', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-svc-models-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const modelsPath = path.join(dir, 'models.json')
  const modelSettings = openModelSettings(modelsPath)
  modelSettings.setGlobal({ role: 'execution', selection: { provider: 'mock', model: 'codex/exec' } })

  const store = openHiveStore(path.join(dir, 'spaces.json'))
  const llm = makeCatalogLlm()
  const supervisionConfig = { enabled: true, provider: '', model: '', timeoutMs: 2000 }
  const diagnosisConfig = { provider: '', model: '', timeoutMs: 2000 }
  const currentSup = () => resolveServiceSelection({ modelSettings, service: 'supervision', hostConfig: supervisionConfig }).selection ?? { provider: '', model: '' }
  const currentDiag = () => resolveServiceSelection({ modelSettings, service: 'diagnosis', hostConfig: diagnosisConfig }).selection ?? { provider: '', model: '' }

  const supervision = createSupervisionService({ stateDir: dir, spaces: store, config: { enabled: true, ...currentSup() } })
  const diagnosis = createDiagnosisService({ stateDir: dir, spaces: store, selection: currentDiag })
  const supSession = createSupervisionSessionService({ stateDir: dir, selection: currentSup, services: () => ({}) })

  const makeService = activeLlm => Object.assign(Object.create(HiveRemoteService.prototype), {
    ctx: { get: name => name === 'llm' ? activeLlm : undefined },
    store, registry: { list: () => [] }, modelSettings, supervisionConfig, diagnosisConfig, supervision, diagnosis,
  })
  const service = makeService(llm)

  // Initially unconfigured: diagnosis outage does not claim available, capabilities reports unconfigured.
  const initOnboarding = await service.onboarding()
  assert.equal(initOnboarding.serviceModels.supervision.configured, false)
  assert.equal(initOnboarding.serviceModels.supervision.source, 'none')
  assert.equal(initOnboarding.serviceModels.diagnosis.configured, false)
  assert.equal(initOnboarding.supervision.status, 'unavailable')
  assert.equal(initOnboarding.supervision.diagnosisOutage.status, 'not-configured')
  assert.equal(initOnboarding.supervision.diagnosisOutage.configured, false)
  assert.doesNotMatch(initOnboarding.supervision.diagnosisOutage.detail, /可用/)

  // Rejects unknown service, missing model, and unavailable catalog.
  await assert.rejects(service.setServiceModel({ service: 'execution', selection: { provider: 'mock', model: 'codex/luna' } }), /未知模型服务/)
  await assert.rejects(service.setServiceModel({ service: 'supervision', selection: { provider: 'mock', model: 'does-not-exist' } }), /不在当前宿主可用目录/)

  const offlineService = makeService(undefined)
  await assert.rejects(offlineService.setServiceModel({ service: 'supervision', selection: { provider: 'mock', model: 'codex/luna' } }), /未提供模型目录/)

  // Save supervision model: applies live, leaves diagnosis and 5 roles untouched.
  const supSaved = await service.setServiceModel({ service: 'supervision', selection: { provider: 'mock', model: 'codex/luna', reasoningEffort: 'high' } })
  assert.equal(supSaved.ok, true)
  assert.equal(supSaved.effective.source, 'saved')
  assert.deepEqual(supervision.selection(), { provider: 'mock', model: 'codex/luna', reasoningEffort: 'high' })
  assert.equal(supervision.inspectionTargets().settings.configured, true)
  assert.equal(supSaved.supervision.status, 'waiting')
  assert.equal(supSaved.serviceModels.diagnosis.configured, false)
  assert.equal(supSaved.supervision.diagnosisOutage.status, 'not-configured')
  assert.deepEqual(modelSettings.getGlobal('execution'), { provider: 'mock', model: 'codex/exec' })

  // Capabilities probes the newly saved supervision model live.
  const caps = await service.capabilities()
  const supCap = caps.capabilities.find(item => item.id === 'supervision')
  assert.equal(supCap.status, 'ok')
  assert.deepEqual(llm.streamed, [{ provider: 'mock', model: 'codex/luna', reasoningEffort: 'high' }])

  // Save diagnosis model: applies live independently without touching supervision or roles.
  const diagSaved = await service.setServiceModel({ service: 'diagnosis', selection: { provider: 'mock', model: 'codex/sol', reasoningEffort: 'low' } })
  assert.equal(diagSaved.ok, true)
  assert.deepEqual(diagnosis.selection(), { provider: 'mock', model: 'codex/sol', reasoningEffort: 'low' })
  assert.equal(diagnosis.outage().status, 'ok')
  assert.equal(diagnosis.outage().configured, true)
  assert.deepEqual(supervision.selection(), { provider: 'mock', model: 'codex/luna', reasoningEffort: 'high' })
  assert.deepEqual(supSession.relation('missing'), null)

  await assert.rejects(service.setServiceModel({ service: 'diagnosis', selection: { ...diagnosis.selection(), reasoningEffort: 'invalid' } }), /不支持推理强度/)
  // Reopen confirms persistence.
  const reopened = openModelSettings(modelsPath)
  assert.deepEqual(reopened.getService('supervision'), { provider: 'mock', model: 'codex/luna', reasoningEffort: 'high' })
  assert.deepEqual(reopened.getService('diagnosis'), { provider: 'mock', model: 'codex/sol', reasoningEffort: 'low' })

  // Clear diagnosis choice succeeds even without catalog; supervision stays saved.
  const cleared = await offlineService.setServiceModel({ service: 'diagnosis', selection: null })
  assert.equal(cleared.effective.configured, false)
  assert.equal(diagnosis.outage().status, 'not-configured')
  assert.deepEqual(supervision.selection(), { provider: 'mock', model: 'codex/luna', reasoningEffort: 'high' })
})
