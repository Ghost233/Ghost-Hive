// Real DSH and Hive tools. Only the model and issue registrations are fixtures.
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


const route = `
if (route === '/receive') {
  const lib = process.env.DSH_PROFILE_DIR + '/node_modules/dsh-ghost-hive/lib/'
  const { getHostEntry } = await import(lib + 'host-registry.js')
  const { store, intakeStore, executionStore, hiveRemote } = getHostEntry('dsh-ghost-hive')
  const { action, sessions, wsDir } = await readBody(req)
  const current = await hiveRemote.schedulingStatus()
  if (action === 'seed') {
    const { parseIssueReference } = await import(lib + 'github-issue.js')
    ${bindSpace}
    ${issue}
    const ws = ctx.get('workspaceRegistry').list().find(w => w.sessionIds.includes(sessions.manager))
    const space = bindSpace(store, wsDir, ws?.id ?? 'fixture-ws', 'service-a', sessions.manager)
    for (const number of [10, 11]) {
      const sessionId = sessions[number]
      const ref = parseIssueReference('acme-org/service-a#' + number)
      const intake = intakeStore.takeOver({ space, ref, issue: issue(number, 'fixture-' + number), sessionId: sessions.manager, startRequested: false, claimMainSession: true }).record
      const seat = executionStore.acquireSeat({ space, intake, slot: { status: 'granted', slotId: 'slot-' + number, issueKey: intake.repoKey + '#' + number, spaceId: space.id, resources: [] } })
      executionStore.update(seat.record.id, next => {
        next.sessionId = next.originalSessionId = sessionId
        next.sessions = [{ sessionId, reason: 'initial', replaces: null }]
      })
    }
  }
  json(res, 200, ['seed', 'status'].includes(action) ? current : await hiveRemote.changeScheduling(action, current, true))
  return
}
`

const results = {}
const first = Promise.withResolvers()
async function reply({ allUserTexts, toolMsgs, textOf }) {
  const role = allUserTexts.findLast(t => t.includes('RECEIVE_'))?.match(/RECEIVE_(10|11|bad|duplicate)/)?.[1]
  if (!role) return { content: 'OK' }
  const number = ['bad', 'duplicate'].includes(role) ? '10' : role
  if (toolMsgs.some(m => m.tool_call_id?.startsWith('call_' + role))) {
    results[role] = textOf(toolMsgs.at(-1).content)
    console.log(role, results[role])
    if (role === '10') await first.promise
    return { content: 'DONE-' + role }
  }
  return { toolCalls: [{ id: 'call_' + role + toolMsgs.length, name: 'hive_return_task_result', arguments: { reference: 'acme-org/service-a#' + number, summary: 'completed-' + number, evidence: ['https://example.invalid/' + number], receiptId: 'receipt-' + number } }] }
}
async function run({ bridge, wsDir, waitUntil, temp, pid, nonce }) {
  const sessions = {}
  const post = (route, payload) => bridge(route, 'POST', payload)
  const change = action => post('/receive', { action, sessions, wsDir })
  const observe = () => post('/observe', {})
  const receipts = () => JSON.parse(fs.readFileSync(path.join(temp, 'hive-state/task-return.json'))).receipts
  for (const role of ['manager', '10', '11', 'bad']) sessions[role] = (await post('/create', { cwd: wsDir })).sessionId
  console.log({ pid, sessions })
  await waitUntil('startup check', async () => (await change('status')).checkedAt)
  assert.equal((await change('resume')).phase, 'active')
  assert.equal((await change('pause')).phase, 'disabled')
  await change('seed')
  const records = () => ['intakes', 'executions'].map(key => fs.readFileSync(path.join(temp, 'hive-state', key + '.json'), 'utf8'))
  const before = records()
  for (const role of ['10', '11', 'bad', 'duplicate']) {
    const source = role === 'duplicate' ? '10' : role
    await post('/prompt', { requestId: role + nonce, sessionId: sessions[source], text: 'RECEIVE_' + role })
    await waitUntil(role, async () => {
      const obs = await observe()
      return results[role] && (role === '10' || !obs.rawStates[sessions[source]].running)
    }, 15000)
    if (role === 'bad') assert.match(results.bad, /拒绝回传|UNAUTHORIZED_SESSION/)
    else {
      assert.match(results[role], /待恢复通知，不代表验收通过/)
      assert.ok(results[role].includes(role === '10' ? '1/2' : '2/2'))
    }
    if (role === '11') {
      assert.ok((await observe()).rawStates[sessions['10']].running)
      first.resolve()
    }
  }
  assert.deepEqual(records(), before)
  const saved = receipts()
  assert.equal(Object.keys(saved).length, 2)
  for (const id of ['10', '11']) {
    const item = saved['receipt-' + id]
    assert.equal(item.sourceSessionId, sessions[id])
    assert.equal(item.recipientSessionId, sessions.manager)
    assert.equal(item.pendingNotice, true)
  }
  const inbox = async () => (await observe()).events
    .filter(e => e.sessionId === sessions.manager && e.type === 'agent/inbox/spliced')
    .flatMap(e => e.data.inserted ?? [])
  assert.deepEqual(await inbox(), [])
  assert.equal((await change('status')).phase, 'disabled')
  const resume = async () => {
    assert.equal((await change('reconcile')).phase, 'awaiting-manual-resume')
    assert.equal((await change('resume')).phase, 'active')
  }
  await resume()
  const messages = await inbox()
  assert.equal(messages.length, 3) // Two individual notices and one batch summary.
  const items = messages.map(m => JSON.stringify(m.content).match(/Hive 正式回传. github[.]com[/]acme-org[/]service-a#([0-9]+)/)?.[1]).filter(Boolean)
  assert.deepEqual(items.sort(), ['10', '11'])
  assert.ok(Object.values(receipts()).every(r => !r.pendingNotice))
  assert.equal((await change('pause')).phase, 'disabled')
  await resume()
  assert.deepEqual(await inbox(), messages)
  console.log({ items, inboxCount: messages.length, repeatedResumeNewMessages: 0 })
}
await runChildHostCheck({ scenario: { route, reply, run, prepare() {}, release: first.resolve } })
