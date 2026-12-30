import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { createStartHost } from './host-fixture.mjs'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { executeTakeover, managerOrderPassed } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { verifyStartSource } from '../../plugin/dsh-ghost-hive/lib/start/source.js'
import { classifyStandaloneTakeover, directBusinessRepo } from '../../plugin/dsh-ghost-hive/lib/standalone/model.js'

const ordered = '让 Hive 对应仓库负责人按顺序接管并开工 acme/repo#24 和 acme/go#531。'
async function fixture(t, text = ordered) {
  const reviewStore = { getLatestByIssue: () => h.review }
  const h = createStartHost(t, { reviewStore })
  const { space, registry, controller } = h
  const coord = path.join(h.root, 'coord')
  const go = path.join(h.root, 'go')
  fs.mkdirSync(coord)
  execFileSync('git', ['clone', '--quiet', h.repoPath, go])
  execFileSync('git', ['-C', go, 'remote', 'set-url', 'origin', 'https://github.com/acme/go.git'])
  execFileSync('git', ['-C', h.repoPath, 'remote', 'add', 'origin', space.repo.remote.url])
  const primary = await registry.create(coord, 'coord')
  await primary.attachSession('session-user')
  const business = await registry.create(h.repoPath, 'repo')
  const second = await registry.create(go, 'go')
  space.repo.workspaceId = business.id
  space.multiRepoMode = true
  space.managerSessionId = 'session-user'
  space.coordinationRepo = { workspaceId: primary.id, workspacePath: coord, remote: { host: 'github.com', owner: 'acme', repo: 'coord' } }
  space.businessRepos = [space.repo, { ...space.repo, workspacePath: go, workspaceId: second.id, owner: { id: 'owner-2' }, remote: { host: 'github.com', owner: 'acme', repo: 'go', url: 'https://github.com/acme/go.git' } }]
  const file = path.join(h.stateDir, 'intakes.json')
  const intakeStore = openIntakeStore(file)
  Object.assign(h.intakeStore, intakeStore)
  h.setSource(text)
  const events = controller.sessions.get('session-user').events
  const agent = { session: { id: 'session-user', header: { cwd: coord }, readEvents: async () => events } }
  const args = { listSpaces: () => [space], workspaceRegistry: registry, agent, intakeStore, reference: 'acme/repo#24',
    readIssue: async ({ ref }) => ({ ...ref, state: 'OPEN', labels: [], title: 'Issue ' + ref.number, bodyExcerpt: 'fix', updatedAt: new Date().toISOString() }) }
  return { h, args, events, file }
}

test('manager interprets ordinary wording once and replays the exact message even after a briefing', async t => {
  const { args, events, h } = await fixture(t, 'acme/repo#24 这块弄一下吧')
  const user = events.find(e => e.type === 'user/message' && e.data.source.kind === 'user')
  events.splice(events.indexOf(user), 0, { ...user, data: { ...user.data, content: [{ type: 'text', text: '前文' }] } })
  user.seq++
  events.at(-1).seq++
  let calls = 0
  const { record } = await executeTakeover({ ...args, interpret: async () => { calls++; return { decision: 'allow', startRequested: true, ordered: false } } })
  assert.equal((await h.authorization.evaluate(record)).effect, 'allow')
  assert.equal(calls, 1)
  events.splice(-1, 0, { ...user, seq: ++events.at(-1).seq - 1, data: { ...user.data, content: [{ type: 'text', text: '先别开工' }] } })
  assert.equal((await h.authorization.evaluate(record)).reason, 'source-revoked')
})

test('one word accepts only the previous proposal, never a target supplied by the tool', async t => {
  const { args, events, h } = await fixture(t, '行')
  const interpret = async ({ evidence }) => {
    assert.match(evidence.proposal, /acme\/repo#24/)
    assert.equal(evidence.text, '行')
    return { decision: 'allow', startRequested: true, ordered: false }
  }
  await assert.rejects(executeTakeover({ ...args, interpret }), /未接管/)
  for (const event of events) event.seq += 5
  events.unshift({ type: 'turn/start', seq: 0 },
    { type: 'user/message', seq: 1, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '有什么安排' }] } },
    { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: '现在着手解决 acme/repo#24，可以吗？' }] } } },
    { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } })
  await assert.rejects(executeTakeover({ ...args, reference: 'acme/go#531', interpret }), /首单/)
  const { record } = await executeTakeover({ ...args, interpret })
  assert.equal((await h.authorization.evaluate(record)).effect, 'allow')
})

test('semantic reply distinguishes registration, parallel work, refusal and malformed output', async t => {
  const { args } = await fixture(t, 'acme/repo#24 和 acme/go#531 这两件一起弄吧')
  const { createDiscoverTakeoverModelAuthorizer } = await import('../../plugin/dsh-ghost-hive/lib/authorization/discover-takeover-policy.js')
  let reply
  const interpret = createDiscoverTakeoverModelAuthorizer({ interpretInstruction: true,
    getSelection: () => ({ provider: 'mock', model: 'test' }),
    llm: { async *stream() { yield { type: 'text-delta', text: JSON.stringify(reply) } } },
  })
  const take = () => executeTakeover({ ...args, interpret })
  for (reply of [{ decision: 'deny' }, { decision: 'allow' }, { decision: 'uncertain' }]) {
    await assert.rejects(take(), /未接管/)
    assert.equal(args.intakeStore.listTakeovers().length, 0)
  }
  reply = { decision: 'allow', startRequested: true, ordered: false }
  const result = await take()
  assert.equal(result.batch[1].record.queue.after, undefined)
  assert.ok(result.batch.every(item => item.record.startIntent.requested))
})

test('a direct manager start satisfies manual confirmation only for the bound user turn', async t => {
  const { h, args } = await fixture(t, '接管 acme/repo#24 并开工。')
  await executeTakeover(args)
  const [record] = args.intakeStore.listTakeovers()
  const decision = await h.authorization.evaluate(record)
  assert.equal(decision.effect, 'allow', decision.reason)
  assert.equal(decision.mode, 'manual')
  assert.equal(decision.reason, 'verified-user-turn')
  assert.equal(decision.evidence.source.reason, 'verified-user-turn')
  const refusal = await h.runCommand('/hive-start-auth reject ' + decision.target.issueKey)
  assert.equal(refusal.kind, 'success', refusal.text)
  assert.equal((await h.authorization.recheck(record)).reason, 'user-rejected')
})

test('default policy starts ordered manager work once per issue without another confirmation', async t => {
  const { h, args, file, events } = await fixture(t)
  const git = (...args) => execFileSync('git', ['-C', h.repoPath, ...args], { encoding: 'utf8' }).trim()
  fs.writeFileSync(path.join(h.repoPath, '.gitignore'), 'dist/\n')
  git('commit', '-m', 'fixture without Hive rules', '--', '.gitignore')
  const before = git('rev-parse', 'HEAD')
  const original = args.readIssue
  args.readIssue = async input => ({ ...await original(input), related: { explicit: [],
    plain: input.ref.number === 24 ? [{ key: 'github.com/acme/go#531', repoKey: 'github.com/acme/go', number: 531 }] : [] } })
  const result = await executeTakeover(args)
  assert.equal(result.batch?.length, 2, result.stopped)
  const [first, next] = openIntakeStore(file).listTakeovers()
  assert.equal(first.queue.ready, true)
  assert.equal(next.queue.ready, false)
  assert.equal(next.queue.after, 'github.com/acme/repo#24')
  const proof = await verifyStartSource(next, { readEvents: async () => events })
  assert.equal(proof.ok, true, proof.reason)
  assert.deepEqual((await h.capacityService.tick()).granted, [], 'registration without an owner receipt cannot dispatch')
  for (const record of [first, next]) {
    const { ownerId } = record.standalone
    const ownerSessionId = 'session-' + ownerId
    h.space.businessRepos.find(repo => repo.workspaceId === record.standalone.workspaceId).owner.sessionId = ownerSessionId
    h.registry.get(record.standalone.workspaceId).sessionIds.push(ownerSessionId)
    args.intakeStore.bindStandaloneOwner({ ref: record, ownerId, ownerSessionId })
    args.intakeStore.recordStandaloneOwnerHandoff({ ref: record, receipt: { ownerId, sessionId: ownerSessionId, deliveryId: 'handoff-' + record.id, outcome: 'accepted', detail: null, attempts: 1 } })
  }
  assert.equal(git('rev-parse', 'HEAD'), before)
  const tick = await h.capacityService.tick()
  assert.equal(git('rev-parse', 'HEAD^'), before)
  assert.equal(git('show', 'HEAD:.gitignore'), 'dist/\n/.worktree/')
  assert.deepEqual(tick.granted, ['github.com/acme/repo#24'], JSON.stringify(tick.skipped))
  assert.equal(h.controller.calls.prompted.length, 1, JSON.stringify({ tick, e: h.executionStore.getByIssue(first.repoKey, 24) }).slice(0, 1300))
  assert.ok(fs.existsSync(h.executionStore.getByIssue(first.repoKey, 24).worktreePath))
  assert.ok(!h.executionStore.getByIssue(next.repoKey, 531))
  assert.equal((await h.runCommand('/hive-start-auth reject ' + first.repoKey + '#24')).kind, 'error')
  const execution = { id: 'exec', spaceId: first.spaceId, deliveries: [{ id: 'initial', status: 'observed', endKind: 'completed', endSeq: 7 }] }
  const review = { executionId: execution.id, status: 'fix-requested' }
  const passed = item => managerOrderPassed(item, { intakeStore: args.intakeStore, executionStore: { getByIssue: () => execution }, reviewStore: { getLatestByIssue: () => review } })
  for (const [state, kind, expected] of [['fix-requested', 'completed', false], ['passed', 'aborted', false], ['passed', 'completed', true]]) {
    review.status = state; execution.deliveries[0].endKind = kind
    args.intakeStore.refreshManagerOrder(passed)
    assert.equal(openIntakeStore(file).listTakeovers()[1].queue.ready, expected)
  }
  const real = h.executionStore.getByIssue(first.repoKey, 24)
  h.review = { executionId: real.id, status: 'passed' }
  const secondTick = await h.capacityService.tick()
  // A completion-driven refill can already own the seat before tick() returns.
  const deadline = Date.now() + 5000
  while (h.executionStore.getByIssue(next.repoKey, 531)?.deliveries?.at(-1)?.status !== 'observed' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(h.controller.calls.prompted.length, 2, JSON.stringify(secondTick.results))
  assert.ok(fs.existsSync(h.executionStore.getByIssue(next.repoKey, 531).worktreePath))
})

test('explicit manager re-take reverses cancelled order and opens a fresh executor after the old preparation failed', async t => {
  const { h, args, events } = await fixture(t)
  args.executionStore = h.executionStore
  const { intakeStore } = args
  const firstBatch = await executeTakeover(args)
  const [first, second] = firstBatch.batch.map(a => a.record)
  const issueKey = first.repoKey + '#24'
  const old = h.executionStore.acquireSeat({ space: h.space, intake: first, slot: { slotId: 'old', status: 'granted', issueKey, spaceId: h.space.id, resources: [] } }).record
  h.executionStore.releaseSeat(old.id, { reason: 'preparation-failed', evidence: { code: 'OLD' } })
  for (const r of [first, second]) intakeStore.cancelIssue({ spaceId: r.spaceId, repoKey: r.repoKey, number: r.number, intakeId: r.id, reason: 'cancel', closeGitHub: false })
  assert.deepEqual((await h.capacityService.tick()).granted, [])
  const text = '按顺序接管并开工 acme/go#531 和 acme/repo#24'
  const seq = events.at(-1).seq + 1
  events.push({ type: 'turn/start', seq, data: { turn: 2 } }, { type: 'user/message', seq: seq + 1, time: Date.now() + 1,
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  const result = await executeTakeover({ ...args, reference: 'acme/go#531' })
  assert.equal(result.batch?.length, 2, result.stopped)
  events.push({ type: 'turn/end', seq: seq + 2, data: { turn: 2, reason: { kind: 'completed' } } })
  const [go, edge] = result.batch.map(a => a.record)
  assert.equal(go.queue.after, undefined)
  assert.equal(go.queue.ready, true)
  assert.equal(edge.queue.after, go.repoKey + '#531')
  assert.equal(edge.queue.ready, false)
  assert.equal(h.executionStore.listArchived()[0].record.id, old.id)
  for (const r of [go, edge]) {
    assert.equal((await verifyStartSource(r, { readEvents: async () => events })).ok, true)
    const { ownerId } = r.standalone
    const sessionId = 'session-' + ownerId
    h.space.businessRepos.find(repo => repo.workspaceId === r.standalone.workspaceId).owner.sessionId = sessionId
    h.registry.get(r.standalone.workspaceId).sessionIds.push(sessionId)
    intakeStore.bindStandaloneOwner({ ref: r, ownerId, ownerSessionId: sessionId })
    intakeStore.recordStandaloneOwnerHandoff({ ref: r, receipt: { ownerId, sessionId, deliveryId: 'handoff-' + r.id, outcome: 'accepted', detail: null, attempts: 1 } })
  }
  const tick = await h.capacityService.tick()
  assert.deepEqual(tick.granted, [go.repoKey + '#531'], JSON.stringify(tick.skipped))
  const fresh = h.executionStore.getByIssue(go.repoKey, 531)
  assert.ok(fresh.sessionId)
  assert.equal(h.controller.calls.prompted.length, 1)
  h.review = { executionId: fresh.id, status: 'passed' }
  await h.capacityService.tick()
  const until = Date.now() + 5000
  while (h.controller.calls.prompted.length < 2 && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25))
  const renewed = h.executionStore.getByIssue(first.repoKey, 24)
  assert.ok(renewed?.sessionId)
  assert.notEqual(renewed.id, old.id)
  assert.equal(h.controller.calls.prompted.length, 2)
  const finishBy = Date.now() + 5000
  while (h.executionStore.getByIssue(go.repoKey, 531).seats.at(-1).status === 'held' && Date.now() < finishBy) {
    await h.capacityService.tick()
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  intakeStore.cancelIssue({ spaceId: go.spaceId, repoKey: go.repoKey, number: go.number, intakeId: go.id, reason: 'again', closeGitHub: false })
  events.push({ type: 'turn/start', seq: seq + 3, data: { turn: 3 } }, { type: 'user/message', seq: seq + 4, time: Date.now() + 1,
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接管 acme/go#531 并开工' }] } })
  const latest = await executeTakeover({ ...args, reference: 'acme/go#531' })
  events.push({ type: 'turn/end', seq: seq + 5, data: { turn: 3, reason: { kind: 'completed' } } })
  const { ownerId, ownerSessionId } = latest.record.standalone
  assert.equal(latest.record.standalone.ownerHandoff, undefined)
  intakeStore.recordStandaloneOwnerHandoff({ ref: latest.record, receipt: { ownerId, sessionId: ownerSessionId, deliveryId: 'handoff-' + latest.record.id, outcome: 'accepted', detail: null, attempts: 1 } })
  const next = await h.capacityService.tick()
  const active = h.executionStore.getByIssue(go.repoKey, 531)
  assert.ok(active?.sessionId, JSON.stringify([next.skipped, next.results]).slice(0, 900))
  assert.notEqual(active.sessionId, fresh.sessionId)
  assert.equal(h.controller.calls.prompted.length, 3)
  assert.equal(h.executionStore.listArchived()[1].record.sessionId, fresh.sessionId)
})

test('manager plan confirmation uses the previous completed visible plan and refuses a changed target', async t => {
  const { args, events } = await fixture(t, '同意，开始接管')
  await assert.rejects(executeTakeover(args), /接管/)
  for (const event of events) event.seq += 5
  events.unshift({ type: 'turn/start', seq: 0 },
    { type: 'user/message', seq: 1, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '先制定计划' }] } },
    { type: 'tool/ptc-dispatch', seq: 2, data: { name: 'hive_plan_iteration', isError: false, arguments: { spaceId: 'space-1', references: ['acme/repo#24','acme/go#531'] } } },
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: '按顺序接管 acme/repo#24 和 acme/go#531 并开工' }] } } },
    { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } })
  const proposal = events.find(e => e.type === 'assistant/message').data.message.content[0]
  const original = proposal.text
  for (const negative of ['先不开工', '暂不开工', '不能开工', '只接管不开工', '未开工']) {
    proposal.text = original.replace('并开工', negative)
    await assert.rejects(executeTakeover(args), /未接管/)
    assert.equal(args.intakeStore.listTakeovers().length, 0)
  }
  proposal.text = original
  await assert.rejects(executeTakeover({ ...args, reference: 'acme/go#531' }), /首单/)
  const result = await executeTakeover(args)
  assert.equal(result.batch.length, 2)
  assert.equal(result.batch[1].record.startIntent.requested, true)
})

test('model interpretation stays within native targets, survives replay and rejects revocation', async t => {
  const { args, events } = await fixture(t, '麻烦把 acme/repo#24 这件事落实一下')
  await assert.rejects(executeTakeover({ ...args, interpret: async () => ({ decision: 'uncertain' }) }))
  const { record } = await executeTakeover({ ...args, interpret: async () => ({ decision: 'allow', startRequested: true, ordered: false }) })
  const check = () => verifyStartSource(record, { readEvents: async () => events })
  assert.equal((await check()).ok, true)
  events.at(-1).data.reason.kind = 'aborted'
  assert.equal((await check()).ok, false)
})

test('ordered clauses and unique bound suffixes do not require a fixed command', async t => {
  const { args } = await fixture(t, '接管 acme/repo#24 并开工，完成后接管 acme/go#531 并开工')
  const result = await executeTakeover(args)
  assert.equal(result.batch[1].record.queue.after, 'github.com/acme/repo#24')
  const { analyzeManagerInstruction } = await import('../../plugin/dsh-ghost-hive/lib/github-issue.js')
  const names = ['org/sample-cf-edge', 'org/Sample-Backend-Go']
  const text = '让对应的仓库负责人先做 cf-edge #24，完成后再做 Backend-Go #531。'
  const parsed = analyzeManagerInstruction(text, names)
  assert.equal(parsed.ordered, true)
  assert.deepEqual(parsed.references.map(ref => ref.key), ['github.com/org/sample-cf-edge#24', 'github.com/org/sample-backend-go#531'])
  assert.equal(analyzeManagerInstruction(text, [...names, 'org/other-cf-edge']), null)
})

test('legacy manager plan binds only its included root to the original completed turn', async t => {
  const { h, args, events } = await fixture(t)
  await executeTakeover(args)
  const [record] = args.intakeStore.listTakeovers()
  delete record.standalone
  const { sessionId, source } = record.startIntent
  const authorization = { source: 'direct-takeover-user-turn', startRequested: true, sessionId, startSource: { ...source } }
  const root = { role: 'root', included: true, summary: false, key: `${record.repoKey}#${record.number}`, authorization }
  Object.assign(record, { role: 'root', parentKey: null, plan: { items: [root] } })
  const verify = async (item = root, diff = {}) => (await verifyStartSource({ ...record, plan: { items: [item] }, ...diff }, { readEvents: async () => events })).ok
  assert.equal(await verify(), true)
  const preflight = async () => (await h.authorization.preflight([record])).decisions[root.key]
  assert.equal((await preflight()).effect, 'allow')
  for (const diff of [{ included: false }, { summary: true }, { cancelled: true }, { role: 'child' }, { key: 'other' },
    { authorization: { ...authorization, sessionId: 'other' } }, { authorization: { ...authorization, startSource: { ...source, userSeq: 999 } } }]) {
    assert.equal(await verify({ ...root, ...diff }), false)
  }
  for (const diff of [{ parentKey: 'other' }, { number: 25 }, { queue: { after: 'other' } }]) assert.equal(await verify(root, diff), false)
  const end = events.find(e => e.type === 'turn/end')
  events.push({ type: 'turn/start', seq: 100, data: { turn: 2 } },
    { type: 'user/message', seq: 101, data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: '取消 acme/repo#24 开工' }] } },
    { type: 'turn/end', seq: 102, data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal((await verifyStartSource(record, { readEvents: async () => events })).reason, 'source-revoked')
  assert.equal((await preflight()).reason, 'source-revoked')
  events.splice(-3)
  end.data.reason.kind = 'aborted'
  assert.equal(await verify(), false)
})

test('manager re-handoff backfills standalone on a legacy planless business root and requires owner receipt before dispatch', async t => {
  const { h, args, events, file } = await fixture(t, '接管 acme/repo#24 并开工。')
  args.executionStore = h.executionStore
  const { intakeStore } = args
  const ref = { host: 'github.com', owner: 'acme', repo: 'repo', number: 24, repoKey: 'github.com/acme/repo', key: 'github.com/acme/repo#24', url: 'https://github.com/acme/repo/issues/24' }
  const oldIssue = await args.readIssue({ ref })
  // Legacy business-repo root: no standalone, no plan, no parent/child.
  const seeded = intakeStore.takeOver({
    space: h.space, ref, issue: oldIssue, sessionId: 'session-user', claimMainSession: true,
    startRequested: true, startSource: { userSeq: 1, turnSeq: 0, turn: 0 },
  }).record
  assert.equal(seeded.standalone, undefined)
  assert.equal(seeded.plan, undefined)
  assert.equal(seeded.parentKey, null)
  assert.equal((await verifyStartSource(seeded, { readEvents: async () => events })).reason, 'source-unverified')
  // Repeating without a new user handoff leaves the legacy record untouched.
  const unchanged = intakeStore.takeOver({ space: h.space, ref, issue: oldIssue, sessionId: 'session-user', claimMainSession: false })
  assert.equal(unchanged.record.standalone, undefined)
  assert.equal(unchanged.record.activity.some(entry => entry.type === 'standalone-backfilled'), false)
  // New real user turn in manager session backfills standalone and passes source verification.
  const seq = events.at(-1).seq + 1
  events.push(
    { type: 'turn/start', seq, data: { turn: 2 } },
    { type: 'user/message', seq: seq + 1, time: Date.now() + 1, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '让 Hive 对应仓库负责人接管并开工 acme/repo#24。' }] } },
  )
  const result = await executeTakeover({ ...args, reference: 'acme/repo#24' })
  events.push({ type: 'turn/end', seq: seq + 2, data: { turn: 2, reason: { kind: 'completed' } } })
  const updated = openIntakeStore(file).getTakeover(ref)
  assert.ok(updated.startIntent.source.managerProof)
  assert.equal(updated.standalone?.kind, 'business-repo-standalone')
  assert.equal(updated.standalone.initiatedBy.kind, 'space-manager')
  assert.equal(updated.standalone.initiatedBy.sessionId, 'session-user')
  assert.equal(updated.standalone.initiatedBy.workspaceId, h.space.coordinationRepo.workspaceId)
  assert.equal(updated.standalone.workspaceId, h.space.repo.workspaceId)
  assert.equal(updated.standalone.ownerId, h.space.repo.owner.id)
  assert.equal(updated.standalone.ownerHandoff, undefined)
  assert.ok(directBusinessRepo(h.space, updated))
  assert.equal((await verifyStartSource(result.record, { readEvents: async () => events })).reason, 'verified-user-turn')
  assert.equal((await h.authorization.evaluate(result.record)).effect, 'allow')
  // Must still wait for the business owner handoff receipt before dispatch.
  assert.deepEqual((await h.capacityService.tick()).granted, [])
  const ownerSessionId = 'session-' + updated.standalone.ownerId
  h.space.repo.owner.sessionId = ownerSessionId
  h.registry.get(updated.standalone.workspaceId).sessionIds.push(ownerSessionId)
  intakeStore.bindStandaloneOwner({ ref, ownerId: updated.standalone.ownerId, ownerSessionId })
  intakeStore.recordStandaloneOwnerHandoff({ ref, receipt: { ownerId: updated.standalone.ownerId, sessionId: ownerSessionId, deliveryId: 'handoff-' + updated.id, outcome: 'accepted', detail: null, attempts: 1 } })
  const tick = await h.capacityService.tick()
  assert.deepEqual(tick.granted, [ref.key], JSON.stringify(tick.skipped))
  assert.equal(h.controller.calls.prompted.length, 1)
})

test('manager retake after cancellation backfills standalone on a legacy root and waits for owner handoff', async t => {
  const { h, args, events, file } = await fixture(t, '接管 acme/repo#24 并开工。')
  args.executionStore = h.executionStore
  const { intakeStore } = args
  const ref = { host: 'github.com', owner: 'acme', repo: 'repo', number: 24, repoKey: 'github.com/acme/repo', key: 'github.com/acme/repo#24', url: 'https://github.com/acme/repo/issues/24' }
  const oldIssue = await args.readIssue({ ref })
  const seeded = intakeStore.takeOver({
    space: h.space, ref, issue: oldIssue, sessionId: 'session-user', claimMainSession: false,
    startRequested: true, startSource: { userSeq: 1, turnSeq: 0, turn: 0 },
  }).record
  const oldExec = h.executionStore.acquireSeat({
    space: h.space, intake: seeded,
    slot: { slotId: 'old-slot', status: 'granted', issueKey: ref.key, spaceId: h.space.id, resources: [] },
  }).record
  h.executionStore.releaseSeat(oldExec.id, { reason: 'preparation-failed', evidence: { code: 'OLD' } })
  intakeStore.cancelIssue({ spaceId: h.space.id, repoKey: ref.repoKey, number: ref.number, intakeId: seeded.id, reason: 'cancel', closeGitHub: false })
  const seq = events.at(-1).seq + 1
  events.push(
    { type: 'turn/start', seq, data: { turn: 2 } },
    { type: 'user/message', seq: seq + 1, time: Date.now() + 1, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '让 Hive 对应仓库负责人接管并开工 acme/repo#24。' }] } },
  )
  const latest = await executeTakeover({ ...args, reference: 'acme/repo#24' })
  events.push({ type: 'turn/end', seq: seq + 2, data: { turn: 2, reason: { kind: 'completed' } } })
  const reopened = openIntakeStore(file).getTakeover(ref)
  assert.ok(reopened.startIntent.source.managerProof)
  assert.equal(reopened.standalone?.initiatedBy?.kind, 'space-manager')
  assert.equal(reopened.standalone.ownerId, h.space.repo.owner.id)
  assert.equal(reopened.standalone.ownerHandoff, undefined)
  assert.equal((await verifyStartSource(latest.record, { readEvents: async () => events })).ok, true)
  assert.equal(h.executionStore.listArchived()[0].record.id, oldExec.id)
  assert.deepEqual((await h.capacityService.tick()).granted, [])
  const ownerSessionId = 'session-' + reopened.standalone.ownerId
  h.space.repo.owner.sessionId = ownerSessionId
  h.registry.get(reopened.standalone.workspaceId).sessionIds.push(ownerSessionId)
  intakeStore.bindStandaloneOwner({ ref, ownerId: reopened.standalone.ownerId, ownerSessionId })
  intakeStore.recordStandaloneOwnerHandoff({ ref, receipt: { ownerId: reopened.standalone.ownerId, sessionId: ownerSessionId, deliveryId: 'handoff-' + reopened.id, outcome: 'accepted', detail: null, attempts: 1 } })
  assert.deepEqual((await h.capacityService.tick()).granted, [ref.key])
})

test('legacy standalone backfill preserves plans, parent-child links, foreign main owners, active executions and authorization', async t => {
  const { h, args, events } = await fixture(t, '接管 acme/repo#24 并开工。')
  args.executionStore = h.executionStore
  const { intakeStore } = args
  const ref = { host: 'github.com', owner: 'acme', repo: 'repo', number: 24, repoKey: 'github.com/acme/repo', key: 'github.com/acme/repo#24', url: 'https://github.com/acme/repo/issues/24' }
  const issue = await args.readIssue({ ref })
  const base = intakeStore.takeOver({
    space: h.space, ref, issue, sessionId: 'session-old', claimMainSession: false,
    startRequested: true, startSource: { userSeq: 2, turnSeq: 1, turn: 1 },
  }).record
  const valid = classifyStandaloneTakeover({
    space: h.space, repo: h.space.repo, sessionId: 'session-user', existing: base, initiatedBy: 'space-manager',
  })
  assert.equal(valid?.initiatedBy?.kind, 'space-manager')
  for (const existing of [
    { ...base, plan: { version: 1, items: [] } },
    { ...base, parentKey: 'github.com/acme/coord#1' },
    { ...base, directParentKey: 'github.com/acme/coord#1' },
    { ...base, role: 'child' },
    { ...base, coordinationOnly: true },
    { ...base, mainSessionId: 'session-other' },
    { ...base, spaceId: 'space-other' },
  ]) {
    assert.equal(classifyStandaloneTakeover({ space: h.space, repo: h.space.repo, sessionId: 'session-user', existing, initiatedBy: 'space-manager' }), null)
  }
  assert.equal(classifyStandaloneTakeover({ space: h.space, repo: h.space.repo, sessionId: 'session-user', existing: base, initiatedBy: 'space-manager', hasParent: true }), null)
  assert.equal(classifyStandaloneTakeover({ space: h.space, repo: h.space.repo, sessionId: 'session-user', existing: base, initiatedBy: 'space-manager', hasChildren: true }), null)
  assert.equal(classifyStandaloneTakeover({ space: h.space, repo: h.space.repo, sessionId: 'session-user', existing: base, initiatedBy: 'space-manager', hasActiveExecution: true }), null)
  assert.equal(classifyStandaloneTakeover({ space: h.space, repo: h.space.repo, sessionId: 'session-user', existing: base, initiatedBy: null }), null)
  // backfillManagerStandalone enforces CAS, source match, active execution, and idempotency.
  assert.throws(() => intakeStore.backfillManagerStandalone({ space: h.space, ref, standalone: valid, expectedId: 'wrong', expectedSource: base.startIntent.source }), { code: 'INTAKE_CHANGED' })
  assert.throws(() => intakeStore.backfillManagerStandalone({ space: h.space, ref, standalone: valid, expectedId: base.id, expectedSource: { userSeq: 99, turnSeq: 1, turn: 1 } }), { code: 'SOURCE_MISMATCH' })
  assert.throws(() => intakeStore.backfillManagerStandalone({ space: h.space, ref, standalone: valid, expectedId: base.id, expectedSource: base.startIntent.source, sessionId: 'session-user' }), { code: 'SOURCE_MISMATCH' })
  const heldExec = h.executionStore.acquireSeat({
    space: h.space, intake: base,
    slot: { slotId: 'active-slot', status: 'granted', issueKey: ref.key, spaceId: h.space.id, resources: [] },
  }).record
  const seq = events.at(-1).seq + 1
  events.push(
    { type: 'turn/start', seq, data: { turn: 2 } },
    { type: 'user/message', seq: seq + 1, time: Date.now() + 1, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '让 Hive 对应仓库负责人接管并开工 acme/repo#24。' }] } },
  )
  // Active execution prevents executeTakeover from backfilling standalone.
  const duringActive = await executeTakeover({ ...args, reference: 'acme/repo#24' })
  events.push({ type: 'turn/end', seq: seq + 2, data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal(duringActive.record.standalone, undefined)
  assert.ok(duringActive.record.startIntent.source.managerProof)
  h.executionStore.releaseSeat(heldExec.id, { reason: 'done', evidence: { ok: true } })
  // A fresh child link in the store also prevents backfill.
  const childRef = { host: 'github.com', owner: 'acme', repo: 'go', number: 531, repoKey: 'github.com/acme/go', key: 'github.com/acme/go#531', url: 'https://github.com/acme/go/issues/531' }
  intakeStore.takeOver({ space: h.space, ref: childRef, issue: await args.readIssue({ ref: childRef }), sessionId: 'session-user', claimMainSession: false })
  const raw = JSON.parse(fs.readFileSync(path.join(h.stateDir, 'intakes.json'), 'utf8'))
  raw.intakes.find(item => item.repoKey === childRef.repoKey).parentKey = ref.key
  fs.writeFileSync(path.join(h.stateDir, 'intakes.json'), JSON.stringify(raw, null, 2))
  const withChild = openIntakeStore(path.join(h.stateDir, 'intakes.json'))
  const childBlocked = withChild.takeOver({ space: h.space, ref, issue, sessionId: 'session-user', claimMainSession: false, startRequested: true, startSource: { userSeq: seq + 5, turnSeq: seq + 4, turn: 3, managerProof: duringActive.record.startIntent.source.managerProof }, standalone: valid })
  assert.equal(childBlocked.record.standalone, undefined)
  assert.throws(() => withChild.backfillManagerStandalone({ space: h.space, ref, standalone: valid, expectedId: base.id, expectedSource: childBlocked.record.startIntent.source }), { code: 'BACKFILL_NOT_ELIGIBLE' })
  // Verify a real eligible record backfilled via backfillManagerStandalone preserves startIntent/queue/baseline.
  const cleanStore = openIntakeStore(path.join(h.root, 'clean-intakes.json'))
  const cleanBase = cleanStore.takeOver({
    space: h.space, ref, issue, sessionId: 'session-old', claimMainSession: false,
    startRequested: true, startSource: { userSeq: 2, turnSeq: 1, turn: 1 },
    queue: { ready: true, blockers: [], manualPriority: 3 },
  }).record
  // Align startIntent.sessionId to manager to model #24 original manager turn evidence.
  const cleanRaw = JSON.parse(fs.readFileSync(path.join(h.root, 'clean-intakes.json'), 'utf8'))
  cleanRaw.intakes[0].startIntent.sessionId = 'session-user'
  fs.writeFileSync(path.join(h.root, 'clean-intakes.json'), JSON.stringify(cleanRaw, null, 2))
  const reloaded = openIntakeStore(path.join(h.root, 'clean-intakes.json'))
  const filled = reloaded.backfillManagerStandalone({ space: h.space, ref, standalone: valid, expectedId: cleanBase.id, expectedSource: cleanBase.startIntent.source })
  assert.equal(filled.changed, true)
  assert.deepEqual(filled.record.startIntent.source, cleanBase.startIntent.source)
  assert.equal(filled.record.queue.manualPriority, 3)
  assert.equal(filled.record.takeover.sessionId, 'session-user')
  assert.equal(filled.record.activity.at(-1).previousTakeover.sessionId, 'session-old')
  assert.ok(directBusinessRepo(h.space, filled.record))
  assert.equal(reloaded.backfillManagerStandalone({ space: h.space, ref, standalone: valid, expectedId: cleanBase.id, expectedSource: cleanBase.startIntent.source }).changed, false)
  // Active-execution record was never backfilled so it stays source-unverified.
  assert.equal((await verifyStartSource(duringActive.record, { readEvents: async () => events })).reason, 'source-unverified')
  // User rejection stays effective even after backfill.
  const rejectHost = await fixture(t, '接管 acme/repo#24 并开工。')
  rejectHost.args.intakeStore.takeOver({ space: rejectHost.h.space, ref, issue, sessionId: 'session-old', claimMainSession: false, startRequested: true, startSource: { userSeq: 1, turnSeq: 0, turn: 0 } })
  const rejectSeq = rejectHost.events.at(-1).seq + 1
  rejectHost.events.push(
    { type: 'turn/start', seq: rejectSeq, data: { turn: 2 } },
    { type: 'user/message', seq: rejectSeq + 1, time: Date.now() + 1, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '让 Hive 对应仓库负责人接管并开工 acme/repo#24。' }] } },
  )
  const rejectTaken = await executeTakeover({ ...rejectHost.args, reference: 'acme/repo#24' })
  rejectHost.events.push({ type: 'turn/end', seq: rejectSeq + 2, data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal((await rejectHost.h.authorization.evaluate(rejectTaken.record)).effect, 'allow')
  const refusal = await rejectHost.h.runCommand('/hive-start-auth reject ' + ref.key)
  assert.equal(refusal.kind, 'success', refusal.text)
  assert.equal((await rejectHost.h.authorization.recheck(rejectTaken.record)).reason, 'user-rejected')
})
