import test from 'node:test'
import assert from 'node:assert/strict'
import { createGhDownstreamReworkAdapter } from '../plugin/dsh-ghost-hive/lib/downstream-rework-adapter.js'

function harness(respond) {
  const calls = []
  const exec = async (file, args, options) => {
    calls.push({ file, args, env: options?.env })
    const outcome = respond(args)
    if (outcome instanceof Error) throw outcome
    return outcome ?? { stdout: '', stderr: '' }
  }
  return { calls, exec }
}

const route = async repoKey => ({ ROUTE_FOR: repoKey })

test('reopen comments the reason, patches state=open and proves it with a fresh read', async () => {
  const { calls, exec } = harness(args => {
    if (args[0] === 'api' && args[2].includes('PATCH')) return { stdout: '{}' }
    if (args[0] === 'api') return { stdout: JSON.stringify({ state: 'open', updated_at: '2026-12-23T01:02:03Z' }) }
    return { stdout: '' }
  })
  const adapter = createGhDownstreamReworkAdapter({ exec, ghEnvFor: route })
  const receipt = await adapter.reopenIssue({ issueKey: 'github.com/acme/svc#7', reason: '上游需求变更需要返工' })
  assert.deepEqual(receipt, { issueKey: 'github.com/acme/svc#7', state: 'open', reopenedAt: '2026-12-23T01:02:03Z', eventId: null })
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[0].args.slice(0, 3), ['issue', 'comment', '7'])
  assert.ok(calls[0].args.includes('github.com/acme/svc'))
  assert.deepEqual(calls[1].args.slice(0, 5), ['api', '--method', 'PATCH', 'repos/acme/svc/issues/7', '--hostname'])
  assert.ok(calls[1].args.includes('github.com'))
  assert.ok(calls[1].args.includes('state=open'))
  assert.equal(calls.every(call => call.env?.ROUTE_FOR === 'github.com/acme/svc'), true)
})

test('reopen without a reason performs no comment', async () => {
  const { calls, exec } = harness(args => args[0] === 'api' && !args.includes('PATCH') ? { stdout: JSON.stringify({ state: 'open' }) } : { stdout: '{}' })
  const adapter = createGhDownstreamReworkAdapter({ exec, ghEnvFor: route })
  const receipt = await adapter.reopenIssue({ issueKey: 'github.com/acme/svc#9' })
  assert.equal(receipt.state, 'open')
  assert.equal(calls.some(call => call.args[0] === 'issue'), false)
  assert.deepEqual(calls[0].args.slice(0, 4), ['api', '--method', 'PATCH', 'repos/acme/svc/issues/9'])
})

test('reopen is refused when the fresh read is not open', async () => {
  const { exec } = harness(args => args[0] === 'api' && !args.includes('PATCH') ? { stdout: JSON.stringify({ state: 'closed' }) } : { stdout: '{}' })
  const adapter = createGhDownstreamReworkAdapter({ exec, ghEnvFor: route })
  await assert.rejects(() => adapter.reopenIssue({ issueKey: 'github.com/acme/svc#7' }), error => error.code === 'REOPEN_UNVERIFIED')
})

test('createLinkedIssue records the new number from the real CLI output and keeps the origin footer', async () => {
  const { calls, exec } = harness(() => ({ stdout: 'Creating issue in acme/svc\nhttps://github.com/acme/svc/issues/42\n' }))
  const adapter = createGhDownstreamReworkAdapter({ exec, ghEnvFor: route })
  const receipt = await adapter.createLinkedIssue({ title: '补齐下游新需求', body: '背景说明', relation: 'related', originKey: 'github.com/acme/svc#3', doNotReopen: 'github.com/acme/svc#7' })
  assert.deepEqual(receipt, { repoKey: 'acme/svc', number: 42, url: 'https://github.com/acme/svc/issues/42' })
  const body = calls[0].args[calls[0].args.indexOf('--body') + 1]
  assert.ok(body.startsWith('背景说明'))
  assert.ok(body.includes('原下游工单 github.com/acme/svc#7'))
  assert.ok(body.includes('上游变更来源 github.com/acme/svc#3'))
  assert.equal(calls[0].args.includes('-R') && calls[0].args[calls[0].args.indexOf('-R') + 1], 'github.com/acme/svc')
})

test('unverifiable create output is rejected instead of inventing a number', async () => {
  const { exec } = harness(() => ({ stdout: 'something unexpected' }))
  const adapter = createGhDownstreamReworkAdapter({ exec, ghEnvFor: route })
  await assert.rejects(() => adapter.createLinkedIssue({ title: 't', doNotReopen: 'github.com/acme/svc#7' }), error => error.code === 'CREATE_UNVERIFIED')
})

test('invalid keys and missing credential routes fail closed', async () => {
  const { exec } = harness(() => ({ stdout: '' }))
  const adapter = createGhDownstreamReworkAdapter({ exec, ghEnvFor: async () => { throw new Error('no route') } })
  await assert.rejects(() => adapter.reopenIssue({ issueKey: 'not-a-key' }), error => error.code === 'INVALID_ISSUE')
  await assert.rejects(() => adapter.createLinkedIssue({ title: 't', doNotReopen: null }), error => error.code === 'INVALID_ISSUE')
  await assert.rejects(() => adapter.reopenIssue({ issueKey: 'github.com/acme/svc#7' }), error => error.code === 'AUTH_ROUTE_UNAVAILABLE')
})

test('a failing gh command reports its stderr and phase', async () => {
  const { exec } = harness(args => args[0] === 'api' && args.includes('PATCH') ? Object.assign(new Error('boom'), { stderr: 'HTTP 403: forbidden' }) : { stdout: '' })
  const adapter = createGhDownstreamReworkAdapter({ exec, ghEnvFor: route })
  await assert.rejects(() => adapter.reopenIssue({ issueKey: 'github.com/acme/svc#7' }), error => error.code === 'GH_FAILED' && error.phase === 'reopen' && error.message.includes('HTTP 403'))
})