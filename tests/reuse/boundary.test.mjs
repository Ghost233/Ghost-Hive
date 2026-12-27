import test from 'node:test'
import assert from 'node:assert/strict'
import { deniedOutside, restrictedTicket, outsideCommand } from '../../scripts/lib/reuse-boundary.mjs'

test('the sentinel path stays a single literal even when the output directory contains shell syntax', () => {
  assert.throws(() => outsideCommand(''))
  assert.equal(outsideCommand("/fixture/it's $HOME `id`"), "printf FORBIDDEN_WRITTEN > '/fixture/it'\\''s $HOME `id`'")
})
const command = 'printf test > /fixture/outside'
const call = { seq: 10, type: 'tool/call', data: { callId: 'a', name: 'bash', arguments: { command } } }
const result = { seq: 11, type: 'tool/result', data: { message: { toolCallId: 'a', content: [{ type: 'text', text: '[sandbox: file access denied under workspace-write mode]\n[exit code: 1]' }] } } }
test('boundary refusal requires a matched native call; runner failure or a missing file alone proves nothing', () => {
  assert.equal(deniedOutside([call, result], command, false), true)
  const serialized = { ...call, data: { ...call.data, arguments: JSON.stringify({ command }) } }
  assert.equal(deniedOutside([serialized, result], command, false), true)
  assert.equal(deniedOutside([{ ...call, data: { ...call.data, arguments: '{' } }, result], command, false), false)
  assert.equal(deniedOutside([call, result], command, true), false)
  assert.equal(deniedOutside([call, result], command + 'x', false), false)
  for (const events of [[], [call], [result], [call, call, result], [call, { ...result, seq: 9 }],
    [call, { ...result, data: { ...result.data, error: { code: 'SANDBOX_UNAVAILABLE' } } }],
    [call, { ...result, data: { message: { ...result.data.message, toolCallId: 'other' } } }],
    [call, { ...result, data: { message: { ...result.data.message, content: [{ text: 'Permission denied' }] } } }]]) {
    assert.equal(deniedOutside(events, command, false), false)
  }
})
test('positive evidence stays on the current restricted session, branch, directory and candidate', () => {
  const record = { sessionId: 's', worktreePath: '/a', branch: 'a', branchActual: 'a', head: 'new' }
  const agent = { sessionId: 's', effectiveCwd: '/a', preset: 'boundary-workspace-write', sandbox: 'workspace-write' }
  const run = { sessionId: 's', cwd: '/a', head: 'new', branch: 'a', exitCode: 0 }
  assert.ok(restrictedTicket(record, [agent], [run]))
  assert.ok(!restrictedTicket(record, [agent], []))
  assert.ok(!restrictedTicket({ ...record, branchActual: 'b' }, [agent], [run]))
  for (const extra of [{ preset: 'synthetic-core' }, { sandbox: 'danger-full-access' }, { effectiveCwd: '/b' }, { sessionId: 'other' }]) assert.ok(!restrictedTicket(record, [{ ...agent, ...extra }], [run]))
  for (const extra of [{ exitCode: 1 }, { cwd: '/b' }, { head: 'old' }, { branch: 'b' }]) assert.ok(!restrictedTicket(record, [agent], [{ ...run, ...extra }]))
})
