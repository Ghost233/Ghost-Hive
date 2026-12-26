import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  openSupervisorStore, summarizeSupervisionStatus, superviseIssue, buildSupervisionPrompt,
} from '../plugin/dsh-ghost-hive/lib/supervisor.js'
import { resolveSupervisionConfig } from '../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { buildInboxSnapshot } from '../plugin/dsh-ghost-hive/lib/inbox.js'
import { buildBoardSnapshot } from '../plugin/dsh-ghost-hive/lib/board.js'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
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

function tempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-t60c-status-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function entryWith(overrides = {}) {
  const checks = (overrides.checks ?? []).map(check => ({ selection: { provider: 'p', model: 'm' }, ...check }))
  return {
    issueKey: 'acme-org/service#41', enabled: true, status: 'idle',
    interruptions: [], interruption: null, ...overrides, checks,
  }
}

test('resolveSupervisionConfig merges flat and nested supervision settings with documented priority', () => {
  const both = resolveSupervisionConfig({
    supervisorProvider: 'flat-p', supervisorModel: 'flat-m', supervisorEnabled: true,
    supervision: { enabled: false, provider: 'nest-p', model: 'nest-m', timeoutMs: 9000 },
  })
  assert.deepEqual(both, { enabled: true, provider: 'flat-p', model: 'flat-m', timeoutMs: 9000, fallbackIntervalMs: undefined, concurrency: 1 })
  const nestedOnly = resolveSupervisionConfig({ supervision: { enabled: false, provider: 'np', model: 'nm', fallbackIntervalMs: 5000 } })
  assert.equal(nestedOnly.enabled, false)
  assert.equal(nestedOnly.provider, 'np')
  assert.equal(nestedOnly.model, 'nm')
  assert.equal(nestedOnly.fallbackIntervalMs, 5000)
  assert.equal(resolveSupervisionConfig({}).enabled, true)
  assert.equal(resolveSupervisionConfig({ supervisorEnabled: false, supervision: { enabled: true } }).enabled, false)
  // Empty flat string explicitly clears nested model selection (field presence wins).
  assert.equal(resolveSupervisionConfig({ supervisorModel: '', supervision: { model: 'nm' } }).model, '')
  assert.equal(resolveSupervisionConfig({ supervisorConcurrency: 3, supervision: { concurrency: 2 } }).concurrency, 3)
  assert.equal(resolveSupervisionConfig({ supervision: { concurrency: 2 } }).concurrency, 2)
})

test('summarizeSupervisionStatus distinguishes all production states without stale or local-switch leakage', () => {
  assert.equal(summarizeSupervisionStatus({ hasService: false }).status, 'unavailable')
  assert.equal(summarizeSupervisionStatus({ hasService: false }).label, '未接入')
  const staleFail = entryWith({ status: 'unavailable', interruption: { id: 'i-old', status: 'open' }, interruptions: [{ id: 'i-old', status: 'open' }] })
  const off = summarizeSupervisionStatus({ enabled: false, provider: 'p', model: 'm', entries: [staleFail], managedIssueKeys: ['acme-org/service#41'] })
  assert.equal(off.status, 'disabled')
  assert.equal(off.label, '主动关闭')
  assert.equal(summarizeSupervisionStatus({ enabled: true, provider: '', model: '' }).status, 'unavailable')
  const waiting = summarizeSupervisionStatus({ enabled: true, provider: 'p', model: 'm', entries: [entryWith()], managedIssueKeys: ['acme-org/service#41'] })
  assert.equal(waiting.status, 'waiting')
  assert.equal(waiting.label, '待首查')

  const failing = entryWith({ status: 'unavailable', lastError: { code: 'model-unavailable' }, checks: [{ at: '2026-12-22T10:00:00.000Z', status: 'unavailable' }], interruptions: [{ id: 'int-1', status: 'open', since: '2026-12-22T10:00:00.000Z' }] })
  // An unmanaged stale failure on another issue and a locally disabled entry must not turn global state offline.
  const localDisabled = entryWith({ issueKey: 'acme-org/service#99', enabled: false, status: 'unavailable', checks: [{ at: '2026-12-22T10:05:00.000Z', status: 'unavailable' }] })
  const offline = summarizeSupervisionStatus({ provider: 'p', model: 'm', entries: [failing, localDisabled], managedIssueKeys: ['acme-org/service#41'] })
  assert.equal(offline.status, 'offline')
  assert.equal(offline.label, '意外离线')
  assert.deepEqual(offline.openInterruptions.map(i => i.id), ['int-1'])
  assert.equal(summarizeSupervisionStatus({ provider: 'p', model: 'new-m', entries: [failing] }).status, 'waiting')
  const untagged = entryWith({ ...failing, checks: [{ ...failing.checks[0], selection: null }] })
  assert.equal(summarizeSupervisionStatus({ provider: 'p', model: 'm', entries: [untagged] }).status, 'waiting')
  // If the failing entry itself is not in managedIssueKeys, it is stale and ignored.
  assert.equal(summarizeSupervisionStatus({ provider: 'p', model: 'm', entries: [failing], managedIssueKeys: ['acme-org/service#7'] }).status, 'waiting')

  const recovered = summarizeSupervisionStatus({ provider: 'p', model: 'm', entries: [entryWith({ status: 'online', checks: [{ at: '2026-12-22T10:10:00.000Z', status: 'online', recoveredFrom: 'unavailable' }] })] })
  assert.equal(recovered.status, 'online')
  assert.equal(recovered.recovered, true)
  assert.equal(recovered.label, '已恢复')
  const normal = summarizeSupervisionStatus({ provider: 'p', model: 'm', entries: [entryWith({ status: 'online', checks: [{ at: '2026-12-22T10:10:00.000Z', status: 'online', recoveredFrom: 'unavailable' }, { at: '2026-12-22T10:12:00.000Z', status: 'online' }] })] })
  assert.equal(normal.status, 'online')
  assert.equal(normal.recovered, false)
  assert.equal(normal.label, '正常')
})

test('closeOpenInterruptions marks user-close once without flipping per-issue switch and routes inbox to system lane', (t) => {
  const root = tempRoot(t)
  const store = openSupervisorStore(path.join(root, 'supervision.json'))
  store.ensure('acme-org/service#41', { enabled: true })
  store.recordFailure('acme-org/service#41', { at: '2026-12-22T10:00:00.000Z', error: { code: 'model-unavailable', message: '503' } })
  store.recordFailure('acme-org/service#41', { at: '2026-12-22T10:01:00.000Z', selection: { provider: 'p', model: 'm' }, error: { code: 'model-unavailable', message: '503 again' } })
  assert.equal(store.get('acme-org/service#41').interruptions.filter(i => i.status === 'open').length, 1, 'repeated failure reuses one open interruption')
  const closed = store.closeOpenInterruptions('2026-12-22T10:02:00.000Z')
  assert.equal(closed.closed, 1)
  const entry = store.get('acme-org/service#41')
  assert.equal(entry.enabled, true, 'global close does not touch local per-issue switch')
  assert.equal(entry.interruptions[0].status, 'closed-by-user')
  assert.equal(entry.interruption, null)
  assert.equal(summarizeSupervisionStatus({ provider: 'p', model: 'm', entries: [entry] }).status, 'waiting')
  const inbox = buildInboxSnapshot({ supervisionEntries: store.list() })
  const interruptionEvents = inbox.events.filter(e => e.type === 'supervision-interruption')
  assert.equal(interruptionEvents.length, 1)
  assert.equal(interruptionEvents[0].lane, 'system')
  assert.equal(store.closeOpenInterruptions('2026-12-22T10:03:00.000Z').closed, 0)
})

test('board, inbox and onboarding read the identical supervision status object from the production service', async () => {
  const info = { status: 'offline', label: '意外离线', detail: 'stub detail' }
  const stubStore = { listSpaces: () => [], get: () => null }
  const ctx = {
    store: stubStore, intakeStore: { listTakeovers: () => [] }, executionStore: { list: () => [] },
    supervision: { status: () => info }, reminders: { ledger: () => new Map() },
  }
  const call = (m) => HiveRemoteService.prototype[m].call(ctx)
  const board = call('board')
  const inbox = call('inbox')
  const onboarding = await call('onboarding')
  assert.equal(board.metrics.supervision, 'offline')
  assert.deepEqual(board.supervision, info)
  assert.deepEqual(inbox.supervision, info)
  assert.deepEqual(onboarding.supervision, info)
  // Without a production service the facade keeps the unconnected contract.
  const plain = { store: stubStore }
  assert.equal(HiveRemoteService.prototype.board.call(plain).metrics.supervision, 'unavailable')
  assert.equal((await HiveRemoteService.prototype.onboarding.call(plain)).supervision.status, 'unavailable')
})

test('active review reports without correction and invalid/priority suggestions never mutate queue or execution records', async (t) => {
  const root = tempRoot(t)
  const store = openSupervisorStore(path.join(root, 'supervision.json'))
  store.ensure('acme-org/service#41', { enabled: true })
  const record = {
    issueKey: 'acme-org/service#41', repoKey: 'acme-org/service', number: 41, status: 'settled', sessionId: 'sess-1',
    deliveries: [
      { id: 'd1', sessionId: 'sess-1', status: 'observed', endKind: 'error', requestedAt: '2026-12-21T10:00:00.000Z' },
      { id: 'd2', sessionId: 'sess-1', status: 'observed', endKind: 'error', requestedAt: '2026-12-21T10:10:00.000Z' },
    ],
  }
  const recordBefore = JSON.stringify(record)
  const boardBefore = JSON.stringify(buildBoardSnapshot({ intakes: [], executions: [record], spaces: [] }).metrics.queue)
  const advice = [
    '意见文本（散文不当指令）',
    '[HIVE-SUGGESTION] {"kind":"unknown-execute","target":"acme-org/service#41"}',
    '[HIVE-SUGGESTION] {"kind":"priority","target":"acme-org/service#41","reason":"插队"}',
  ].join('\n')
  const llm = { stream: () => ({ async *[Symbol.asyncIterator]() { yield { type: 'text-delta', text: advice } } }) }
  const result = await superviseIssue({
    record, intake: { issueKey: record.issueKey, repoKey: record.repoKey, number: 41, bodyExcerpt: '验收' },
    config: { enabled: true }, store, llm, supervisionSelection: { provider: 'p', model: 'm' },
    review: { status: 'in-review' }, now: () => '2026-12-22T11:00:00.000Z',
  })
  assert.equal(result.stall.stage, 'report-only')
  assert.equal(result.correction, null)
  assert.equal(store.get(record.issueKey).stall.correction, null)
  assert.deepEqual(store.get(record.issueKey).checks.at(-1).selection, { provider: 'p', model: 'm' })
  assert.equal(result.suggestions.find(s => s.kind === 'unknown-execute')?.status, 'rejected')
  assert.equal(result.suggestions.find(s => s.kind === 'unknown-execute')?.applied, false)
  assert.equal(result.suggestions.find(s => s.kind === 'priority')?.status, 'routed')
  assert.equal(result.suggestions.every(s => s.applied !== true), true)
  assert.equal(JSON.stringify(record), recordBefore)
  assert.equal(JSON.stringify(buildBoardSnapshot({ intakes: [], executions: [record], spaces: [] }).metrics.queue), boardBefore)
})
