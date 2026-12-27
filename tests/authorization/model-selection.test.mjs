import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})

const {
  HIVE_AUTHORIZATION_TASK_ID, HIVE_AUTHORIZATION_TASK,
  createHiveAuthorizationSelection,
} = await import('../../plugin/dsh-ghost-hive/lib/authorization/model-selection.js')
const { createStartModelAuthorizer } = await import('../../plugin/dsh-ghost-hive/lib/start/model.js')
const { createStartAuthorization } = await import('../../plugin/dsh-ghost-hive/lib/start/authorization.js')
const { openStartAuthorizationStore } = await import('../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js')
const { openModelSettings } = await import('../../plugin/dsh-ghost-hive/lib/model-settings.js')
const { resolveSupervisionConfig } = await import('../../plugin/dsh-ghost-hive/lib/supervision-service.js')

const record = { repoKey: 'github.com/acme/repo', number: 12, title: '演示' }
const policy = { mode: 'model', modeSource: 'global' }
const source = { ok: true, evidence: { endKind: 'completed' } }

function chunkStream(chunks) {
  return (async function* () { for (const chunk of chunks) yield chunk })()
}

function fakeLlm(chunks, { prepareError = null } = {}) {
  const requests = []
  return {
    requests,
    llm: {
      prepareCall(config, signal, configure) {
        requests.push({ stage: 'prepare', config, configure: typeof configure })
        if (prepareError) return Promise.reject(prepareError)
        const controls = configure ? configure({}, { reasoning: { efforts: [{ id: 'low' }] } }) : {}
        const prepared = { ...config, ...controls }
        return Promise.resolve({ config: prepared, stream(options) { requests.push({ stage: 'stream', options }); return chunkStream(chunks) } })
      },
      stream(request) { requests.push({ stage: 'stream', options: request }); return chunkStream(chunks) },
    },
  }
}

function slotOf(route, configure = null) {
  const calls = []
  return {
    calls,
    slot: { resolve(primary, signal) { calls.push({ primary, signal }); return Promise.resolve({ route, ...(configure ? { configure } : {}) }) } },
  }
}

test('independent authorization model task uses DSH auxiliary-model selection and stays separate from execution and supervision', async (t) => {
  assert.equal(HIVE_AUTHORIZATION_TASK_ID, 'hive-authorization')
  assert.deepEqual(HIVE_AUTHORIZATION_TASK.label, { en: 'Hive action authorization', zh: 'Hive 动作授权' })
  assert.equal(HIVE_AUTHORIZATION_TASK.defaultModel, 'primary')
  assert.equal(HIVE_AUTHORIZATION_TASK.defaultEffort, 'inherit')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-auth-model-selection-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const models = openModelSettings(path.join(dir, 'models.json'))
  models.setGlobal({ role: 'execution', selection: { provider: 'mock-provider', model: 'mock-exec' } })
  const selection = createHiveAuthorizationSelection({
    config: { supervisorProvider: 'mock-provider', supervisorModel: 'mock-supervisor' },
    action: 'start',
    slot: slotOf({ provider: 'mock-provider', model: 'mock-auth' }).slot,
  })
  const selected = await selection()
  assert.deepEqual({ provider: selected.provider, model: selected.model, source: selected.source }, { provider: 'mock-provider', model: 'mock-auth', source: 'auxiliary-model' })
  assert.equal(models.resolveRole({ role: 'execution', catalog: [] }).selection.model, 'mock-exec')
  const supervision = resolveSupervisionConfig({ supervisorProvider: 'mock-provider', supervisorModel: 'mock-supervisor' })
  assert.equal(supervision.provider, 'mock-provider')
  assert.equal(supervision.model, 'mock-supervisor')
})

test('authorization selection fails closed when no model is selected, keeping native manual approval default', async () => {
  const { llm, requests } = fakeLlm([{ type: 'text-delta', text: '{"decision":"allow","reason":"should not run"}' }])
  const selection = createHiveAuthorizationSelection({ config: {}, action: 'start', slot: null })
  const authorize = createStartModelAuthorizer({ llm, getSelection: selection })
  const result = await authorize({ record, policy, source })
  assert.equal(result.decision, 'uncertain')
  assert.equal(result.reason, 'model-unavailable')
  assert.equal(requests.length, 0)

  const broken = createHiveAuthorizationSelection({ config: {}, action: 'start', slot: { resolve() { return Promise.reject(Object.assign(new Error('not selected'), { code: 'AUXILIARY_MODEL_UNAVAILABLE' })) } } })
  const second = await createStartModelAuthorizer({ llm, getSelection: broken })({ record, policy, source })
  assert.equal(second.decision, 'uncertain')
  assert.equal(second.reason, 'model-unavailable')
  assert.equal(requests.length, 0)
})

test('explicit authorization model config remains highest precedence over auxiliary-model selection', async () => {
  const slot = slotOf({ provider: 'aux', model: 'slot-model' })
  const selection = createHiveAuthorizationSelection({ config: { startAuthorizationModel: { provider: 'cfg', model: 'cfg-model' } }, action: 'start', slot: slot.slot })
  assert.deepEqual(await selection(), { provider: 'cfg', model: 'cfg-model', source: 'config' })
  assert.equal(slot.calls.length, 0)
})

test('authorization model allow, deny, malformed and provider failure run once with the selected route and native-fail-closed meaning', async () => {
  const slot = slotOf({ provider: 'loop-auth', model: 'verifier-x' }, controls => ({ ...controls, reasoningEffort: 'low' }))
  const selection = createHiveAuthorizationSelection({ config: {}, action: 'start', slot: slot.slot })
  const allow = fakeLlm([{ type: 'text-delta', text: '{"decision":"allow","reason":"scope verified"}' }, { type: 'finish', reason: { kind: 'stop' } }])
  const ok = await createStartModelAuthorizer({ llm: allow.llm, getSelection: selection })({ record, policy, source })
  assert.equal(ok.decision, 'allow')
  assert.equal(ok.provider, 'loop-auth')
  assert.equal(ok.model, 'verifier-x')
  assert.equal(allow.requests[0].stage, 'prepare')
  assert.equal(allow.requests[0].config.provider, 'loop-auth')
  assert.equal(allow.requests[0].config.model, 'verifier-x')
  assert.equal(allow.requests[1].stage, 'stream')
  assert.equal(allow.requests[1].options.provider, 'loop-auth')
  assert.equal(allow.requests[1].options.model, 'verifier-x')
  assert.equal(allow.requests[1].options.reasoningEffort, 'low')
  assert.equal(allow.requests.filter(item => item.stage === 'stream').length, 1)

  const deny = fakeLlm([{ type: 'text-delta', text: '{"decision":"deny","reason":"not authorized"}' }, { type: 'finish', reason: { kind: 'stop' } }])
  assert.deepEqual((await createStartModelAuthorizer({ llm: deny.llm, getSelection: selection })({ record, policy, source })).decision, 'deny')

  const malformed = fakeLlm([{ type: 'text-delta', text: 'not-json' }, { type: 'finish', reason: { kind: 'stop' } }])
  const bad = await createStartModelAuthorizer({ llm: malformed.llm, getSelection: selection })({ record, policy, source })
  assert.equal(bad.decision, 'uncertain')
  assert.equal(bad.reason, 'invalid-response')
  assert.equal(malformed.requests.filter(item => item.stage === 'stream').length, 1)

  const failed = fakeLlm([{ type: 'finish', reason: { kind: 'error', failure: { code: 'rate-limit', status: 429 } } }])
  const failure = await createStartModelAuthorizer({ llm: failed.llm, getSelection: selection })({ record, policy, source })
  assert.equal(failure.decision, 'uncertain')
  assert.equal(failure.reason, 'model-failure:rate-limit')
  assert.equal(failed.requests.filter(item => item.stage === 'stream').length, 1)
})

test('model-mode start authorization uses the independent model only on whitelist miss and never retries or auto-allows on errors', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-auth-model-policy-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openStartAuthorizationStore({ filePath: path.join(dir, 'start-authorization.json') })
  store.setMode({ scope: 'global' }, 'model')
  const now = () => Date.parse('2026-12-26T00:00:00.000Z')
  const at = new Date(now()).toISOString()
  const sourceRecord = {
    id: 'intake-12', spaceId: 'space-1', spaceName: '隔离授权空间', repoKey: record.repoKey, number: 12, title: '演示',
    issueState: 'OPEN', takeover: { state: 'taken-over', takenOverAt: at, sessionId: 'session-user-12' },
    startIntent: { requested: true, requestedAt: at, sessionId: 'session-user-12', source: { userSeq: 2, turnSeq: 1, turn: 1 } },
    queue: { ready: true }, activity: [], createdAt: at, updatedAt: at,
  }
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接管 acme/repo#12 并开工。' }] } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  let mode = 'allow'
  const selection = createHiveAuthorizationSelection({ config: {}, action: 'start', slot: slotOf({ provider: 'loop-auth', model: 'verifier-x' }).slot })
  const scripts = {
    allow: [{ type: 'text-delta', text: '{"decision":"allow","reason":"within scope"}' }, { type: 'finish', reason: { kind: 'stop' } }],
    deny: [{ type: 'text-delta', text: '{"decision":"deny","reason":"outside scope"}' }, { type: 'finish', reason: { kind: 'stop' } }],
    malformed: [{ type: 'text-delta', text: '{"decision":"maybe"}' }, { type: 'finish', reason: { kind: 'stop' } }],
    failed: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'rate-limit', status: 429 } } }],
  }
  const calls = []
  const llm = {
    stream(request) {
      calls.push(request)
      return chunkStream(scripts[mode])
    },
  }
  const freshAuthorization = () => createStartAuthorization({
    store,
    readEvents: async () => events,
    authorizeModel: createStartModelAuthorizer({ llm, getSelection: selection }),
    now,
  })
  const allow = await freshAuthorization().evaluate(sourceRecord, { ignoreManual: false })
  assert.equal(allow.effect, 'allow')
  assert.equal(allow.reason, 'model-approved')
  assert.equal(allow.evidence.model.provider, 'loop-auth')
  assert.equal(allow.evidence.model.model, 'verifier-x')
  assert.equal(calls.length, 1)

  mode = 'malformed'
  const malformed = await freshAuthorization().preflight([sourceRecord])
  assert.equal(malformed.decisions['github.com/acme/repo#12'].effect, 'confirm')
  assert.equal(malformed.decisions['github.com/acme/repo#12'].reason, 'model-uncertain')
  assert.equal(calls.length, 2)

  mode = 'failed'
  const failed = await freshAuthorization().preflight([sourceRecord])
  assert.equal(failed.decisions['github.com/acme/repo#12'].effect, 'confirm')
  assert.equal(failed.decisions['github.com/acme/repo#12'].reason, 'model-failure:rate-limit')
  assert.equal(calls.length, 3)
})
