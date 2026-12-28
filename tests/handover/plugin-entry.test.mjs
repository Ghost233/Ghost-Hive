import { waitForReconciliation } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DSH_MODULES = '/Applications/Ghost DSH Station.app/Contents/Resources/node_modules'

async function boot(t, setup = null) {
  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => [], get: () => undefined, environments: null },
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
    inject: (_deps, callback) => callback(ctx),
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-handover-entry-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const staged = path.join(root, 'staged')
  fs.mkdirSync(staged, { recursive: true })
  fs.cpSync(path.join(REPO, 'plugin', 'dsh-ghost-hive'), path.join(staged, 'plugin'), { recursive: true })
  fs.symlinkSync(DSH_MODULES, path.join(staged, 'node_modules'), 'dir')
  assert.equal(fs.existsSync(path.join(DSH_MODULES, '@deepseek-ai', 'dsh-tools')), true)
  const { apply } = await import(pathToFileURL(path.join(staged, 'plugin', 'index.js')).href)
  const stateDir = path.join(root, 'state')
  if (setup) await setup({ stateDir, stubs, root })
  const { hiveRemote } = apply(ctx, { stateDir })
  await waitForReconciliation(captured.find(tool => tool.name === 'hive_lifecycle'))
  const status = await hiveRemote.schedulingStatus()
  assert.equal((await hiveRemote.changeScheduling('resume', status, true)).phase, 'active')
  const tool = name => captured.find(item => item.name === name)
  const sizes = () => Object.fromEntries(fs.readdirSync(stateDir).filter(file => fs.statSync(path.join(stateDir, file)).isFile()).map(file => [file, fs.statSync(path.join(stateDir, file)).size]))
  return { captured, tool, stateDir, sizes }
}

test('real plugin entry registers hive_handover_issue with valid defineTool schema and fails closed for unknown issue without state writes', async (t) => {
  const { captured, tool, stateDir, sizes } = await boot(t)
  const names = captured.map(item => item.name)
  assert.equal(new Set(names).size, names.length)
  const registered = tool('hive_handover_issue')
  assert.ok(registered, '缺少 hive_handover_issue 入口')
  assert.match(registered.name, /^hive_[a-z0-9_]+$/)
  assert.equal(typeof registered.description, 'string')
  assert.ok(registered.description.includes('执行'))
  assert.equal(typeof registered.execute, 'function')
  assert.equal(typeof registered.parameters, 'object')
  assert.equal(typeof registered.output, 'object')
  const before = sizes()
  await assert.rejects(registered.execute({ reference: 'acme-org/service#999' }, { agent: { id: 'session-manager', session: { id: 'session-manager' } } }))
  assert.deepEqual(sizes(), before, '失败的操作不得写入任何状态文件')
})

test('real plugin entry allows only this ticket repository owner to invoke owner-transfer and keeps user-designated manager-only', async (t) => {
  let workspacePath = null
  const setup = async ({ stateDir, stubs, root }) => {
    workspacePath = path.join(root, 'repo')
    fs.mkdirSync(workspacePath)
    const spaces = openHiveStore(path.join(stateDir, 'spaces.json'))
    const space = spaces.createSpace({ name: 'Alpha', multiRepoMode: false })
    spaces.bindWorkspace({
      spaceId: space.id,
      workspace: { id: 'ws-1', title: 'Alpha', path: workspacePath },
      repoFacts: {
        repoName: 'service',
        devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
        remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      },
    })
    spaces.setManagerSession({ spaceId: space.id, sessionId: 'session-manager' })
    spaces.setOwnerSession({ spaceId: space.id, sessionId: 'session-owner', workspaceId: 'ws-1' })
    const ref = parseIssueReference('acme-org/service#12')
    const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
    intakes.takeOver({
      space: spaces.getSpace(space.id), ref,
      sessionId: 'session-manager', model: 'test/model',
      issue: { url: ref.url, title: 'Urgent repair', body: 'repair', bodyExcerpt: 'repair', bodyTruncated: false, state: 'OPEN', labels: [], updatedAt: '2026-12-25T10:00:00.000Z' },
    })
    const workspace = { id: 'ws-1', title: 'Alpha', path: workspacePath, sessionIds: ['session-manager', 'session-owner', 'session-bystander'] }
    stubs.workspaceRegistry = {
      list: () => [workspace],
      get: id => id === 'ws-1' ? workspace : undefined,
      environments: null,
    }
  }
  const { tool, sizes } = await boot(t, setup)
  const registered = tool('hive_handover_issue')
  const as = (sessionId, extraHeader = {}) => ({ agent: { id: sessionId, session: { id: sessionId, header: { cwd: workspacePath, ...extraHeader } } } })
  const args = { reference: 'acme-org/service#12', kind: 'owner-transfer', toSessionId: 'session-new' }
  const before = sizes()
  // The real entry no longer rejects the registered owner with MAIN_SESSION_MISMATCH:
  // authorization succeeds, then the absent execution ledger is the next failure.
  await assert.rejects(registered.execute(args, as('session-owner')), error => {
    assert.match(error.message, /尚无受管执行登记/)
    return true
  })
  await assert.rejects(registered.execute(args, as('session-bystander')), error => error.code === 'HANDOVER_NOT_REPO_OWNER')
  await assert.rejects(registered.execute(args, as('session-owner', { origin: 'subagent' })), error => error.code === 'MAIN_SESSION_REQUIRED')
  await assert.rejects(registered.execute({ ...args, kind: 'user-designated' }, as('session-owner')), error => error.code === 'MAIN_SESSION_MISMATCH')
  await assert.rejects(registered.execute({ ...args, kind: 'user-designated' }, as('session-manager')), error => /尚无受管执行登记/.test(error.message))
  assert.deepEqual(sizes(), before, '仅授权后的只读核验失败不得写入任何状态文件')
})
