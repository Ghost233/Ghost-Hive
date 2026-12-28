import { waitForReconciliation } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

const execFileAsync = promisify(execFile)
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PLUGIN_DIR = path.join(REPO_ROOT, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const HOST = 'github.com'
const OWNER = 'acme-org'
const REPO = 'service'
const REPO_KEY = HOST + '/' + OWNER + '/' + REPO

function readRemoteMethodHeaders(source) {
  const methods = []
  const classStart = source.indexOf('class HiveRemoteService')
  const classEnd = source.indexOf('export function registerHiveRemote')
  source = source.slice(classStart, classEnd > classStart ? classEnd : undefined)
  const re = /^  (?:async\s+)?(?!constructor\b|if\b|for\b|while\b|switch\b|catch\b)([a-zA-Z_$][\w$]*)\s*\(/gm
  let match
  while ((match = re.exec(source)) !== null) {
    const openIdx = source.indexOf('(', match.index)
    let depth = 0
    let closeIdx = -1
    for (let i = openIdx; i < source.length; i++) {
      if (source[i] === '(') depth += 1
      else if (source[i] === ')') { depth -= 1; if (depth === 0) { closeIdx = i; break } }
    }
    if (closeIdx === -1) continue
    methods.push({ name: match[1], params: source.slice(openIdx + 1, closeIdx) })
  }
  return methods
}

function hasTopLevelDefault(params) {
  let depth = 0
  let quote = null
  for (let i = 0; i < params.length; i++) {
    const ch = params[i]
    if (quote) { if (ch === quote && params[i - 1] !== '\\') quote = null; continue }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '{' || ch === '[' || ch === '(') { depth += 1; continue }
    if (ch === '}' || ch === ']' || ch === ')') { depth -= 1; continue }
    if (ch === '=' && depth === 0) return true
  }
  return false
}

test('Remote methods carry no default parameters and collaboration helpers add no Remote', () => {
  const serviceSource = fs.readFileSync(path.join(PLUGIN_DIR, 'lib/service.js'), 'utf8')
  const methods = readRemoteMethodHeaders(serviceSource)
  assert.ok(methods.length > 20, 'expected HiveRemoteService methods to be inspected')
  for (const m of methods) assert.equal(hasTopLevelDefault(m.params), false, 'Remote method ' + m.name + ' must not have default parameters')
  const exchangeNames = ['hive_exchange_by_ticket', 'hive_ticket_exchange', 'hive_consult_by_ticket']
  const registeredTools = fs.readFileSync(path.join(PLUGIN_DIR, 'index.js'), 'utf8')
  for (const name of exchangeNames) assert.equal(registeredTools.includes(name), false)
})

test('offline npm pack includes nested lib/collaboration modules and unpacked real apply() exchanges by full ticket ref with owner fallback and lifecycle gate', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-170-pack-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const packDir = path.join(root, 'pack')
  const unpackDir = path.join(root, 'unpack')
  fs.mkdirSync(packDir, { recursive: true })
  fs.mkdirSync(unpackDir, { recursive: true })

  const { stdout } = await execFileAsync('npm', ['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', packDir, PLUGIN_DIR], {
    cwd: root,
    env: { ...process.env, npm_config_cache: path.join(root, 'npm-cache') },
    maxBuffer: 16 * 1024 * 1024,
  })
  const packedInfo = JSON.parse(stdout)
  const entry = Array.isArray(packedInfo) ? packedInfo[0] : Object.values(packedInfo)[0]
  assert.ok(entry?.filename, 'npm pack returned tarball metadata')
  assert.ok((entry.files ?? []).some(file => file.path === 'lib/collaboration/ticket-exchange.js'), 'nested lib/collaboration/*.js must be inside npm pack files')
  const tarball = path.join(packDir, entry.filename)
  await execFileAsync('tar', ['-xzf', tarball, '-C', unpackDir])
  const unpacked = path.join(unpackDir, 'package')

  const { parseTicketReference, classifyTicketState, isActiveTicketExecution } = await import(pathToFileURL(path.join(unpacked, 'lib/collaboration/ticket-exchange.js')).href)
  assert.equal(typeof parseTicketReference, 'function')
  assert.equal(parseTicketReference(HOST + '/' + OWNER + '/' + REPO + '#41')?.number, 41)
  assert.equal(parseTicketReference('https://github.com/' + OWNER + '/' + REPO + '/issues/42')?.text, OWNER + '/' + REPO + '#42')
  assert.equal(parseTicketReference('owner/repo#3')?.text, 'owner/repo#3')
  assert.equal(parseTicketReference('not-a-ticket'), null)
  assert.equal(classifyTicketState([], null), 'not-started')
  assert.equal(classifyTicketState([], { startIntent: { requested: true } }), 'waiting-resource')
  assert.equal(classifyTicketState([{ status: 'settled', sessionId: 's1', seats: [{ status: 'released', releaseReason: 'settled:latest-root-turn-ended' }] }], null), 'completed')
  assert.equal(isActiveTicketExecution({ status: 'active', sessionId: 's1', worktreePath: '/tmp/wt', seats: [{ status: 'held' }] }), true)

  // Link peer dependencies for the isolated unpacked package (offline module resolution only).
  for (const dep of ['dsh-tools', 'dsh-home-paths', 'dsh-typert-protocol']) {
    const linkPath = path.join(unpacked, 'node_modules/@deepseek-ai', dep)
    fs.mkdirSync(path.dirname(linkPath), { recursive: true })
    fs.symlinkSync(path.join(RESOURCES, 'node_modules/@deepseek-ai', dep), linkPath)
  }

  const { openHiveStore } = await import(pathToFileURL(path.join(unpacked, 'lib/store.js')).href)
  const { openExecutionStore } = await import(pathToFileURL(path.join(unpacked, 'lib/execution-store.js')).href)
  const stateDir = path.join(root, 'state')
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = store.createSpace({ name: 'Packed Space' })
  const mainPath = path.join(root, 'main')
  const wt34 = path.join(root, 'wt-34')
  const wt35 = path.join(root, 'wt-35')
  for (const dir of [mainPath, wt34, wt35]) fs.mkdirSync(dir, { recursive: true })
  store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', title: REPO, path: mainPath },
    repoFacts: {
      gitRoot: mainPath, repoName: REPO,
      remote: { name: 'origin', url: 'https://github.com/' + OWNER + '/' + REPO + '.git', host: HOST, owner: OWNER, repo: REPO },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      account: { status: 'verified', login: 'alice', host: HOST },
    },
  })
  store.setOwnerSession({ spaceId: space.id, sessionId: 'session-owner', workspaceId: 'ws-main' })
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  for (const [number, sessionId, dir] of [[34, 'session-exec-a', wt34], [35, 'session-exec-b', wt35]]) {
    const issueKey = REPO_KEY + '#' + number
    const { record } = executionStore.acquireSeat({ space, intake: { repoKey: REPO_KEY, host: HOST, owner: OWNER, repo: REPO, number }, slot: { slotId: 'slot-' + number, status: 'granted', spaceId: space.id, issueKey } })
    executionStore.update(record.id, next => {
      next.sessionId = sessionId
      next.originalSessionId = sessionId
      next.sessions = [{ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: 'ws-wt-' + number }]
      next.worktreePath = dir
      next.status = 'active'
    })
  }

  const paths = { 'ws-main': mainPath, 'ws-wt-34': wt34, 'ws-wt-35': wt35 }
  const members = { 'ws-main': ['session-owner'], 'ws-wt-34': ['session-exec-a'], 'ws-wt-35': ['session-exec-b'] }
  const events = new Map([['session-owner', []], ['session-exec-a', []], ['session-exec-b', []]])
  const prompts = []
  const registeredTools = []
  const noop = () => {}
  const ctx = {
    get(name) {
      if (name === 'tools') return { register: def => registeredTools.push(def) }
      if (name === 'logger') return { info: noop, warn: noop, error: noop, debug: noop }
      if (name === 'workspaceRegistry') return { list: () => Object.keys(paths).map(id => ({ id, title: id, path: paths[id], sessionIds: members[id] ?? [] })), get: id => paths[id] ? { id, title: id, path: paths[id], sessionIds: members[id] ?? [] } : undefined }
      if (name === 'sessionController') return {
        async prompt(request) {
          prompts.push(structuredClone(request))
          events.get(request.sessionId)?.push({ seq: events.get(request.sessionId).length + 1, type: 'user/message', data: { source: { rpcId: request.requestId } } })
          return { accepted: true }
        },
        async create() { throw new Error('packed apply test must not create sessions unexpectedly') },
      }
      if (name === 'sessions') return { get: id => events.has(id) ? { snapshotEvents: () => events.get(id) } : undefined }
      if (name === 'agents') return { get: () => undefined }
      if (name === 'permissionPresets') return { set: noop }
      if (name === 'commands') return { register: noop }
      return undefined
    },
    on: noop,
    emit: noop,
    effect: noop,
    reflect: { provide: noop },
    inject: (_deps, cb) => cb(ctx),
  }
  for (const name of ['tools', 'workspaceRegistry', 'sessionController', 'sessions', 'agents', 'permissionPresets', 'commands', 'logger']) ctx[name] = ctx.get(name)
  ctx.userQuestions = { register: noop }

  const mod = await import(pathToFileURL(path.join(unpacked, 'index.js')).href)
  const { hiveRemote } = mod.apply(ctx, { stateDir })
  await waitForReconciliation(registeredTools.find(tool => tool.name === 'hive_lifecycle'))
  const status = await hiveRemote.schedulingStatus()
  assert.equal((await hiveRemote.changeScheduling('resume', status, true)).phase, 'active')
  const exchangeTool = registeredTools.find(tool => tool.name === 'hive_exchange')
  assert.ok(exchangeTool, 'hive_exchange registered through real apply()')
  assert.equal(typeof exchangeTool.execute, 'function')
  const exec = { agent: { id: 'session-exec-a' }, signal: { throwIfAborted: noop } }

  const activeRes = await exchangeTool.execute({ spaceId: space.id, target: HOST + '/' + OWNER + '/' + REPO + '#35', message: '解包后按完整引用联调', kind: 'integration' }, exec)
  assert.equal(activeRes.targetSessionId, 'session-exec-b')
  assert.equal(activeRes.targetKind, 'executor')
  assert.equal(activeRes.delivered, true)

  const fallbackRes = await exchangeTool.execute({ spaceId: space.id, target: OWNER + '/' + REPO + '#77', message: '解包后未开工转询负责人' }, exec)
  assert.equal(fallbackRes.targetKind, 'owner')
  assert.equal(fallbackRes.targetSessionId, 'session-owner')
  assert.equal(fallbackRes.fallbackReason, 'not-started')
  assert.ok(prompts.some(p => p.sessionId === 'session-owner'))

  const { openLifecycleGate } = await import(pathToFileURL(path.join(unpacked, 'lib/lifecycle-gate.js')).href)
  openLifecycleGate(path.join(stateDir, 'lifecycle.json')).beginDisable({ reason: 'packed lifecycle gate test' })
  await assert.rejects(
    exchangeTool.execute({ spaceId: space.id, target: OWNER + '/' + REPO + '#35', message: 'paused 应拒绝' }, exec),
    /SPACE_INACTIVE|暂停|active/,
  )
})