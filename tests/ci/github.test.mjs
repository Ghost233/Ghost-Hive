import test from 'node:test'
import assert from 'node:assert/strict'
import { createGhCiCheckReader } from '../../plugin/dsh-ghost-hive/lib/ci/github.js'

const SHA = 'a'.repeat(40)
function outputFor(slug) { return JSON.stringify({ headRefOid: SHA, statusCheckRollup: [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', databaseId: 9, attempt: 1 }] }) }

test('CI reader routes non-github.com hosts through the repository credential helper and scrubs ambient tokens', async () => {
  const calls = []
  const exec = async (command, args, options) => {
    calls.push({ command, args, options })
    if (command === 'git') {
      if (args.includes('--get-regexp')) return { stdout: 'credential.https://ghe.example.com.helper\n!env GH_CONFIG_DIR=/tmp/ci-gh-route gh auth git-credential\0' }
      if (args.includes('credential.hiveroutematch')) return { stdout: '1\n' }
      const error = new Error('no git config'); error.code = 1; throw error
    }
    if (command === 'gh') return { stdout: outputFor(), stderr: '' }
    throw new Error('unexpected command ' + command)
  }
  const reader = createGhCiCheckReader({ exec, env: { PATH: '/usr/bin', GH_TOKEN: 'ambient-token', GITHUB_TOKEN: 'ambient-gh', GH_CONFIG_DIR: '/tmp/ambient-config' } })
  const checks = await reader({ repoKey: 'ghe.example.com/team/app', repoPath: '/tmp/team-app-worktree', originUrl: 'https://ghe.example.com/team/app.git', prNumber: 7, candidateSha: SHA })
  assert.equal(checks.length, 1)
  assert.equal(checks[0].name, 'build')
  const gh = calls.filter(call => call.command === 'gh')
  assert.equal(gh.length, 1)
  assert.equal(gh[0].args[0], 'pr')
  assert.equal(gh[0].args[1], 'view')
  assert.ok(gh[0].args.includes('ghe.example.com/team/app'), 'non-github host is part of --repo identity')
  assert.equal(gh[0].options.env.GH_CONFIG_DIR, '/tmp/ci-gh-route')
  assert.equal(gh[0].options.env.GH_TOKEN, undefined)
  assert.equal(gh[0].options.env.GITHUB_TOKEN, undefined)
  assert.equal(gh[0].options.env.GH_PROMPT_DISABLED, '1')
  assert.equal(calls.some(call => call.command === 'git' && call.args[0] === '-C' && call.args[1] === '/tmp/team-app-worktree'), true)
})

test('CI reader fails closed for an unsupported helper and never falls back to ambient credentials', async () => {
  const calls = []
  const exec = async (command, args) => {
    calls.push({ command, args })
    if (command === 'git') return { stdout: 'credential.helper\n!f() { echo unsafe; }\0' }
    if (command === 'gh') return { stdout: outputFor('owner/repo'), stderr: '' }
    throw new Error('unexpected')
  }
  const reader = createGhCiCheckReader({ exec, env: { GH_TOKEN: 'ambient-token', GH_CONFIG_DIR: '/tmp/ambient' } })
  await assert.rejects(reader({ repoKey: 'github.com/owner/repo', repoPath: '/tmp/repo', prNumber: 3, candidateSha: SHA }), error => error.code === 'AUTH_ROUTE_UNSUPPORTED' && /未回退/.test(error.message))
  assert.equal(calls.some(call => call.command === 'gh'), false, 'no gh call without a supported credential route')
})

test('CI reader without a configured helper strips process tokens and supports owner/repo shorthand', async () => {
  const calls = []
  const exec = async (command, args, options) => {
    calls.push({ command, args, options })
    if (command === 'git') { const error = new Error('no helper'); error.code = 1; throw error }
    if (command === 'gh') return { stdout: outputFor('owner/repo'), stderr: '' }
    throw new Error('unexpected')
  }
  const reader = createGhCiCheckReader({ exec, env: { GH_TOKEN: 'ambient-token', GH_ENTERPRISE_TOKEN: 'ambient-ent', GH_CONFIG_DIR: '/tmp/ambient', PATH: '/bin' } })
  const checks = await reader({ repoKey: 'owner/repo', repoPath: '/tmp/repo', prNumber: 4, candidateSha: SHA })
  assert.equal(checks.length, 1)
  const gh = calls.find(call => call.command === 'gh')
  assert.ok(gh.args.includes('github.com/owner/repo'))
  assert.equal(gh.options.env.GH_TOKEN, undefined)
  assert.equal(gh.options.env.GH_ENTERPRISE_TOKEN, undefined)
  assert.equal(gh.options.env.GH_CONFIG_DIR, undefined)
  assert.equal(gh.options.env.GH_PROMPT_DISABLED, '1')
})
