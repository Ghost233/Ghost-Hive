// Real plugin entry check for #155: the isolated activation must construct the
// durable CI follow-up service and wire the real capacity service to it.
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
const { apply } = await import('../../plugin/dsh-ghost-hive/index.js')

function boot(stateDir, config = {}) {
  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {}, sessionController: {}, sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {},
    subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const disposers = []
  const ctx = { get: name => stubs[name], on: noop, emit: noop, effect: fn => { disposers.push(fn) }, reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, inject: (_deps, callback) => callback(ctx) }
  const returned = apply(ctx, { stateDir, ...config })
  return { captured, returned, disposers }
}

test('plugin apply constructs CI follow-up and passes its ledger/evidence hooks to the unified capacity service', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-ci-plugin-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const reads = []
  const { returned } = boot(dir, { ciReadChecks: async input => { reads.push(input); return [] }, capacity: 4 })
  assert.ok(returned, 'apply returns the internal services')
  assert.equal(typeof returned.ciFollowUp.registerCandidate, 'function')
  assert.equal(typeof returned.ciFollowUp.observe, 'function')
  assert.equal(typeof returned.ciFollowUp.refresh, 'function')
  assert.equal(typeof returned.ciFollowUp.evidenceFor, 'function')
  assert.equal(typeof returned.ciFollowUp.noteResumeDelivered, 'function')
  assert.equal(typeof returned.ciFollowUp.flush, 'function')
  assert.ok(fs.existsSync(path.join(dir, 'ci-follow-up.json')), 'CI ledger is created under the isolated state dir')
  assert.ok(returned.capacityService, 'unified capacity service is active when native wiring is present')
  assert.equal(typeof returned.capacityService.tick, 'function')
  // The durable observation updates the queue without any model service here.
  returned.ciFollowUp.registerCandidate({ repoKey: 'github.com/acme-org/service-alpha', number: 155, prNumber: 42, candidateSha: 'c'.repeat(40), requiredChecks: ['build'] })
  const result = returned.ciFollowUp.observe({ repoKey: 'github.com/acme-org/service-alpha', number: 155, prNumber: 42, candidateSha: 'c'.repeat(40), checks: [{ name: 'build', status: 'success' }] })
  assert.equal(result.needsModel, false)
  assert.equal(result.watch.candidateSha, 'c'.repeat(40))
  assert.deepEqual(result.activeWaits, [])
  assert.equal(returned.ciFollowUp.evidenceFor('github.com/acme-org/service-alpha', 155).state, 'none')
  assert.equal(returned.managedPoll !== undefined, true)
  assert.equal(returned.periodicReports !== undefined, true)
  assert.equal(typeof returned.ciFollowUp.backgroundTick, 'function')
  assert.equal(typeof returned.ciFollowUp.trackPullRequest, 'function')
})

test('real plugin wires PR results to candidate registration and background tick is callable without a model', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-ci-plugin-pr-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const protections = []
  const reads = []
  const { returned } = boot(dir, {
    ciReadChecks: async input => { reads.push(input); return [{ name: 'build', status: 'failure', runId: 10, attempt: 1, candidateSha: input.candidateSha }] },
    ciReadProtection: async request => {
      protections.push(request)
      return { required_status_checks: { contexts: ['build', 'test'] } }
    },
    capacity: 4,
  })
  const REPO = 'github.com/acme-org/service-alpha'
  const oldSha = 'c'.repeat(40)
  const newSha = 'd'.repeat(40)
  const execution = await returned.ciFollowUp.trackPullRequest({
    created: true,
    record: {
      spaceId: 'space-a', repoKey: REPO, number: 155, status: 'created', integrated: false,
      pr: { number: 42, url: 'https://github.com/acme-org/service-alpha/pull/42' },
      candidateCommit: oldSha, baseBranch: 'iteration/184', worktreePath: '/tmp/execution-worktree', host: 'github.com', owner: 'acme-org', repo: 'service-alpha',
    },
  }, { kind: 'execution-pr', originUrl: 'https://github.com/acme-org/service-alpha.git' })
  assert.equal(execution.registered, true)
  assert.deepEqual(execution.requiredChecks, ['build', 'test'])
  assert.equal(execution.watch.prNumber, 42)
  assert.equal(execution.watch.candidateSha, oldSha)
  assert.equal(protections[0].branch, 'iteration/184')
  assert.equal(protections[0].worktreePath, '/tmp/execution-worktree')
  assert.equal(execution.watch.repoPath, '/tmp/execution-worktree')

  // Direct final PR same-PR update moves the watch to the new candidate.
  const updated = await returned.ciFollowUp.trackPullRequest({
    updated: true, resent: true, held: false,
    record: {
      spaceId: 'space-a', repoKey: REPO, number: 155, status: 'created',
      pullRequest: { number: 77, url: 'https://github.com/acme-org/service-alpha/pull/77' },
      candidate: { commit: newSha }, target: { branch: 'main' }, worktreePath: '/tmp/final-worktree',
    },
  }, { kind: 'direct-final-pr', originUrl: 'https://github.com/acme-org/service-alpha.git' })
  assert.equal(updated.registered, true)
  assert.equal(updated.watch.prNumber, 77)
  assert.equal(updated.watch.candidateSha, newSha)
  assert.equal(protections.at(-1).branch, 'main')
  assert.equal(protections.at(-1).worktreePath, '/tmp/final-worktree')

  // A held/unconfirmed PR never establishes a candidate; nor does a branch without required checks.
  const held = await returned.ciFollowUp.trackPullRequest({ held: true, record: { status: 'created', pullRequest: { number: 78 }, candidate: { commit: 'e'.repeat(40) }, target: { branch: 'main' } } }, { kind: 'direct-final-pr' })
  assert.equal(held.registered, false)
  assert.equal(returned.ciFollowUp.store.get(REPO + '#155').prNumber, 77)
  // Background tick exists for the existing periodic timer. No watch belongs to an active space in this empty setup.
  const bg = await returned.ciFollowUp.backgroundTick()
  assert.equal(Array.isArray(bg.refreshed), true)
})
