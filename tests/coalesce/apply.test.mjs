import { resumeManagement } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { registerHooks } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'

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
const { openHiveStore } = await import('../../plugin/dsh-ghost-hive/lib/store.js')
const { openExecutionStore } = await import('../../plugin/dsh-ghost-hive/lib/execution-store.js')
const { openIntakeStore } = await import('../../plugin/dsh-ghost-hive/lib/intake-store.js')
const { getHostEntry } = await import('../../plugin/dsh-ghost-hive/lib/host-registry.js')

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '../../plugin/dsh-ghost-hive')
const OWNER = 'acme-org'
const REPO = 'service'
const REPO_KEY = 'github.com/' + OWNER + '/' + REPO
const tick = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await tick(25)
  }
  throw new Error('waitFor timed out')
}

async function bootRealApply() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-coalesce-apply-'))
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const mainPath = path.join(root, 'main')
  fs.mkdirSync(mainPath, { recursive: true })

  // Seed stores BEFORE apply so the plugin's own store handles load the same facts.
  const preStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = preStore.createSpace({ name: 'Coalesce Apply Space' })
  preStore.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', title: 'main', path: mainPath },
    repoFacts: {
      gitRoot: mainPath, repoName: REPO,
      remote: { name: 'origin', url: 'https://github.com/' + OWNER + '/' + REPO + '.git', host: 'github.com', owner: OWNER, repo: REPO },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  preStore.setOwnerSession({ spaceId: space.id, sessionId: 'session-owner', workspaceId: 'ws-main' })

  const preExec = openExecutionStore(path.join(stateDir, 'executions.json'))
  const preIntake = openIntakeStore(path.join(stateDir, 'intakes.json'))
  for (const [number, sessionId] of [[34, 'session-exec-a'], [35, 'session-exec-b']]) {
    const intake = { repoKey: REPO_KEY, host: 'github.com', owner: OWNER, repo: REPO, number }
    const issueKey = REPO_KEY + '#' + number
    const wt = path.join(root, 'wt-' + number)
    fs.mkdirSync(wt, { recursive: true })
    const { record } = preExec.acquireSeat({ space, intake, slot: { slotId: 'slot-' + number, status: 'granted', spaceId: space.id, issueKey } })
    preExec.update(record.id, next => {
      next.sessionId = sessionId
      next.originalSessionId = sessionId
      next.sessions = [{ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: 'ws-wt-' + number }]
      next.worktreePath = wt
      next.branch = 'issue/' + number
    })
    preIntake.takeOver({
      space, ref: intake, sessionId: 'session-manager', startRequested: true,
      issue: { url: 'https://github.com/' + OWNER + '/' + REPO + '/issues/' + number, title: 'Issue ' + number, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: new Date().toISOString() },
    })
  }

  const workspaceMembers = new Map([
    ['ws-main', new Set(['session-owner', 'session-asker-a', 'session-asker-b', 'session-manager'])],
    ['ws-wt-34', new Set(['session-exec-a'])],
    ['ws-wt-35', new Set(['session-exec-b'])],
  ])
  const workspacePaths = { 'ws-main': mainPath, 'ws-wt-34': path.join(root, 'wt-34'), 'ws-wt-35': path.join(root, 'wt-35') }
  const events = new Map()
  const liveSessions = new Map()
  const agents = new Map()
  for (const id of [...workspaceMembers.values()].flatMap(s => [...s])) {
    events.set(id, [])
    liveSessions.set(id, { id, snapshotEvents: () => events.get(id) })
    agents.set(id, { id, status: id === 'session-owner' ? 'running' : 'idle', inject() {} })
  }

  const prompts = []
  const cancels = []
  const presets = []
  const tools = []
  const registeredCommands = []
  const questionAnswer = { selected: ['确认清除 Hive 数据'] }
  const effects = []
  const listeners = []
  let seq = 100

  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    workspaceRegistry: {
      get(id) { const m = workspaceMembers.get(id); return m ? { id, title: id, path: workspacePaths[id], sessionIds: [...m] } : undefined },
      list() { return [...workspaceMembers.keys()].map(id => ctx.workspaceRegistry.get(id)) },
    },
    sessionController: {
      async prompt(request) { prompts.push(structuredClone(request)); return { accepted: true } },
      async cancel({ sessionId }) { cancels.push(sessionId); return { ok: true } },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) } },
      async list() { return { items: [...events.keys()].map(sessionId => ({ sessionId })) } },
      async state() { return { queue: [], running: true, active: true } },
      async events() { return { records: [], hasMore: false } },
    },
    agents: { get: id => agents.get(id) },
    sessions: { get: id => liveSessions.get(id) },
    permissionPresets: { set(session, preset) { presets.push({ sessionId: session.id, preset }) } },
    tools: { register(def) { tools.push(def) } },
    commands: { register(def) { registeredCommands.push(def) } },
    userQuestions: { async ask(request) { return { answers: [{ id: request.questions[0].id, selected: questionAnswer.selected }] } } },
    llm: {},
    jobs: {},
    subagents: {},
    get(name) { return this[name] },
    on(name, fn) { if (name === 'session/event') listeners.push(fn); return () => {} },
    emit() {},
    effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d); return d },
    reflect: { provide() {} },
    inject(_deps, cb) { cb(ctx) },
  }

  apply(ctx, { stateDir, supervision: { enabled: false }, coalesce: { debounceMs: 60000 } })
  const entry = getHostEntry('dsh-ghost-hive')
  const emit = (sessionId, type, data) => {
    const event = { seq: ++seq, type, data }
    events.get(sessionId).push(event)
    for (const fn of listeners) fn({ id: sessionId }, event)
  }
  const tool = name => tools.find(item => item.name === name)
  await resumeManagement(tool('hive_lifecycle'), 'session-manager', mainPath)
  const dispose = () => {
    for (const fn of effects.splice(0).reverse()) { try { fn() } catch {} }
    try { entry?.coalesce?.dispose?.() } catch {}
    fs.rmSync(root, { recursive: true, force: true })
  }
  return { root, stateDir, space, ctx, entry, prompts, cancels, presets, emit, tool, dispose, registeredCommands, questionAnswer }
}

test('咨询仍在合批队列时，提前出现的答复不得回投', async t => {
  const h = await bootRealApply()
  t.after(() => h.dispose())
  const input = { spaceId: h.space.id, consultId: 'pending-batch', ticket: 'acme-org/service#34', question: '请确认进度' }
  const run = () => h.tool('hive_consult_owner').execute(input, { agent: { id: 'session-asker-a' } })
  await run()
  h.ctx.agents.get('session-owner').status = 'idle'
  await run()
  h.emit('session-owner', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'HIVE-REPLY {"consultId":"pending-batch","answer":"提前答复"}' }] } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.prompts.length, 0)
  assert.equal((await h.entry.hiveRemote.coalesceFlush('session-owner')).deliveredItems, 1)
})

test('排队后负责人离开原工作区，刷新不向旧任投递', async t => {
  const h = await bootRealApply()
  t.after(() => h.dispose())
  const input = { spaceId: h.space.id, consultId: 'owner-left', ticket: 'acme-org/service#34', question: '请确认进度' }
  await h.tool('hive_consult_owner').execute(input, { agent: { id: 'session-asker-a' } })
  h.ctx.workspaceRegistry.get = () => undefined
  await h.entry.hiveRemote.coalesceFlush('session-owner')
  assert.equal(h.prompts.length, 0)
})

test('real apply: interleaved two-ticket normal messages coalesce once for busy owner and replies route back per original request', async t => {
  const h = await bootRealApply()
  t.after(() => h.dispose())
  const consultTool = h.tool('hive_consult_owner')
  const exchangeTool = h.tool('hive_exchange')
  assert.ok(exchangeTool, 'hive_exchange tool registered')
  assert.ok(consultTool, 'hive_consult_owner tool registered')

  const execOf = sessionId => ({ agent: { id: sessionId } })
  const r1 = await consultTool.execute({ spaceId: h.space.id, consultId: 'consult-t34-a', ticket: 'acme-org/service#34', question: '工单34进展问题' }, execOf('session-asker-a'))
  const r2 = await exchangeTool.execute({ spaceId: h.space.id, exchangeId: 'exchange-t35-a', target: 'owner', kind: 'integration', ticket: 'acme-org/service#35', message: '工单35协作请求' }, execOf('session-exec-b'))
  const r3 = await consultTool.execute({ spaceId: h.space.id, consultId: 'consult-t35-a', ticket: 'acme-org/service#35', question: '工单35进展问题' }, execOf('session-asker-b'))
  const r4 = await exchangeTool.execute({ spaceId: h.space.id, exchangeId: 'exchange-t34-a', target: 'owner', kind: 'integration', ticket: 'acme-org/service#34', message: '工单34协作请求' }, execOf('session-exec-a'))
  for (const receipt of [r2, r4]) {
    for (const [key, value] of Object.entries(receipt)) {
      assert.ok(Object.hasOwn(exchangeTool.output.schema.properties, key), `undeclared exchange field ${key}`)
      assert.notEqual(value, null, `absent optional field ${key} must be omitted`)
    }
    assert.deepEqual(JSON.parse(JSON.stringify(receipt)), receipt)
  }
  for (const r of [r1, r2, r3, r4]) {
    assert.equal(r.delivered, false, 'deferred into coalesce buffer instead of individual delivery')
    assert.equal(r.status, 'coalesce-queued')
  }
  assert.equal(h.prompts.length, 0, 'no normal prompt reaches working receiver immediately')

  const flushed = await h.entry.hiveRemote.coalesceFlush('session-owner')
  assert.equal(flushed.deliveredBatches, 1)
  assert.equal(h.prompts.length, 1, 'exactly one consolidated prompt reaches owner session')
  const batch = h.prompts[0]
  assert.equal(batch.sessionId, 'session-owner')
  assert.equal(batch.mode, 'queue')
  const batchText = batch.content[0].text
  for (const id of ['consult-t34-a', 'consult-t35-a', 'exchange-t34-a', 'exchange-t35-a']) assert.ok(batchText.includes(id), 'batch includes ' + id)

  h.emit('session-owner', 'user/message', { content: [{ type: 'text', text: batchText }], source: { kind: 'user', rpcId: batch.requestId } })
  const replyText = [
    'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: 'exchange-t35-a', answer: 'EX35专属答复', verdict: 'accepted' }),
    'HIVE-REPLY ' + JSON.stringify({ consultId: 'consult-t35-a', answer: 'C35专属答复' }),
    'HIVE-REPLY ' + JSON.stringify({ consultId: 'consult-t34-a', answer: 'C34专属答复' }),
    'HIVE-EXCHANGE-REPLY ' + JSON.stringify({ exchangeId: 'exchange-t34-a', answer: 'EX34专属答复', verdict: 'accepted' }),
  ].join('\n')
  h.emit('session-owner', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: replyText }] } })

  await waitFor(() => h.prompts.filter(p => p.sessionId !== 'session-owner').length >= 4)
  await tick(80)
  const replies = h.prompts.filter(p => p.sessionId !== 'session-owner')
  const sentTo = sessionId => replies.filter(p => p.sessionId === sessionId)
  assert.equal(sentTo('session-asker-a').length, 1)
  assert.ok(sentTo('session-asker-a')[0].content[0].text.includes('C34专属答复') && !sentTo('session-asker-a')[0].content[0].text.includes('C35专属答复'))
  assert.equal(sentTo('session-asker-b').length, 1)
  assert.ok(sentTo('session-asker-b')[0].content[0].text.includes('C35专属答复') && !sentTo('session-asker-b')[0].content[0].text.includes('C34专属答复'))
  assert.equal(sentTo('session-exec-a').length, 1)
  assert.equal(sentTo('session-exec-a')[0].requestId, 'hive:exchange-reply:exchange-t34-a')
  assert.ok(sentTo('session-exec-a')[0].content[0].text.includes('EX34专属答复') && !sentTo('session-exec-a')[0].content[0].text.includes('EX35专属答复'))
  assert.equal(sentTo('session-exec-b').length, 1)
  assert.equal(sentTo('session-exec-b')[0].requestId, 'hive:exchange-reply:exchange-t35-a')
  assert.ok(sentTo('session-exec-b')[0].content[0].text.includes('EX35专属答复') && !sentTo('session-exec-b')[0].content[0].text.includes('EX34专属答复'))
})

test('real apply: stopIssue and permission tightening take effect immediately without coalesce delay', async t => {
  const h = await bootRealApply()
  t.after(() => h.dispose())
  const { coalesce, hiveRemote } = h.entry
  assert.ok(coalesce, 'coalesce service exposed on host entry')

  await coalesce.submit({ kind: 'progress', id: 'buf-34', toSessionId: 'session-exec-a', ticket: REPO_KEY + '#34', repoKey: REPO_KEY, spaceId: h.space.id, message: '34 待合并进展' })
  await coalesce.submit({ kind: 'progress', id: 'buf-35', toSessionId: 'session-exec-a', ticket: REPO_KEY + '#35', repoKey: REPO_KEY, spaceId: h.space.id, message: '35 待合并进展' })
  await coalesce.submit({ kind: 'progress', id: 'buf-other-session', toSessionId: 'session-exec-b', ticket: REPO_KEY + '#35', repoKey: REPO_KEY, spaceId: h.space.id, message: '另一会话进展' })

  const cancelled34 = await hiveRemote.coalesceCancelTicket(REPO_KEY, 34)
  assert.ok(cancelled34.cancelled.includes('progress:buf-34'))
  assert.ok(!cancelled34.cancelled.includes('progress:buf-35'))

  await coalesce.submit({ kind: 'progress', id: 'buf-34-again', toSessionId: 'session-exec-a', ticket: REPO_KEY + '#34', repoKey: REPO_KEY, spaceId: h.space.id, message: '34 再缓冲进展' })
  const stopped = await hiveRemote.stopIssue(REPO_KEY, 34, new AbortController().signal)
  assert.equal(stopped.stopped, true, 'native stop path still executes and records stop intent')
  assert.ok(h.cancels.includes('session-exec-a'), 'native sessionController.cancel called for stopped executor')
  await hiveRemote.coalesceFlush('session-exec-a')
  assert.ok(!h.prompts.some(p => p.content[0].text.includes('buf-34-again') || p.content[0].text.includes('34 待合并进展')), 'stopped ticket buffered messages are not delivered')
  assert.ok(h.prompts.some(p => p.content[0].text.includes('35 待合并进展')), 'unrelated ticket messages for same session are not wrongly swallowed')

  const presetCallsBefore = h.presets.length
  const tightened = await coalesce.submit({ kind: 'permission-tighten', toSessionId: 'session-exec-b', preset: 'read-only' })
  assert.equal(tightened.immediate, true)
  assert.equal(h.presets.length, presetCallsBefore + 1)
  assert.deepEqual(h.presets.at(-1), { sessionId: 'session-exec-b', preset: 'read-only' })

  const status = await hiveRemote.coalesceStatus('session-exec-b')
  assert.ok(Array.isArray(status.items))
})

test('package.json files covers nested lib/coalesce files in offline npm pack dry-run', t => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-npm-cache-'))
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }))
  const out = execFileSync('npm', ['pack', '--dry-run', '--offline', '--ignore-scripts', '--json'], {
    cwd: PLUGIN_DIR,
    encoding: 'utf8',
    env: { ...process.env, npm_config_cache: cacheDir, npm_config_offline: 'true' },
  })
  const parsed = JSON.parse(out)
  const pkgResult = Array.isArray(parsed) ? parsed[0] : (parsed.files ? parsed : Object.values(parsed)[0])
  const paths = pkgResult.files.map(file => file.path)
  assert.ok(paths.includes('lib/coalesce/service.js'), 'npm pack must include lib/coalesce/service.js; got ' + JSON.stringify(paths.filter(p => p.startsWith('lib/'))))
})

test('real apply: /hive-clear-data command clears coalesce memory, timers and disk through index wiring', async t => {
  const h = await bootRealApply()
  t.after(() => h.dispose())
  const { coalesce } = h.entry
  const clearCmd = h.registeredCommands.find(cmd => cmd.name === 'hive-clear-data')
  assert.ok(clearCmd, 'apply registers /hive-clear-data command')
  const coalesceFile = path.join(h.stateDir, 'coalesce.json')

  await coalesce.submit({ kind: 'progress', id: 'cmd-clear-1', toSessionId: 'session-owner', spaceId: h.space.id, message: '命令清除前缓冲' })
  assert.ok(coalesce.status('session-owner').items.length > 0)
  assert.ok(fs.existsSync(coalesceFile), 'submit persisted coalesce.json lazily')

  const result = await clearCmd.handler({ rawInput: '', agent: { id: 'agent-1' }, signal: new AbortController().signal })
  assert.equal(result.kind, 'success', result.text)
  assert.equal(coalesce.status('session-owner').items.length, 0)
  assert.deepEqual(JSON.parse(fs.readFileSync(coalesceFile, 'utf8')).items, {})
  await tick(60)
  assert.deepEqual(JSON.parse(fs.readFileSync(coalesceFile, 'utf8')).items, {})
  assert.ok(!h.prompts.some(p => p.content[0].text.includes('命令清除前缓冲')), 'cleared item never delivered by leftover timer')
})
