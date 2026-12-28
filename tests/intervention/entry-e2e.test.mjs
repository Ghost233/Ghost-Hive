import { resumeManagement } from '../resume-management.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'

const execFileAsync = promisify(execFile)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '../../plugin/dsh-ghost-hive')
const REPO_A_KEY = 'github.com/acme/api'
const REF_A = { repoKey: REPO_A_KEY, host: 'github.com', owner: 'acme', repo: 'api', number: 10, key: REPO_A_KEY + '#10' }
const BODY = [
  '## 要构建什么',
  '接口 POST /v1/orders 接收 amount:int 字段。',
  '## 验收标准',
  '- [x] 已完成基础接口定义',
  '- [ ] 完成接口联调',
].join('\n')

// Pack offline and resolve Host peers without changing the checkout.
// so tests exercise the exact packed entry apply(ctx, config) rather than a mocked pipeline.
let packedPromise = null
async function packedEntry() {
  if (!packedPromise) packedPromise = (async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-148-e2e-pack-'))
    const env = { ...process.env, npm_config_cache: path.join(root, 'npm-cache'), npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' }
    await execFileAsync('npm', ['pack', '--pack-destination', root, '--offline'], { cwd: PLUGIN_DIR, env })
    const tgz = fs.readdirSync(root).find(name => name.endsWith('.tgz'))
    assert.ok(tgz, 'npm pack must produce a tarball')
    fs.mkdirSync(path.join(root, 'unpack'), { recursive: true })
    await execFileAsync('tar', ['-xzf', path.join(root, tgz), '-C', path.join(root, 'unpack')])
    const unpackRoot = path.join(root, 'unpack')
    assert.ok(fs.existsSync(path.join(unpackRoot, 'package', 'lib', 'intervention', 'recheck.js')), 'lib/intervention must be packed')
    const hostScope = [
      '/Applications/Ghost DSH Station.app/Contents/Resources/node_modules/@deepseek-ai',
      '/Applications/Ghost DSH Station.app/Contents/Resources/app.asar.unpacked/node_modules/@deepseek-ai',
    ].find(dir => fs.existsSync(path.join(dir, 'dsh-tools')))
    assert.ok(hostScope, 'host @deepseek-ai packages available for real entry loading')
    const { registerHooks } = await import('node:module')
    const parentURL = pathToFileURL(path.join(hostScope, 'dsh-tools/package.json')).href
    registerHooks({ resolve(specifier, context, next) {
      return next(specifier, specifier.startsWith('@deepseek-ai/') ? { ...context, parentURL } : context)
    } })
    const mod = await import(pathToFileURL(path.join(unpackRoot, 'package', 'index.js')).href)
    assert.equal(typeof mod.apply, 'function')
    return { root, apply: mod.apply }
  })()
  return packedPromise
}

after(async () => {
  if (packedPromise) {
    const packed = await packedPromise.catch(() => null)
    if (packed?.root) fs.rmSync(packed.root, { recursive: true, force: true })
  }
})

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, '-c', 'user.name=Tester', '-c', 'user.email=tester@example.com', ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

async function makeGitRepo(dir, branch) {
  fs.mkdirSync(dir, { recursive: true })
  await git(dir, ['init', '-b', 'main'])
  fs.writeFileSync(path.join(dir, 'src.txt'), 'POST /v1/orders amount:int\n')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'base'])
  const base = await git(dir, ['rev-parse', 'HEAD'])
  await git(dir, ['checkout', '-b', branch])
  fs.writeFileSync(path.join(dir, 'api.js'), 'export const amountType = "int"\n')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'order api'])
  const candidate = await git(dir, ['rev-parse', 'HEAD'])
  return { dir, base, candidate }
}

async function seedSpace(store, { name, repoDir, workspaceId, repoName, managerSessionId, ownerSessionId }) {
  const created = store.createSpace({ name, multiRepoMode: false })
  store.bindWorkspace({
    spaceId: created.id,
    workspace: { id: workspaceId, path: repoDir, title: repoName },
    repoFacts: {
      repoName,
      gitRoot: repoDir,
      remote: { name: 'origin', url: `https://github.com/acme/${repoName}.git`, host: 'github.com', owner: 'acme', repo: repoName },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'origin/main', source: 'remote', ref: 'refs/remotes/origin/main', remote: 'origin' },
    },
  })
  store.setManagerSession({ spaceId: created.id, sessionId: managerSessionId })
  if (ownerSessionId) store.setOwnerSession({ spaceId: created.id, sessionId: ownerSessionId, workspaceId })
  return store.getSpace(created.id)
}

function mainAgent(sessionId, cwd) {
  return { id: sessionId, session: { id: sessionId, header: { cwd, origin: 'user' } } }
}

async function setupEntry(t, { issueBody = BODY } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-148-e2e-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const gA = await makeGitRepo(path.join(root, 'repo-api'), 'issue/10-feature')
  const gB = await makeGitRepo(path.join(root, 'repo-other'), 'issue/11-other')

  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const spaceA = await seedSpace(hiveStore, { name: '148 E2E 空间A', repoDir: gA.dir, workspaceId: 'ws-a', repoName: 'api', managerSessionId: 'session-manager', ownerSessionId: 'session-owner-a' })
  const spaceB = await seedSpace(hiveStore, { name: '148 E2E 空间B', repoDir: gB.dir, workspaceId: 'ws-b', repoName: 'other', managerSessionId: 'session-manager-b', ownerSessionId: 'session-owner-b' })

  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const issue = { title: '订单接口 10', body: issueBody, bodyExcerpt: issueBody, bodyTruncated: false, state: 'OPEN', labels: [], updatedAt: '2026-12-26T01:00:00Z', url: 'https://github.com/acme/api/issues/10' }
  intakeStore.takeOver({ space: spaceA, ref: REF_A, issue, sessionId: 'session-manager', startRequested: true, claimMainSession: true })
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const seat = executionStore.acquireSeat({ space: spaceA, intake: intakeStore.getTakeover(REF_A), slot: { slotId: 'slot-1', issueKey: REF_A.key, spaceId: spaceA.id, status: 'granted' } })
  executionStore.update(seat.record.id, record => {
    record.worktreePath = gA.dir
    record.branch = 'issue/10-feature'
    record.baseCommit = gA.base
    record.sessionId = 'session-exec-10'
    record.originalSessionId = 'session-exec-10'
    record.sessions = [{ sessionId: 'session-exec-10', workspaceId: 'ws-a', replaces: null, at: new Date().toISOString(), reason: 'initial' }]
  })

  // Fake offline gh CLI returning fixture JSON for issue view and [] for any api listing.
  const ghDir = path.join(root, 'gh-json')
  fs.mkdirSync(ghDir, { recursive: true })
  fs.writeFileSync(path.join(ghDir, '10.json'), JSON.stringify({ ...issue, number: 10 }))
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  fs.writeFileSync(path.join(binDir, 'gh'), [
    '#!/bin/sh',
    'if [ "$1" = "issue" ] && [ "$2" = "view" ]; then',
    '  cat "$HIVE_148_FAKE_GH_DIR/$3.json"',
    '  exit 0',
    'fi',
    "echo '[]'",
  ].join('\n'), { mode: 0o755 })
  const prevPath = process.env.PATH
  process.env.PATH = binDir + ':' + prevPath
  process.env.HIVE_148_FAKE_GH_DIR = ghDir
  t.after(() => { process.env.PATH = prevPath; delete process.env.HIVE_148_FAKE_GH_DIR })

  const wsSessions = new Map([
    ['ws-a', { id: 'ws-a', path: gA.dir, sessionIds: ['session-manager', 'session-owner-a', 'session-ws-member'] }],
    ['ws-b', { id: 'ws-b', path: gB.dir, sessionIds: ['session-manager-b', 'session-owner-b'] }],
  ])
  const workspaceRegistry = {
    get: id => wsSessions.get(id) ?? undefined,
    list: () => [...wsSessions.values()],
  }
  const promptCalls = []
  const events = new Map()
  let seq = 0
  const sessionController = {
    async prompt(request) {
      promptCalls.push(structuredClone(request))
      const list = events.get(request.sessionId) ?? []
      events.set(request.sessionId, list)
      list.push({ seq: ++seq, type: 'user/message', data: { source: { rpcId: request.requestId }, content: request.content } })
      return { accepted: true }
    },
  }
  const sessions = { get(id) { const list = events.get(id); return list ? { id, snapshotEvents: () => list } : undefined } }

  const { apply } = await packedEntry()
  const captured = new Map()
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.set(def.name, def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry, sessionController, sessions,
    agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {},
    commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop, effect: noop, workspaceRegistry, sessionController, sessions,
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands,
    userQuestions: stubs.userQuestions, inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, { stateDir })
  const tool = name => {
    const found = captured.get(name)
    assert.ok(found, `real apply() must register tool ${name}`)
    return found
  }
  const freshIntake = () => openIntakeStore(path.join(stateDir, 'intakes.json')).getTakeover({ repoKey: REPO_A_KEY, number: 10 })
  await resumeManagement(tool('hive_lifecycle'), 'session-manager', gA.dir)
  return { tool, stateDir, freshIntake, promptCalls, wsSessions, gA, gB, spaceA, spaceB, wsA: wsSessions.get('ws-a') }
}

test('real apply() e2e: hive_recheck_after_intervention runs without skipped and persists (all reference formats)', async t => {
  const f = await setupEntry(t)
  for (const reference of ['acme/api#10', 'github.com/acme/api#10', 'https://github.com/acme/api/issues/10']) {
    const result = await f.tool('hive_recheck_after_intervention').execute({ reference }, { agent: mainAgent('session-manager', f.gA.dir) })
    assert.equal(result.found, true, JSON.stringify(result))
    assert.notEqual(result.skipped, true, `recheck must not be skipped for ${reference}: ` + JSON.stringify(result))
    assert.equal(result.check.issueKey, REF_A.key)
    assert.equal(result.check.repoKey, REPO_A_KEY)
    assert.match(result.summary, /acme\/api#10/)
    assert.doesNotMatch(result.summary, /（\/#10）/)
  }
  assert.ok((f.freshIntake().interventionChecks ?? []).length >= 1, 'intervention check persisted to intakes.json')
})

test('real apply() e2e: hive_check_external_changes runs intervention hook without skipped and persists', async t => {
  const f = await setupEntry(t)
  const result = await f.tool('hive_check_external_changes').execute({ reference: 'acme/api#10' }, { agent: mainAgent('session-manager', f.gA.dir) })
  assert.equal(result.found, true, JSON.stringify(result))
  assert.ok(result.intervention, 'external change check must attach intervention recheck')
  assert.notEqual(result.intervention.skipped, true, 'intervention hook must not be skipped: ' + JSON.stringify(result.intervention))
  assert.equal(result.intervention.check.issueKey, REF_A.key)
  assert.ok((f.freshIntake().interventionChecks ?? []).length >= 1, 'hook recheck persisted')
})

test('real apply() e2e: all four legitimate roles pass hive_recheck_after_intervention', async t => {
  const f = await setupEntry(t)
  const allowed = [
    mainAgent('session-manager', f.gA.dir),
    mainAgent('session-owner-a', f.gA.dir),
    mainAgent('session-exec-10', f.gA.dir),
    mainAgent('session-ws-member', f.gA.dir),
  ]
  for (const agent of allowed) {
    const result = await f.tool('hive_recheck_after_intervention').execute({ reference: 'acme/api#10', note: agent.id }, { agent })
    assert.equal(result.found, true, agent.id)
    assert.notEqual(result.skipped, true, `legitimate caller ${agent.id} must pass: ` + JSON.stringify(result))
  }
})

test('real apply() e2e: cross-space, subagent, unknown and missing agents rejected with zero writes and notifications', async t => {
  const f = await setupEntry(t)
  const intakesFile = path.join(f.stateDir, 'intakes.json')
  const beforeRaw = fs.readFileSync(intakesFile, 'utf8')
  const beforePrompts = f.promptCalls.length
  const bad = [
    mainAgent('session-exec-10', f.gB.dir),
    mainAgent('session-ws-member', ''),
    mainAgent('session-manager-b', f.gB.dir),
    mainAgent('session-owner-b', f.gB.dir),
    { id: 'session-sub', session: { id: 'session-sub', header: { parentSession: 'session-manager', origin: 'subagent', delegationDepth: 1, cwd: f.gA.dir } } },
    mainAgent('session-unknown', f.gA.dir),
    null,
  ]
  for (const agent of bad) {
    await assert.rejects(
      f.tool('hive_recheck_after_intervention').execute({ reference: 'acme/api#10' }, agent ? { agent } : {}),
      error => ['MAIN_SESSION_REQUIRED', 'SPACE_ACCESS_DENIED'].includes(error?.code),
      `must reject caller ${agent?.id ?? 'none'}` + (agent?.id ?? ''),
    )
  }
  assert.equal(fs.readFileSync(intakesFile, 'utf8'), beforeRaw, 'rejected callers must produce zero writes')
  assert.equal(f.promptCalls.length, beforePrompts, 'rejected callers must produce zero notifications')
})
