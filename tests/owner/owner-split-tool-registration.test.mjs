import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover } from '../../plugin/dsh-ghost-hive/lib/intake.js'

let plugin = null
let pluginImportError = null
try { plugin = await import('../../plugin/dsh-ghost-hive/index.js') } catch (error) { pluginImportError = error }

const OWNER_REF = 'acme-org/service-alpha#50'
const REPO = 'github.com/acme-org/service-alpha'

function mainAgent(text) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { type: 'step/start', seq: 3, data: { turn: 1, step: 1 } },
  ]
  return { session: { id: 'session-main-1', header: { id: 'session-main-1', cwd: '/repo/service-alpha' }, readEvents: async () => events }, model: { current: () => ({ provider: 'hive-mock', model: 'mock-echo-2' }) } }
}
function ownerAgent(text, { cwd = '/repo/service-alpha' } = {}) {
  const agent = mainAgent(text)
  agent.session.id = 'session-owner-1'
  agent.session.header = cwd === null ? { id: 'session-owner-1' } : { id: 'session-owner-1', cwd }
  return agent
}
function boot(stateDir, workspaceRegistry) {
  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry,
    sessionController: {},
    sessions: {},
    agents: {},
    permissionPresets: {},
    llm: {},
    jobs: {},
    subagents: {},
    commands: { register: noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop, emit: noop, effect: noop, reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    workspaceRegistry,
    inject: (_deps, callback) => callback(ctx),
  }
  plugin.apply(ctx, { stateDir })
  return { captured, tool: name => captured.find(item => item.name === name) }
}

async function seedScenario(t, { lifecycle = 'active', registrySessionIds = ['session-main-1', 'session-owner-1'] } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-owner-tool-reg-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hiveStore.createSpace({ name: 'Alpha', multiRepoMode: false })
  const workspace = { id: 'ws-alpha', path: '/repo/service-alpha', title: 'service-alpha', sessionIds: ['session-main-1', 'session-owner-1'] }
  const registry = { get: id => id === 'ws-alpha' ? { ...workspace, sessionIds: registrySessionIds } : undefined, list: () => [workspace] }
  hiveStore.bindWorkspace({
    spaceId: created.id, workspace,
    repoFacts: { remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' }, account: { status: 'verified', login: 'alice', host: 'github.com' }, devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' }, repoName: 'service-alpha', gitRoot: '/repo' },
  })
  hiveStore.setOwnerSession({ spaceId: created.id, sessionId: 'session-owner-1' })
  if (lifecycle !== 'active') hiveStore.setSpaceLifecycle({ spaceId: created.id, state: lifecycle, reason: 'isolated-test' })
  const space = hiveStore.getSpace(created.id)
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const ref = parseIssueReference(OWNER_REF)
  const issue = {
    key: ref.key, repoKey: REPO, owner: ref.owner, repo: ref.repo, number: ref.number, title: '独立业务单', body: '交付独立业务验收。', bodyExcerpt: '交付独立业务验收。', bodyTruncated: false,
    state: 'OPEN', stateReason: null, labels: ['ready-for-agent'], url: ref.url, author: 'fixture', createdAt: '2026-12-18T09:00:00Z', updatedAt: '2026-12-25T12:00:00Z', parent: null,
    subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false, blockedBy: [], blockedByTotal: 0, blockedByTruncated: false, relationHistoryComplete: true, relationEvents: [], related: { explicit: [], plain: [] },
  }
  await executeTakeover({
    listSpaces: () => [space], workspaceRegistry: registry, intakeStore, readIssue: async () => issue,
    agent: mainAgent('接管 acme-org/service-alpha#50 并开工，授权负责人拆分正式子单'), reference: OWNER_REF, now: new Date('2026-12-25T12:00:00Z'),
  })
  const intakeFile = path.join(stateDir, 'intakes.json')
  const saved = fs.readFileSync(intakeFile, 'utf8')
  assert.equal(JSON.parse(saved).intakes[0].ownerSplitAuthorization.source, 'direct-user-turn')
  return { stateDir, registry, intakeFile, saved }
}

test('registered hive_owner_split_tasks forwards the real workspaceRegistry, rejects paused lifecycle and missing cwd/membership before any GitHub call, and leaves state untouched', { skip: plugin ? false : `Host dependencies are not installed here (${pluginImportError?.code ?? 'import failed'}); the real entry is covered in the Host test environment.` }, async t => {
  // Active space, but the owner session is not a real member of the registered workspace.
  const membership = await seedScenario(t, { registrySessionIds: ['session-main-1'] })
  const bootedMembership = boot(membership.stateDir, membership.registry)
  const tool = bootedMembership.tool('hive_owner_split_tasks')
  assert.ok(tool, 'hive_owner_split_tasks must be registered by the real plugin entry')
  assert.equal(typeof tool.execute, 'function')
  assert.ok(tool.parameters?.properties?.reference && tool.parameters?.properties?.children)
  await assert.rejects(() => tool.execute({ reference: OWNER_REF, children: [{ title: '不应创建', body: 'x' }] }, { agent: ownerAgent('请按已授权拆分。') }), error => error.code === 'WORKSPACE_MISMATCH' && /未登记/.test(error.message))
  assert.equal(fs.readFileSync(membership.intakeFile, 'utf8'), membership.saved, 'rejected registered tool call must not write the intake store')

  // Active space with a real member, but the caller header has no cwd.
  const missingCwd = await seedScenario(t)
  const bootedMissingCwd = boot(missingCwd.stateDir, missingCwd.registry)
  await assert.rejects(() => bootedMissingCwd.tool('hive_owner_split_tasks').execute({ reference: OWNER_REF, children: [{ title: '不应创建', body: 'x' }] }, { agent: ownerAgent('请按已授权拆分。', { cwd: null }) }), error => error.code === 'WORKSPACE_MISMATCH' && /cwd/.test(error.message))
  assert.equal(fs.readFileSync(missingCwd.intakeFile, 'utf8'), missingCwd.saved)

  // Paused/archived spaces reject even when cwd, workspace and owner session are all valid.
  for (const lifecycle of ['paused', 'archived']) {
    const inactive = await seedScenario(t, { lifecycle })
    const bootedInactive = boot(inactive.stateDir, inactive.registry)
    await assert.rejects(() => bootedInactive.tool('hive_owner_split_tasks').execute({ reference: OWNER_REF, children: [{ title: '不应创建', body: 'x' }] }, { agent: ownerAgent('请按已授权拆分。') }), error => error.code === 'SPACE_SPLIT_LIFECYCLE_INACTIVE' || (lifecycle === 'archived' && error.code === 'OWNER_SESSION_REQUIRED'), lifecycle)
    assert.equal(fs.readFileSync(inactive.intakeFile, 'utf8'), inactive.saved, lifecycle)
  }
})
