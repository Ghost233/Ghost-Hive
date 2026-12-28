// Run with node scripts/h232-live/replace.mjs. Real DSH, loopback model and fixture versions.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { runChildHostCheck } from '../h217-live/child-check.mjs'


const name = 'dsh-ghost-hive'
const gate = Promise.withResolvers()
const next = '0.1.5-h232.0'
let old, runtime, ready = false
function prepare({ env, temp, profileDir, pluginDir, resources }) {
  env.PATH = path.join(resources, 'bin') + ':' + env.PATH
  env.npm_config_offline = 'true'
  env.npm_config_ignore_scripts = 'true'
  runtime = JSON.parse(fs.readFileSync(path.join(env.DSH_INSTALL_DIR, 'package.json'))).version
  const candidate = path.join(temp, name)
  fs.cpSync(pluginDir, candidate, { recursive: true })
  const manifest = path.join(candidate, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(manifest))
  old = pkg.version
  assert.notEqual(old, next)
  fs.writeFileSync(manifest, JSON.stringify({ ...pkg, version: next }))
  // Only the disposable old copy delays its read-only response.
  const entry = path.join(profileDir, 'node_modules', name, 'index.js')
  assert.ok(fs.realpathSync(entry).startsWith(fs.realpathSync(temp) + path.sep))
  const source = fs.readFileSync(entry, 'utf8')
  const marker = 'return { spaces: store.listSpaces({ includeArchived: args.includeArchived === true }) }'
  assert.equal(source.split(marker).length, 2)
  fs.writeFileSync(entry, source.replace(marker, `
    fs.appendFileSync(process.env.TMPDIR + '/old-calls', '1')
    if (args.includeArchived) {
      fs.writeFileSync(process.env.TMPDIR + '/started', '1')
      for (let i = 0; i < 1200 && !fs.existsSync(process.env.TMPDIR + '/release'); i++) await new Promise(r => setTimeout(r, 50))
      fs.writeFileSync(process.env.TMPDIR + '/returned', '1')
    }
    ${marker}`))
}

const route = `
if (route === '/replace' && req.method === 'POST') {
  const manager = ctx.get('pluginManager'), name = 'dsh-ghost-hive'
  if (manager.profile.dir !== process.env.DSH_PROFILE_DIR || process.env.DSH_PROFILE !== 'h217-child83') throw Error('unexpected profile')
  const { operation } = await readBody(req)
  const actions = {
    initial: () => ({}),
    disable: () => manager.setBundleEnabled(name, false),
    remove: () => manager.removeBundle(name),
    install: () => manager.installBundle('file:' + process.env.TMPDIR + '/' + name, { enabled: false }),
    enable: () => manager.setBundleEnabled(name, true),
  }
  let result
  try { result = await actions[operation]() } catch (error) { result = { application: 'failed', error } }
  const bundle = (await manager.listBundles()).find(b => b.name === name && b.installed)
  const active = Array.from(ctx.loader.entries()).filter(e => [name, 'auxiliary-model-hive-authorization'].includes(e.options.id) && e.fiber?.uid != null).map(e => e.options.id)
  json(res, 200, { operation, pid: process.pid, active, version: bundle?.version ?? null, enabled: !!bundle?.enabled, application: result.application, code: result.error?.code, exit: result.packageResult?.exitCode, reason: result.restartReason })
  return
}`

async function reply({ allUserTexts, toolMsgs, textOf, wsDir, tokens }) {
  const role = allUserTexts.findLast(t => t.includes('T04_'))?.match(/T04_(\w+)/)?.[1]
  const tool = (name, args) => ({ toolCalls: [{ id: 'call_' + role + toolMsgs.length, name, arguments: args }] })
  if (role === 'ask' && !toolMsgs.length) return tool('ask_user_question', { questions: [{ id: 'check', question: 'Continue fixture?' }] })
  if (role === 'queued') return { content: 'DONE-queued' }
  if (!toolMsgs.length) return tool('hive_list_spaces', { includeArchived: role === 'held' })
  if (!textOf(toolMsgs[0].content).includes('尚无 Hive 项目空间')) return { content: 'Hive read failed' }
  if (role === 'running') {
    ready = true
    await gate.promise
    if (toolMsgs.length === 1) return tool('read', { file_path: path.join(wsDir, 'alpha.txt') })
    if (!textOf(toolMsgs.at(-1).content).includes(tokens.alphaFile)) return { content: 'native read failed' }
  }
  return { content: 'DONE-' + role }
}

async function run({ bridge, wsDir, waitUntil, temp, pid, nonce, eventTexts }) {
  const sessions = {}, steps = []
  const post = (route, payload) => bridge(route, 'POST', payload)
  const start = async role => {
    sessions[role] = role === 'queued' ? sessions.running : (await post('/create', { cwd: wsDir })).sessionId
    await post('/prompt', { requestId: role + nonce, sessionId: sessions[role], text: 'T04_' + role })
  }
  const observe = () => post('/observe', {})
  const row = (obs, role) => obs.summary.find(s => s.sessionId === sessions[role])
  const waiting = obs => obs.rawStates[sessions.ask]?.pendingInput?.includes('question')
  const held = () => fs.existsSync(path.join(temp, 'started')) && !fs.existsSync(path.join(temp, 'returned'))
  for (const role of ['ask', 'running', 'held']) await start(role)
  await waitUntil('previous Hive result and held call', () => ready && held(), 15000)
  await start('queued')
  await waitUntil('native question and queued work', async () => {
    const obs = await observe()
    return waiting(obs) && row(obs, 'running').workCount === 1
  }, 10000)
  for (const operation of ['initial', 'disable', 'remove', 'install', 'enable']) {
    const step = await post('/replace', { operation })
    steps.push(step)
    if (operation !== 'initial' && step.application !== 'applied') console.error(JSON.stringify(steps))
    assert.equal(step.pid, pid)
    if (operation !== 'initial') assert.equal(step.application, 'applied')
    assert.deepEqual(step.active.sort(), ['initial', 'enable'].includes(operation) ? ['auxiliary-model-hive-authorization', name] : [])
    if (['remove', 'install'].includes(operation)) assert.equal(step.exit, 0)
    const obs = await observe()
    step.inFlight = { held: held() && row(obs, 'held').running, waiting: waiting(obs), running: row(obs, 'running').running, queued: row(obs, 'running').workCount }
    assert.deepEqual(step.inFlight, { held: true, waiting: true, running: true, queued: 1 })
  }
  fs.writeFileSync(path.join(temp, 'release'), '1')
  gate.resolve()
  await start('fresh')
  const final = await waitUntil('native results', async () => {
    const obs = await observe()
    const done = ['held', 'running', 'queued', 'fresh'].every(role => {
      const replies = obs.events.filter(e => e.sessionId === sessions[role] && e.type === 'assistant/message')
      return row(obs, role).turnCompleted && eventTexts(replies).includes('DONE-' + role)
    })
    return done && waiting(obs) && obs
  }, 15000)
  assert.equal(fs.readFileSync(path.join(temp, 'old-calls'), 'utf8'), '11')
  const turns = {}
  for (const role of ['held', 'running', 'fresh']) {
    const events = final.events.filter(e => e.sessionId === sessions[role])
    turns[role] = events.filter(e => e.type === 'turn/end').map(e => ({ seq: e.seq, outcome: e.data.reason.kind }))
    assert.deepEqual(turns[role].map(t => t.outcome), role === 'running' ? ['completed', 'completed'] : ['completed'])
  }
  assert.ok(row(final, 'running').calls.includes('read'))
  return { runtime, turns, mock: 'loopback model, fixture version and delayed old read', sessions, steps, old, next }
}

const result = await runChildHostCheck({ scenario: { prepare, route, reply, run, release: gate.resolve } })
assert.deepEqual(result.steps.map(s => s.version), [result.old, result.old, null, result.next, result.next])
assert.deepEqual(result.steps.map(s => s.enabled), [true, false, false, false, true])
console.log(JSON.stringify(result, null, 2))
