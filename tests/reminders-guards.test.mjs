import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createReminderService } from '../plugin/dsh-ghost-hive/lib/reminders.js'
import { deriveIssueEvents, REMINDER_LANES } from '../plugin/dsh-ghost-hive/lib/events.js'
import { buildTimelines } from '../plugin/dsh-ghost-hive/lib/timeline.js'

const REPO_KEY = 'github.com/acme-org/service-alpha'
const ISSUE = REPO_KEY + '#18'
const SESSION = 'session-manager'

function intake({ number = 18, closed = false } = {}) {
  const now = new Date().toISOString()
  return {
    id: 'intake-' + number, spaceId: 'space-alpha', spaceName: 'Alpha', mainSessionId: SESSION,
    repoKey: REPO_KEY, host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number,
    url: 'https://github.com/acme-org/service-alpha/issues/' + number, title: '工单 ' + number,
    issueState: closed ? 'CLOSED' : 'OPEN', issueUpdatedAt: now, issueClosedAt: closed ? now : null,
    startIntent: { requested: true, requestedAt: now, sessionId: SESSION },
    activity: [{ type: 'start-requested', at: now, sessionId: SESSION }],
    createdAt: now, updatedAt: now,
  }
}

function makeEnv(t, { intakes = [intake()], remindersDoc = null, supervisionEntries = null, resolveAgent = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-rem-guard-'))
  if (remindersDoc) fs.writeFileSync(path.join(root, 'reminders.json'), JSON.stringify(remindersDoc, null, 2))
  const intakeStore = { listTakeovers: () => intakes.map(r => structuredClone(r)) }
  const executionStore = { list: () => [] }
  const store = { getSpace: id => (id === 'space-alpha' ? { id: 'space-alpha', multiRepoMode: false, repo: { workspaceId: 'ws-alpha' } } : undefined) }
  const workspaceRegistry = { list: () => [{ id: 'ws-alpha', sessionIds: [SESSION] }] }
  const injected = []
  const agent = { status: 'idle', inject: msg => { injected.push(msg) } }
  const ctrl = resolveAgent ?? (async () => ({ agent }))
  const ctx = { get: name => ({ agents: { get: () => null }, sessionController: { resolveAgent: ctrl, events: async () => ({ records: [] }) }, workspaceRegistry, logger: { warn: () => {} } })[name] }
  const service = createReminderService({ ctx, stateDir: root, intakeStore, executionStore, store, inboxReads: null, supervisionEntries })
  t.after(() => { service.dispose(); fs.rmSync(root, { recursive: true, force: true }) })
  return { root, service, injected, agent, readDisk: () => JSON.parse(fs.readFileSync(path.join(root, 'reminders.json'), 'utf8')) }
}

async function waitFor(cond) {
  for (let i = 0; i < 100; i++) { if (cond()) return; await new Promise(r => setImmediate(r)) }
  throw new Error('condition not reached')
}

function retryDoc(intakeRecord) {
  const taskEvents = deriveIssueEvents(intakeRecord, null).filter(e => REMINDER_LANES.has(e.lane))
  const tl = buildTimelines(taskEvents, new Map())[0]
  const rowId = 'row-task-retry'
  const now = new Date().toISOString()
  return {
    version: 1,
    reminders: { [rowId]: { id: rowId, eventId: tl.material.entries[0].eventId, issueKey: ISSUE, spaceId: 'space-alpha', lane: 'major', type: tl.material.entries[0].type, sessionId: SESSION, status: 'unavailable', revision: tl.material.revision, attempts: 1, firstAlertAt: now, eventAt: now, error: 'prev', updatedAt: now } },
    timelines: { [ISSUE]: { issueKey: ISSUE, alertedRevision: tl.material.revision, material: tl.material, alertCount: 1, lastRowId: rowId, lastStatus: 'unavailable', updatedAt: now } },
    _rowId: rowId,
  }
}

test('clearAll during in-flight retry delivery cancels inject and never resurrects cleared ledger or disk', async t => {
  const doc = retryDoc(intake())
  let resolveEntered = false
  let release = null
  const gate = new Promise(r => { release = r })
  const env = makeEnv(t, { remindersDoc: doc, resolveAgent: async () => { resolveEntered = true; return gate.then(() => ({ agent: env.agent })) } })
  const scanP = env.service.scan()
  await waitFor(() => resolveEntered)
  env.service.clearAll()
  release()
  await scanP
  assert.equal(env.injected.length, 0, 'canInject blocks injection after clearAll during resolveAgent await')
  assert.equal(env.service.ledger().size, 0, 'memory ledger stays cleared')
  assert.deepEqual(env.readDisk().reminders, {}, 'disk ledger is not rebuilt with old rows')
  assert.deepEqual(env.readDisk().timelines, {}, 'timeline ledger is not rebuilt after clearAll')
})

test('a scan queued before clearAll never starts with the new epoch, while a post-clear scan still works', async t => {
  const doc = retryDoc(intake())
  let resolveEntered = false
  let release = null
  let firstCall = true
  const gate = new Promise(r => { release = r })
  const env = makeEnv(t, { remindersDoc: doc, resolveAgent: async () => { if (firstCall) { firstCall = false; resolveEntered = true; return gate.then(() => ({ agent: env.agent })) } return { agent: env.agent } } })
  const scan1 = env.service.scan()
  await waitFor(() => resolveEntered)
  const scan2 = env.service.scan()
  env.service.clearAll()
  release()
  await Promise.all([scan1, scan2])
  assert.equal(env.injected.length, 0, 'queued pre-clear scan did not deliver after clearAll')
  assert.equal(env.service.ledger().size, 0)
  await env.service.scan()
  assert.ok(env.injected.length >= 1, 'fresh post-clear scan captures new epoch and still delivers')
})

test('dispose during in-flight first-material delivery prevents inject via canInject', async t => {
  let resolveEntered = false
  let release = null
  const gate = new Promise(r => { release = r })
  const env = makeEnv(t, { resolveAgent: async () => { resolveEntered = true; return gate.then(() => ({ agent: env.agent })) } })
  const scanP = env.service.scan()
  await waitFor(() => resolveEntered)
  env.service.dispose()
  release()
  await scanP
  assert.equal(env.injected.length, 0, 'dispose during await prevents native inject')
  for (const row of env.service.ledger().values()) assert.equal(row.status, 'sending', 'seal outcome is not overwritten after dispose')
})

test('retry seals sending with incremented attempts on disk before delivering', async () => {
  const doc = retryDoc(intake())
  const observed = []
  const env2Root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-rem-seal-'))
  try {
    fs.writeFileSync(path.join(env2Root, 'reminders.json'), JSON.stringify(doc))
    const rowId = doc._rowId
    const spyAgent = { status: 'idle', inject: () => { const disk = JSON.parse(fs.readFileSync(path.join(env2Root, 'reminders.json'), 'utf8')); observed.push({ status: disk.reminders[rowId]?.status, attempts: disk.reminders[rowId]?.attempts }) } }
    const ctx = { get: n => ({ agents: { get: () => null }, sessionController: { resolveAgent: async () => ({ agent: spyAgent }), events: async () => ({ records: [] }) }, workspaceRegistry: { list: () => [{ id: 'ws-alpha', sessionIds: [SESSION] }] } })[n] }
    const s = createReminderService({ ctx, stateDir: env2Root, intakeStore: { listTakeovers: () => [intake()] }, executionStore: { list: () => [] }, store: { getSpace: () => ({ id: 'space-alpha', multiRepoMode: false, repo: { workspaceId: 'ws-alpha' } }) } })
    try {
      await s.scan()
      assert.deepEqual(observed, [{ status: 'sending', attempts: 2 }], 'seal with incremented attempts is persisted before retry delivery')
      assert.equal(s.ledger().get(rowId)?.status, 'delivered')
      assert.equal(s.ledger().get(rowId)?.attempts, 2)
    } finally { s.dispose() }
  } finally { fs.rmSync(env2Root, { recursive: true, force: true }) }
})

test('expired or closed-issue supervision events never remind, and supervision rows never seed or suppress task legacyRow', async t => {
  const oldAt = new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString()
  const freshAt = new Date().toISOString()
  const closedIntake = intake({ number: 19, closed: true })
  const closedIssue = REPO_KEY + '#19'
  const sup = [
    { issueKey: ISSUE, interruption: { id: 'old-int', status: 'open', since: oldAt } },
    { issueKey: closedIssue, interruption: { id: 'closed-int', status: 'open', since: freshAt } },
    { issueKey: ISSUE, interruption: { id: 'fresh-int', status: 'open', since: freshAt } },
  ]
  const env = makeEnv(t, { intakes: [intake(), closedIntake], supervisionEntries: () => sup })
  await env.service.scan()
  assert.equal(env.service.ledger().has('old-int'), false, 'supervision older than 30d horizon never reminds')
  assert.equal(env.service.ledger().has('closed-int'), false, 'closed issue is outside active supervision reminder scope')
  assert.equal(env.service.ledger().get('fresh-int')?.status, 'delivered')
  const remindedIds = env.injected.map(m => JSON.parse(m.content.map(b => b.text).join('').slice('[HIVE-REMINDER] '.length)).reminderId)
  assert.ok(remindedIds.includes('fresh-int'), 'fresh active supervision alert was injected')
  assert.ok(!remindedIds.includes('old-int') && !remindedIds.includes('closed-int'), 'expired and closed-issue supervision alerts are never injected')

  // Supervision-only legacy row must not cause task material to be silently seeded without reminder.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-rem-legacy-'))
  try {
    const seedDoc = { version: 1, reminders: { 'sup-legacy': { id: 'sup-legacy', eventId: 'sup-legacy', issueKey: ISSUE, spaceId: 'space-alpha', supervision: true, status: 'delivered', attempts: 1, updatedAt: freshAt } }, timelines: {} }
    fs.writeFileSync(path.join(dir2, 'reminders.json'), JSON.stringify(seedDoc))
    const injectedTask = []
    const ag = { status: 'idle', inject: m => injectedTask.push(m) }
    const ctx2 = { get: n => ({ agents: { get: () => ag }, workspaceRegistry: { list: () => [{ id: 'ws-alpha', sessionIds: [SESSION] }] } })[n] }
    const s2 = createReminderService({ ctx: ctx2, stateDir: dir2, intakeStore: { listTakeovers: () => [intake()] }, executionStore: { list: () => [] }, store: { getSpace: () => ({ id: 'space-alpha', multiRepoMode: false, repo: { workspaceId: 'ws-alpha' } }) }, supervisionEntries: () => sup })
    try {
      await s2.scan()
      assert.ok(injectedTask.length >= 1, 'task material still alerts instead of being seeded from a supervision row')
      const ledger = s2.ledger()
      assert.ok([...ledger.values()].some(r => r.supervision !== true && r.status === 'delivered'), 'a non-supervision task reminder row was delivered')
    } finally { s2.dispose() }
  } finally { fs.rmSync(dir2, { recursive: true, force: true }) }
})
