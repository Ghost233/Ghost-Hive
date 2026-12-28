import { waitForReconciliation } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { executeTakeover } from '../../plugin/dsh-ghost-hive/lib/intake.js'

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../plugin/dsh-ghost-hive')
let plugin = null
let pluginImportError = null
try { plugin = await import('../../plugin/dsh-ghost-hive/index.js') } catch (error) { pluginImportError = error }

const OWNER_REF = 'acme-org/service-alpha#60'
const REPO = 'github.com/acme-org/service-alpha'
const ref = parseIssueReference(OWNER_REF)

function agentWith(sessionId, text, { cwd = '/repo/service-alpha' } = {}) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
  return { session: { id: sessionId, header: cwd === null ? { id: sessionId } : { id: sessionId, cwd }, readEvents: async () => events }, model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo-2' }) } }
}

async function boot(stateDir, workspaceRegistry) {
  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry,
    sessionController: {},
    sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop, emit: noop, effect: noop, reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    workspaceRegistry,
    inject: (deps, callback) => { if (Array.isArray(deps) && deps.includes('subagents')) return; callback(ctx) },
  }
  const app = plugin.apply(ctx, { stateDir })
  await waitForReconciliation(captured.find(d => d.name === 'hive_lifecycle'))
  const remote = app.hiveRemote
  assert.equal((await remote.changeScheduling('resume', await remote.schedulingStatus(), true)).phase, 'active')
  return { captured, tool: name => captured.find(item => item.name === name) }
}

async function seed(t, { lifecycle = 'active' } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-213-tool-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  // Real git worktree for the execution ticket.
  const repoDir = path.join(stateDir, 'repo-git')
  fs.mkdirSync(repoDir, { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim()
  git('init', '-b', 'dev')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 'Tester')
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'base\n')
  git('add', '.')
  git('commit', '-m', 'base')
  const baseCommit = git('rev-parse', 'HEAD')
  fs.writeFileSync(path.join(repoDir, 'b.txt'), 'done part\n')
  git('add', '.')
  git('commit', '-m', 'part1')
  const partSha = git('rev-parse', 'HEAD')
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'base\nwip\n')

  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hiveStore.createSpace({ name: 'Alpha', multiRepoMode: false })
  const workspace = { id: 'ws-alpha', path: '/repo/service-alpha', title: 'service-alpha', sessionIds: ['session-main-1', 'session-owner-1'] }
  const registry = { get: id => id === 'ws-alpha' ? { ...workspace, sessionIds: workspace.sessionIds } : undefined, list: () => [workspace] }
  hiveStore.bindWorkspace({
    spaceId: created.id, workspace,
    repoFacts: { remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' }, account: { status: 'verified', login: 'alice', host: 'github.com' }, devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' }, repoName: 'service-alpha', gitRoot: '/repo' },
  })
  hiveStore.setOwnerSession({ spaceId: created.id, sessionId: 'session-owner-1' })
  if (lifecycle !== 'active') hiveStore.setSpaceLifecycle({ spaceId: created.id, state: lifecycle, reason: 'test' })
  const space = hiveStore.getSpace(created.id)
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const issue = {
    key: ref.key, repoKey: REPO, owner: ref.owner, repo: ref.repo, number: ref.number, title: '在途执行单', body: '交付功能 X。', bodyExcerpt: '交付功能 X。', bodyTruncated: false,
    state: 'OPEN', stateReason: null, labels: ['ready-for-agent'], url: ref.url, author: 'fixture', createdAt: '2026-12-18T09:00:00Z', updatedAt: '2026-12-25T12:00:00Z',
    parent: null, subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false, blockedBy: [], blockedByTotal: 0, blockedByTruncated: false, relationHistoryComplete: true, relationEvents: [],
  }
  const mainEvents = async () => [{ type: 'turn/start', seq: 1, data: { turn: 1 } }, { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接管 acme-org/service-alpha#60 并开工' }] } }]
  await executeTakeover({
    listSpaces: () => [space], workspaceRegistry: registry, intakeStore,
    agent: { session: { id: 'session-main-1', header: { id: 'session-main-1', cwd: '/repo/service-alpha' }, readEvents: mainEvents } },
    reference: OWNER_REF, readIssue: async () => issue, now: new Date('2026-12-25T12:00:00Z'),
  })
  const intake = intakeStore.getTakeover(ref)
  const acq = executionStore.acquireSeat({ space, intake, slot: { slotId: 'slot-60', status: 'granted', spaceId: space.id, issueKey: ref.key, resources: [] } })
  executionStore.releaseSeat(acq.record.id, { reason: 'settled' })
  executionStore.update(acq.record.id, next => { next.status = 'settled'; next.worktreePath = repoDir; next.baseCommit = baseCommit })
  const intakeFile = path.join(stateDir, 'intakes.json')
  return { stateDir, registry, intakeFile, repoDir, baseCommit, partSha, savedIntake: fs.readFileSync(intakeFile, 'utf8') }
}

test('real plugin apply() registers hive_owner_convert, forwards stores and workspace gates, and executes summary conversion on real git worktree', { skip: plugin ? false : 'Host deps missing: ' + pluginImportError?.message }, async t => {
  const fx = await seed(t)
  const booted = await boot(fx.stateDir, fx.registry)
  const tool = booted.tool('hive_owner_convert')
  assert.ok(tool, 'hive_owner_convert must be registered by plugin.apply()')
  assert.equal(typeof tool.execute, 'function')
  assert.ok(tool.parameters?.properties?.reference ?? tool.parameters?.reference)

  // Direction mismatch between arg and real user words is rejected without writes.
  await assert.rejects(
    () => tool.execute({ reference: OWNER_REF, targetKind: 'execution' }, { agent: agentWith('session-owner-1', '请将 acme-org/service-alpha#60 转为汇总单') }),
    error => error.code === 'OWNER_CONVERT_DIRECTION_MISMATCH',
  )
  assert.equal(fs.readFileSync(fx.intakeFile, 'utf8'), fx.savedIntake)

  // Real conversion through registered tool with default targetKind derived from command.
  const result = await tool.execute({ reference: OWNER_REF }, { agent: agentWith('session-owner-1', '请将 acme-org/service-alpha#60 转为汇总单，核对已有成果') })
  assert.equal(result.targetKind, 'summary')
  assert.equal(result.record.role, 'summary')
  assert.equal(result.worktree.committedCount, 1)
  assert.deepEqual(result.worktree.commits.map(c => c.sha), [fx.partSha])
  assert.ok(result.worktree.uncommitted.some(u => u.path === 'a.txt'))
  assert.equal(openIntakeStore(fx.intakeFile).getTakeover(ref).role, 'summary')

  // Paused/archived lifecycle rejected by registered tool with zero intake writes.
  for (const lifecycle of ['paused', 'archived']) {
    const inactive = await seed(t, { lifecycle })
    const b = await boot(inactive.stateDir, inactive.registry)
    await assert.rejects(
      () => b.tool('hive_owner_convert').execute({ reference: OWNER_REF }, { agent: agentWith('session-owner-1', '请将 acme-org/service-alpha#60 转为汇总单') }),
      error => error.code === 'SPACE_CONVERT_LIFECYCLE_INACTIVE',
    )
    assert.equal(fs.readFileSync(inactive.intakeFile, 'utf8'), inactive.savedIntake)
  }

  // Caller cwd mismatch rejected.
  await assert.rejects(
    () => tool.execute({ reference: OWNER_REF }, { agent: agentWith('session-owner-1', '请将 acme-org/service-alpha#60 转为汇总单', { cwd: '/tmp/wrong' }) }),
    error => error.code === 'WORKSPACE_MISMATCH' || error.code === 'OWNER_CONVERT_CALLER_FORBIDDEN',
  )
})

test('offline npm pack includes nested lib/owner/convert.js', t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-convert-pack-'))
  t.after(() => fs.rmSync(work, { recursive: true, force: true }))
  const result = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: pluginDir, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, npm_config_cache: path.join(work, 'cache'), npm_config_logs_dir: path.join(work, 'logs'), npm_config_update_notifier: 'false' },
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const parsed = JSON.parse(result.stdout)
  const report = Array.isArray(parsed) ? parsed[0] : parsed[Object.keys(parsed)[0]]
  const files = report.files.map(entry => entry.path)
  assert.ok(files.includes('lib/owner/convert.js'), 'lib/owner/convert.js must be packed')
  assert.ok(files.includes('lib/owner/split.js'))
  assert.ok(files.includes('index.js'))
})
