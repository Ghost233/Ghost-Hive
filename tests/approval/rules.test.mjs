import test from 'node:test'
import { aggregateApprovalStats } from '../../plugin/dsh-ghost-hive/lib/approval-stats/aggregate.js'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRules, wrapReview, singleNativeCall } from '../../plugin/dsh-ghost-hive/lib/approval-stats/rules.js'
function fixture() {
  const file = join(mkdtempSync(join(tmpdir(), 'hive-rules-')), 'rules.json')
  const owners = { a: 'w', b: 'w', c: 'z' }
  const open = () => openRules(file, id => owners[id])
  const store = open()
  const call = (command, id = 'a') => ({ name: 'bash', arguments: { command }, agent: { session: { id } } })
  return { open, store, owners, call }
}
test('statistics expire independently and no grouped or malformed event grants a rule', () => {
  const { store, open, call } = fixture()
  const time = Date.now()
  const events = ['git status', 'git status && whoami', 'git $(whoami)'].map((command,i) => ({ time, type: 'tool/call', data: { name: 'bash', callId: String(i), arguments: { command } } }))
  events.push({ time, type: 'tool/call', data: { name: 'read', callId: 'bad', arguments: '{' } })
  const sessions = [{ sessionId: 'a', events }]
  const choices = []
  const report = aggregateApprovalStats({ sessions, nowMs: time, onUsage: (_, args) => choices.push(args.command) })
  assert.ok(report.groups.length)
  assert.deepEqual(choices, ['git status'])
  assert.deepEqual(store.list(), [])
  store.add({ sessionId: 'a', workspaceId: 'w', commands: choices })
  assert.equal(aggregateApprovalStats({ sessions, nowMs: time + 31 * 86400000 }).groups.length, 0)
  assert.ok(open().match(call('git status')))
  assert.ok(!open().match(call('git status && whoami')))
})
const rule = { sessionId: 'a', workspaceId: 'w', commands: ['git status', 'git status --short'] }
test('workspace default, exact alternatives, durable removal and session transfer', () => {
  const { store, open, call, owners } = fixture()
  const added = store.add(rule)
  assert.ok(store.match(call('git status', 'b')))
  assert.ok(open().match(call('git status --short')))
  for (const bad of ['git statusx', 'git status && whoami', 'git status -sb', 'git status\nwhoami', 'git status ']) assert.ok(!store.match(call(bad)))
  for (const bad of ['git status; echo x', 'env git status', 'git status | cat', 'git $(id)', 'git status > x']) assert.throws(() => store.add({ ...rule, commands: [bad] }))
  assert.ok(!store.match(call('git status', 'c')))
  for (const extra of [{ workdir: '/other' }, { run_in_background: true }, { sandbox_permissions: 'danger-full-access' }]) assert.ok(!store.match({ ...call('git status'), arguments: { command: 'git status', ...extra } }))
  store.remove(added.id)
  assert.ok(!open().match(call('git status')))
  store.add({ ...rule, scope: 'session' })
  assert.ok(!store.match(call('git status', 'b')))
  owners.a = 'z'
  assert.ok(!store.match(call('git status')))
  assert.throws(() => store.add(rule))
})
test('tool names require explicit all-arguments intent, containers cannot be granted', () => {
  const { store, call } = fixture()
  const target = { sessionId: 'a', workspaceId: 'w', scope: 'global', tool: 'read' }
  for (const tool of ['bash','run_code','terminal_send','']) assert.throws(() => store.add({ ...target, tool, allArguments: true }))
  assert.throws(() => store.add(target))
  store.add({ ...target, allArguments: true })
  const exec = { ...call('x','c'), name: 'read', arguments: { file_path: 'doc' } }
  assert.ok(store.match(exec))
  for (const extra of [{name:'read_more'}, {host:{id:'remote'}}, {agent:null}]) assert.ok(!store.match({...exec,...extra}))
})
test('only a matching single native call is eligible for an Auto exception', () => {
  const requested = { type: 'tool-call', id: 'one', name: 'read', arguments: '{"file_path":"doc"}' }
  const content = [requested]
  const exec = { token: Symbol(), rootCallId: 'one', callId: 'one', name: 'read', arguments: { file_path: 'doc' },
    agent: { session: { deriveMessages: () => [{ role: 'assistant', content }] } } }
  assert.equal(singleNativeCall(exec), true)
  for (const change of [{ parent: {} }, { callId: 'two' }, { token: null }, { agent: null }, { name: 'run_code' }, { arguments: {} }]) {
    assert.equal(singleNativeCall({ ...exec, ...change }), false)
  }
  content.push({ ...requested, id: 'two' })
  assert.equal(singleNativeCall(exec), false)
  content.pop()
  exec.arguments.sandbox_permissions = 'require_escalated'
  requested.arguments = JSON.stringify(exec.arguments)
  assert.equal(singleNativeCall(exec), false)
  requested.arguments = '{'
  assert.equal(singleNativeCall(exec), false)
})

test('only Auto hits delegate without model, preserve denial and reject late revocation', async () => {
  const { store, call } = fixture()
  const added = store.add(rule)
  let reviews = 0, mode = 'auto'
  const gate = wrapReview(store, () => mode, async (_, next) => { reviews++; return next() })
  const deny = { kind: 'deny', reason: 'native' }
  assert.equal(await gate(call('git status'), () => deny), deny)
  assert.equal(reviews, 0)
  mode = 'ask'
  await gate(call('git status'), () => deny)
  mode = 'auto'
  await gate(call('git status --other'), () => deny)
  assert.equal(reviews, 2)
  const out = await gate(call('git status'), () => { store.remove(added.id); return { kind: 'allow' } })
  assert.equal(out.kind, 'cancel')
})
