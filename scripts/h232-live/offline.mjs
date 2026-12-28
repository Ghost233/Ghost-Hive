// Real DSH and Hive tools. Only the model and issue registrations are fixtures.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { runChildHostCheck } from '../h217-live/child-check.mjs'

function bindSpace(store, root, workspaceId, repoName, manager) {
  const space = store.createSpace({ name: 'PackedAlpha' })
  store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: workspaceId, title: 'Alpha WS', path: root },
    repoFacts: {
      gitRoot: root, repoName,
      remote: { name: 'origin', url: 'https://github.com/acme-org/' + repoName + '.git', host: 'github.com', owner: 'acme-org', repo: repoName },
      devBranch: { name: 'origin/dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
    },
  })
  store.setManagerSession({ spaceId: space.id, sessionId: manager })
  return store.getSpace(space.id)
}

function issue(number, title) {
  return { url: 'https://github.com/acme-org/service-a/issues/' + number, title, state: 'OPEN', labels: [], bodyExcerpt: '', updatedAt: '2026-12-26T00:00:00Z', closedAt: null }
}

const name = 'dsh-ghost-hive'
const gate = Promise.withResolvers()
const next = '0.1.5-h232.0'
let old, runtime, ready = false
function prepare({ env, temp, pluginDir, resources }) {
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

}
const ptc = process.argv.includes('--ptc')
const route = `
if (route === '/createptc') {
  const { cwd } = await readBody(req)
  const { sessionId } = await ctl.create({ cwd, agentPreset: 'ptc' }, deadline(30000))
  json(res, 200, { sessionId })
  return
}
if (route === '/replace' && req.method === 'POST') {
  const manager = ctx.get('pluginManager'), name = 'dsh-ghost-hive'
  if (manager.profile.dir !== process.env.DSH_PROFILE_DIR || process.env.DSH_PROFILE !== 'h217-child83') throw Error('unexpected profile')
  const { operation } = await readBody(req)
  const actions = {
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
}
if (route === '/receive') {
  const lib = process.env.DSH_PROFILE_DIR + '/node_modules/dsh-ghost-hive/lib/'
  const { getHostEntry } = await import(lib + 'host-registry.js')
  const { store, intakeStore, executionStore, hiveRemote } = getHostEntry('dsh-ghost-hive')
  const { action, sessions, wsDir, deliveryId, baseCommit } = await readBody(req)
  const current = await hiveRemote.schedulingStatus()
  if (action === 'seed') {
    const { parseIssueReference } = await import(lib + 'github-issue.js')
    ${bindSpace}
    ${issue}
    const ws = ctx.get('workspaceRegistry').list().find(w => w.sessionIds.includes(sessions.manager))
    const space = bindSpace(store, wsDir, ws?.id ?? 'fixture-ws', 'service-a', sessions.manager)
    const number = 10
    const sessionId = sessions[number]
    const ref = parseIssueReference('acme-org/service-a#' + number)
    const intake = intakeStore.takeOver({ space, ref, issue: issue(number, 'fixture-' + number), sessionId: sessions.manager, startRequested: false, claimMainSession: true }).record
    const seat = executionStore.acquireSeat({ space, intake, slot: { status: 'granted', slotId: 'slot-' + number, issueKey: intake.repoKey + '#' + number, spaceId: space.id, resources: [] } })
    executionStore.update(seat.record.id, next => {
      next.sessionId = next.originalSessionId = sessionId
      next.worktreePath = wsDir
      next.branch = 'offline-task'
      next.baseCommit = baseCommit
      next.seats.at(-1).deliveryId = deliveryId
      next.deliveries.push({ id: deliveryId, sessionId, requestedAt: new Date().toISOString(), status: 'requested' })
      next.sessions = [{ sessionId, reason: 'initial', replaces: null }]
    })
  }
  json(res, 200, ['seed', 'status'].includes(action) ? current : await hiveRemote.changeScheduling(action, current, true))
  return
}
`

const testCommand = 'node --test offline.test.mjs'
const tool = 'hive_return_task_result'
const args = { reference: 'acme-org/service-a#10', summary: 'completed-10', evidence: [], receiptId: 'receipt-10' }
const marker = () => 'HIVE-RESULT ' + JSON.stringify({ tool, args })
async function reply({ allUserTexts, toolMsgs, textOf, wsDir, tokens }) {
  if (allUserTexts.at(-1)?.includes('FOLLOWUP')) return { content: 'Later turn' }
  if (!allUserTexts.some(t => t.includes('OFFLINE_TASK'))) return { content: 'OK' }
  ready = true
  await gate.promise
  if (!ptc) {
    if (!toolMsgs.length) return { toolCalls: [{ id: 'call_read', name: 'read', arguments: { file_path: path.join(wsDir, 'alpha.txt') } }] }
    if (!textOf(toolMsgs[0].content).includes(tokens.alphaFile)) return { content: 'Read failed' }
    if (toolMsgs.length === 1) return { toolCalls: [{ id: 'call_write', name: 'write', arguments: { file_path: path.join(wsDir, 'result.txt'), content: tokens.alphaFile.toUpperCase() } }] }
  }
  const commands = [
    ['test', '[HIVE-TEST] Verify isolated offline output', testCommand],
    ['commit', 'Commit isolated offline output', 'git add result.txt && git commit -m offline'],
    ['head', 'Verify offline candidate', ptc ? 'git log -1 --format=%H' : 'git rev-parse HEAD'],
  ]
  if (ptc) commands.unshift(['prepare', 'Prepare isolated result', 'tr a-z A-Z < alpha.txt | tr -d "\\n" > result.txt'])
  const index = toolMsgs.length - (ptc ? 0 : 2)
  if (index < commands.length) {
    const [step, description, command] = commands[index]
    const bash = { description, command, workdir: wsDir }
    if (!ptc) return { toolCalls: [{ id: 'call_' + step, name: 'bash', arguments: bash }] }
    const code = 'inspect(await tools.bash(' + JSON.stringify(bash) + '))'
    return { toolCalls: [{ id: 'call_' + step, name: 'run_code', arguments: { description, code } }] }
  }
  if (index === commands.length) {
    const sha = textOf(toolMsgs.at(-1).content).trim()
    if (!/^[a-f0-9]{40}$/.test(sha)) return { content: 'Candidate unavailable' }
    args.evidence = ptc ? [sha, 'https://github.com/acme-org/service-a/commit/' + sha, 'result.txt'] : [sha]
    if (!ptc) return { toolCalls: [{ id: 'call_result', name: tool, arguments: args }] }
  }
  return { content: args.summary + '\n' + marker() }
}
async function run({ bridge, wsDir, waitUntil, temp, pid, nonce }) {
  const git = (...args) => execFileSync('git', args, { cwd: wsDir, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: temp } }).trim()
  git('init', '-q', '-b', 'offline-task')
  git('config', 'user.name', 'Offline fixture')
  git('config', 'user.email', 'fixture@localhost')
  fs.writeFileSync(path.join(wsDir, 'offline.test.mjs'), [
    "import assert from 'node:assert/strict'",
    "import { readFileSync } from 'node:fs'",
    "assert.equal(readFileSync('result.txt', 'utf8'), readFileSync('alpha.txt', 'utf8').trim().toUpperCase())",
    "console.log('offline-output-sentinel')",
  ].join('\n'))
  git('add', '.')
  git('commit', '-qm', 'baseline')
  const baseCommit = git('rev-parse', 'HEAD')
  const sessions = {}, deliveryId = 'offline-' + nonce
  const post = (route, payload) => bridge(route, 'POST', payload)
  const change = action => post('/receive', { action, sessions, wsDir, deliveryId, baseCommit })
  const observe = () => post('/observe', {})
  const ledger = path.join(temp, 'hive-state/task-return.json')
  const receipts = () => fs.existsSync(ledger) ? JSON.parse(fs.readFileSync(ledger)).receipts : {}
  for (const role of ['manager', '10']) sessions[role] = (await post(ptc && role === '10' ? '/createptc' : '/create', { cwd: wsDir })).sessionId
  console.log({ pid, sessions })
  await waitUntil('startup check', async () => (await change('status')).checkedAt)

  await change('seed')
  const sessionId = sessions[10]
  const prompt = (requestId, text) => post('/prompt', { requestId, sessionId, text })
  const events = async () => (await observe()).events.filter(e => e.sessionId === sessionId)
  const replace = async operation => {
    const step = await post('/replace', { operation })
    console.log(step)
    assert.equal(step.pid, pid)
    assert.equal(step.application, 'applied')
    assert.equal(step.active.includes(name), operation === 'enable')
    if (['remove', 'install'].includes(operation)) assert.equal(step.exit, 0)
    if (operation === 'remove') assert.equal(step.version, null)
    if (operation === 'enable') assert.equal(step.version, next)
  }
  await prompt(deliveryId, 'OFFLINE_TASK')
  await waitUntil('native model request', () => ready, 15000)
  assert.ok((await events()).some(e => e.data?.source?.rpcId === deliveryId))
  await replace('disable')
  await replace('remove')
  gate.resolve()
  const finished = count => waitUntil('native completion', async () => (await events()).filter(e => e.type === 'turn/end' && e.data.reason.kind === 'completed').length === count, 15000)
  await finished(1)
  const log = await events()
  let call, testOutput
  if (ptc) {
    const starts = log.filter(e => e.type === 'tool/ptc-dispatch-start')
    const results = log.filter(e => e.type === 'tool/ptc-dispatch')
    assert.equal(starts.length, 4)
    assert.deepEqual(results.map(e => e.data.name), ['bash', 'bash', 'bash', 'bash'])
    for (const e of results) assert.equal(e.data.isError, false)
    assert.equal(results[3].data.content[0].text.trim(), args.evidence[0])
    call = starts[1]
    testOutput = results[1].data.content[0].text
  } else {
    const result = id => log.find(e => e.type === 'tool/result' && e.data.message.source.callId === id).data.message
    for (const id of ['call_read', 'call_write', 'call_test', 'call_commit', 'call_head']) assert.equal(result(id).isError, false, id)
    assert.equal(result('call_head').content[0].text.trim(), args.evidence[0])
    assert.deepEqual(log.filter(e => e.type === 'tool/call').map(e => e.data.name), ['read', 'write', 'bash', 'bash', 'bash', tool])
    assert.equal(log.filter(e => e.data?.error?.code === 'UNKNOWN_TOOL').length, 1)
    call = log.find(e => e.type === 'tool/call' && e.data.callId === 'call_test')
    testOutput = result('call_test').content[0].text
  }
  assert.match(args.evidence[0], /^[a-f0-9]{40}$/)
  assert.equal(git('rev-parse', 'HEAD'), args.evidence[0])
  assert.equal(git('rev-parse', 'HEAD^'), baseCommit)
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(git('diff', '--name-only', baseCommit, 'HEAD'), 'result.txt')
  const lastReply = events => events.findLast(e => e.type === 'assistant/message').data.message.content
  assert.ok(JSON.stringify(lastReply(log)).includes(JSON.stringify(marker()).slice(1, -1)))
  await prompt('later-' + nonce, 'FOLLOWUP')
  await finished(2)
  assert.match(JSON.stringify(lastReply(await events())), /Later turn/)
  await replace('install')
  await replace('enable')
  const status = await waitUntil('reload check', async () => {
    const s = await change('status')
    return s.checkedAt && s
  }, 15000)
  assert.equal(status.phase, 'awaiting-manual-resume')
  assert.deepEqual(receipts(), {})
  const lifecycle = JSON.parse(fs.readFileSync(path.join(temp, 'hive-state/lifecycle.json'), 'utf8'))
  const report = lifecycle.reconciliations.at(-1)
  const entry = report.entries.find(e => e.sessionId === sessionId && e.issueKey === 'github.com/acme-org/service-a#10')
  assert.ok(entry, 'Missing offline execution in startup reconciliation')
  assert.match(testOutput, /offline-output-sentinel/)
  assert.doesNotMatch(JSON.stringify(report), /offline-output-sentinel|offline\.test\.mjs|Verify isolated offline output/)
  if (ptc) console.log({ tests: entry.tests, recovery: report.recoveredResults.map(r => r.status) })
  assert.deepEqual(entry.tests, [{
    nativeSeq: call.seq, commandDigest: createHash('sha256').update(testCommand).digest('hex'),
    exitCode: 0, head: null, status: 'unverified',
  }])
  assert.ok(report.unverified.includes(entry.issueKey))
  assert.equal((await change('resume')).phase, 'active')
  const saved = receipts()
  assert.deepEqual(Object.keys(saved), [args.receiptId])
  assert.equal(saved[args.receiptId].summary, args.summary)
  assert.deepEqual(saved[args.receiptId].evidence, args.evidence)
  assert.equal(saved[args.receiptId].sourceSessionId, sessionId)
  assert.equal(saved[args.receiptId].recipientSessionId, sessions.manager)
  const inbox = async () => (await observe()).events
    .filter(e => e.sessionId === sessions.manager && e.type === 'agent/inbox/spliced')
    .flatMap(e => e.data.inserted ?? [])

  const messages = await inbox()
  assert.equal(messages.filter(m => JSON.stringify(m.content).includes('Hive 正式回传')).length, 1)
  await change('pause')
  await change('reconcile')
  assert.equal((await change('resume')).phase, 'active')
  assert.deepEqual(receipts(), saved)
  assert.deepEqual(await inbox(), messages)
  console.log({ runtime, old, next, deliveryId, baseCommit, candidate: args.evidence[0], receipts: 1, repeatedNotices: 0 })
}
await runChildHostCheck({ scenario: { prepare, route, reply, run, release: gate.resolve } })