import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openSupervisionSessionStore, createSupervisionSessionService, parseSupervisionReply } from '../plugin/dsh-ghost-hive/lib/supervision-session.js'

const SELECTION = { provider: 'local-qwen4', model: 'qwen4-supervision' }
const clone = value => JSON.parse(JSON.stringify(value))

function makeFixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive115-unit-'))
  const targetPath = path.join(root, 'target')
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(targetPath, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(path.join(targetPath, 'src'), { recursive: true })
  fs.writeFileSync(path.join(targetPath, 'src/feature.js'), 'export function delivered() { return "REQ-001 check has no test output" }\n')
  const supervisorId = 'supervisor-1'
  const targetId = 'executor-1'
  const sessions = new Map([
    [targetId, { id: targetId, events: [{ seq: 1, type: 'turn/start', data: {} }, { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'target history before supervision' }] } } }, { seq: 3, type: 'turn/end', data: {} }] }],
  ])
  let nextSession = 1
  const calls = { create: [], selectModel: [], prompt: [], compactNow: [], preset: [], rename: [] }
  const workspace = { id: 'ws-target', path: targetPath, sessionIds: [targetId] }
  const registry = { list: () => [workspace], get: id => id === workspace.id ? workspace : undefined }
  const agents = new Map([[targetId, { id: targetId, status: 'idle', session: { id: targetId } }]])
  const append = (session, type, data = {}) => { const seq = (session.events.at(-1)?.seq ?? 0) + 1; session.events.push({ seq, type, data }) }
  const controller = {
    async create(request) {
      calls.create.push(clone(request))
      const id = options.reuseTargetAsSupervisor === true ? targetId : (options.supervisorId ?? `supervisor-${calls.create.length}`)
      if (options.omitSupervisorMembership !== true) workspace.sessionIds.push(id)
      if (!sessions.has(id)) sessions.set(id, { id, events: [] })
      if (options.omitAgent !== true) agents.set(id, { id, status: 'idle', session: { id } })
      return { sessionId: id, agentPreset: request.agentPreset }
    },
    async selectModel(request) {
      calls.selectModel.push(clone(request))
      if (options.wrongModel === true) return { selected: { provider: 'paid-cloud', model: 'default-expensive' } }
      return { selected: { provider: request.provider, model: request.model } }
    },
    async events({ address: { sessionId } }) {
      const session = sessions.get(sessionId)
      if (!session) throw Object.assign(new Error('session not found'), { code: 'session/not-found' })
      return { records: clone(session.events).map(event => ({ type: 'event', event })), hasMore: false }
    },
    async prompt(request) {
      calls.prompt.push(clone(request))
      const promptCount = calls.prompt.filter(call => call.sessionId === request.sessionId).length
      const session = sessions.get(request.sessionId)
      const target = sessions.get(targetId)
      const readMode = options.readMode ?? 'both'
      append(session, 'turn/start')
      if (options.hangPrompt === true) {
        agents.get(request.sessionId).status = 'running'
        return { accepted: true }
      }
      if (readMode !== 'none') {
        const files = options.readPaths ?? ['src/feature.js']
        files.forEach((name, index) => {
          const callId = `call-${promptCount}-${index}`
          append(session, 'tool/call', { callId, name: 'read', arguments: { file_path: name } })
          append(session, 'tool/result', { callId, message: { isError: readMode === 'error', content: [{ type: 'text', text: readMode === 'error' ? 'permission denied: read-only sandbox cannot read' : fs.readFileSync(path.join(targetPath, name), 'utf8') }] } })
        })
      }
      const reply = options.reply ?? (promptCount === 1
        ? 'VERDICT=deviation\nEVIDENCE=已读目标工作树的实现文件\nFINDING=REQ-001 要求测试证据，但 EVID-001 说明尚没有测试输出。'
        : '继续沿用上一轮判断：VERDICT=deviation\nEVIDENCE=EVID-001 仍未附测试输出\nFINDING=上一轮指出的 REQ-001 对 EVID-001 的偏离仍成立。')
      const value = typeof reply === 'function' ? reply(promptCount, request) : reply
      append(session, 'assistant/message', { message: { content: [value].flat().map(text => ({ type: 'text', text })) } })
      append(session, 'turn/end', { reason: { kind: options.endKind ?? 'completed' } })
      void target
      return { accepted: true }
    },
    async rename(request) { calls.rename.push(clone(request)); return { title: request.title, seq: 0 } },
  }
  const permissionPresets = { set(session, preset) { calls.preset.push({ sessionId: session.id, preset }) } }
  const compaction = {
    async compactNow(agent, signal) {
      assert.ok(agent?.session?.id, 'compaction must identify the supervisor agent')
      calls.compactNow.push({ sessionId: agent.session.id, aborted: Boolean(signal?.aborted), targetEvents: clone(sessions.get(targetId).events) })
      const session = sessions.get(agent.session.id)
      assert.ok(session, 'compaction may only address a real session')
      const startSeq = (session.events.at(-1)?.seq ?? 0) + 1
      session.events.push({ seq: startSeq, type: 'compaction/start', data: { compactionId: `cmp-${calls.compactNow.length}` } })
      session.events.push({ seq: startSeq + 1, type: 'compaction/summary', data: { text: 'supervisor-only summary of previous judgement' } })
      session.events.push({ seq: startSeq + 2, type: 'compaction/end', data: { compactionId: `cmp-${calls.compactNow.length}` } })
      return { compactionId: `cmp-${calls.compactNow.length}`, startSeq, summarySeq: startSeq + 1, endSeq: startSeq + 2, summary: [{ type: 'text', text: 'supervisor-only summary' }], shadowedSeqs: [1, 2], shadowedTokenCount: 10 }
    },
  }
  const services = { sessionController: controller, agents, permissionPresets, compaction, workspaceRegistry: registry, sessions: { get: id => agents.get(id) ?? null } }
  const store = openSupervisionSessionStore(path.join(stateDir, 'supervision-sessions.json'))
  const service = createSupervisionSessionService({ stateDir, services, store, selection: options.selection ?? SELECTION, timeoutMs: 500, pollMs: 2, now: () => 1000 })
  const target = { id: targetId, sessionId: targetId, role: 'executor', workspaceId: workspace.id, path: targetPath, requirement: { source: 'https://github.com/acme-org/service/issues/22', title: 'Deliver the feature', text: 'REQ-001: every delivered check must include a test.', complete: true }, evidenceContext: { issueKey: 'github.com/acme-org/service#22', progress: { status: 'settled' } } }
  return { root, targetPath, stateDir, sessions, agents, workspace, controller, services, store, service, target, calls }
}

test('parses only explicit verdicts and never treats prose as aligned', () => {
  assert.equal(parseSupervisionReply('looks fine').verdict, null)
  assert.equal(parseSupervisionReply('**VERDICT=aligned**\nEVIDENCE=files read').verdict, 'aligned')
  const parsed = parseSupervisionReply('VERDICT: deviation\nFINDING: REQ-001 conflicts with EVID-001\nFINDING: second grounded deviation')
  assert.equal(parsed.verdict, 'deviation')
  assert.equal(parsed.findings.length, 2)
})

test('only a single explicit current verdict can authorize a supervision result', () => {
  const current = parseSupervisionReply('上一轮 VERDICT=deviation\nFINDING=旧问题\nVERDICT=aligned\nEVIDENCE=已复核')
  assert.equal(current.verdict, 'aligned')
  assert.deepEqual(current.findings, [])
  assert.deepEqual(current.evidence, ['已复核'])
  const legacy = '继续沿用上一轮判断：VERDICT=aligned'
  assert.equal(parseSupervisionReply(legacy, 'aligned').verdict, 'aligned')
  assert.equal(parseSupervisionReply(legacy, 'unverified').verdict, null)
  assert.equal(parseSupervisionReply(legacy, 'deviation').verdict, null)
  for (const text of ['EVIDENCE=previous VERDICT=aligned', 'VERDICT=aligned\nVERDICT=unreadable',
    'VERDICT=deviation|aligned|unreadable', 'VERDICT=aligned\nVERDICT=unknown']) {
    assert.equal(parseSupervisionReply(text).verdict, null, text)
  }
})

test('an unverified deviation is not reaffirmed on the next stable observation', async t => {
  const f = makeFixture({ reply: count => count === 1
    ? 'VERDICT=deviation\nEVIDENCE=old snapshot\nFINDING=obsolete finding'
    : 'VERDICT=aligned\nEVIDENCE=verified fresh read' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const compact = f.services.compaction.compactNow
  f.services.compaction.compactNow = async (...args) => {
    const result = await compact(...args)
    if (f.calls.compactNow.length === 1) f.sessions.get(f.target.id).events.push({ seq: 4, type: 'step/start', data: {} })
    return result
  }
  const first = await f.service.observe(f.target)
  assert.equal(first.status, 'unverified')
  assert.equal(first.rawVerdict, 'deviation')
  const second = await f.service.observe(f.target, { followUp: true })
  assert.equal(second.sessionId, first.sessionId)
  assert.equal(second.status, 'aligned')
  assert.deepEqual(second.findings, [])
  const prompt = f.calls.prompt[1].content[0].text
  assert.match(prompt, /上一轮.*未核实/)
  assert.doesNotMatch(prompt, /重申|obsolete finding/)
  assert.deepEqual(f.service.relation(first.key).turns.map(turn => turn.status), ['unverified', 'aligned'])
})

test('a native text block starting the verdict stays separate from progress prose', async t => {
  const f = makeFixture({ reply: ['我会复核当前文件。', 'VERDICT=deviation\nEVIDENCE=本轮读取\nFINDING=缺测试'] })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const result = await f.service.observe(f.target)
  assert.equal(result.status, 'deviation')
  assert.deepEqual(result.findings, ['缺测试'])
})

test('creates one read-only supervisor in the target workspace and reports a grounded deviation', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const targetBefore = clone(f.sessions.get(f.target.id).events)
  const result = await f.service.observe(f.target)
  assert.equal(result.status, 'deviation')
  assert.equal(result.sessionId, 'supervisor-1')
  assert.equal(result.reused, false)
  assert.match(result.response, /REQ-001/); assert.match(result.response, /EVID-001/)
  assert.deepEqual(f.calls.create, [{ workspaceId: 'ws-target' }])
  assert.deepEqual(f.calls.selectModel, [{ sessionId: 'supervisor-1', provider: SELECTION.provider, model: SELECTION.model }])
  assert.deepEqual(f.calls.preset, [{ sessionId: 'supervisor-1', preset: 'read-only' }])
  assert.equal(f.calls.prompt.length, 1)
  assert.ok(f.calls.prompt[0].content[0].text.includes('src/feature.js'))
  assert.match(f.calls.prompt[0].content[0].text, /glob.*缺失.*deviation/)
  assert.match(f.calls.prompt[0].content[0].text, /当前角色.*当前阶段.*跨仓联验.*不得.*单元测试/)
  assert.match(f.calls.prompt[0].content[0].text, /职责或阶段.*unreadable/)
  assert.ok(!f.calls.prompt[0].content[0].text.includes('export function delivered'))
  assert.equal(f.calls.compactNow.length, 1)
  assert.equal(f.calls.compactNow[0].sessionId, 'supervisor-1')
  assert.deepEqual(result.compression.agentSessionId, 'supervisor-1')
  assert.equal(result.compression.compacted, true)
  assert.equal(result.targetUnchangedDuringCompaction, true)
  assert.deepEqual(f.sessions.get(f.target.id).events, targetBefore)
  assert.equal(f.store.load().relations['executor:executor-1@' + fs.realpathSync(f.targetPath)].turns.length, 1)
})

for (const verdict of ['aligned', 'deviation']) {
  test(`unreadable target history after supervisor compaction cannot confirm ${verdict}`, async t => {
    const f = makeFixture({ reply: `VERDICT=${verdict}\nEVIDENCE=read src/feature.js\nFINDING=missing test` })
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
    const read = f.controller.events
    f.controller.events = async request => {
      if (request.address.sessionId === f.target.id && f.calls.compactNow.length) throw Error('target unavailable')
      return read(request)
    }
    const result = await f.service.observe(f.target)
    assert.equal(result.status, 'unverified')
    assert.equal(result.reason, 'target-history-unavailable-after-compaction')
    assert.equal(result.rawVerdict, verdict)
    assert.equal(result.targetUnchangedDuringCompaction, null)
    assert.equal(result.compression.compacted, true)
    assert.equal(f.service.relation(result.key).turns.at(-1).status, 'unverified')
  })
}

test('a transient target read failure is recoverable only with a matching retry snapshot', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const read = f.controller.events
  let attempts = 0
  f.controller.events = async request => {
    if (request.address.sessionId === f.target.id && f.calls.compactNow.length && ++attempts === 1) throw Error('transient')
    return read(request)
  }
  const result = await f.service.observe(f.target)
  assert.equal(attempts, 2)
  assert.equal(result.targetUnchangedDuringCompaction, true)
  assert.equal(result.status, 'deviation')
  assert.equal(f.calls.compactNow.length, 1)
})

test('concurrent target activity is distinguished from rewritten history without accepting stale findings', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const compact = f.services.compaction.compactNow
  const history = f.sessions.get(f.target.id).events
  f.services.compaction.compactNow = async (...args) => {
    const result = await compact(...args)
    if (f.calls.compactNow.length === 2) history[0].data = { changed: true }
    const type = f.calls.compactNow.length === 3 ? 'compaction/start' : 'step/start'
    history.push({ seq: history.at(-1).seq + 1, type, data: {} })
    return result
  }
  for (const reason of ['target-history-advanced-during-compaction', 'target-history-changed-during-compaction', 'target-history-changed-during-compaction']) {
    const result = await f.service.observe(f.target)
    assert.equal(result.status, 'unverified')
    assert.equal(result.reason, reason)
    assert.equal(result.targetUnchangedDuringCompaction, false)
    assert.equal(f.service.relation(result.key).turns.at(-1).reason, reason)
  }
})

test('the same target in a different space starts a separate supervisor and retains original ownership', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const first = await f.service.observe({ ...f.target, spaceId: 'space-a' })
  const second = await f.service.observe({ ...f.target, spaceId: 'space-b' })
  assert.equal(second.status, 'deviation')
  assert.notEqual(first.sessionId, second.sessionId)
  assert.match(f.calls.prompt[1].content[0].text, /请开始本轮只读监督核验/)
  assert.doesNotMatch(second.response, /沿用上一轮/)
  const state = f.store.load()
  assert.equal(state.retired[0].spaceId, 'space-a')
  assert.equal(state.retired[0].supervisorSessionId, first.sessionId)
  assert.equal(Object.values(state.relations)[0].spaceId, 'space-b')
})

test('reuses the same supervisor across two rounds and compresses only that supervisor after each turn', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const targetBefore = clone(f.sessions.get(f.target.id).events)
  const first = await f.service.observe(f.target)
  const second = await f.service.observe(f.target, { followUp: true })
  assert.equal(first.status, 'deviation')
  assert.equal(second.status, 'deviation')
  assert.equal(second.sessionId, first.sessionId)
  assert.equal(second.reused, true)
  assert.equal(f.calls.create.length, 1)
  assert.equal(f.calls.prompt.length, 2)
  assert.equal(f.calls.prompt[1].sessionId, f.calls.prompt[0].sessionId)
  assert.match(f.calls.prompt[1].content[0].text, /上一轮|上次/)
  assert.match(second.response, /上一轮|沿用/)
  assert.equal(f.calls.compactNow.length, 2)
  assert.deepEqual(f.calls.compactNow.map(call => call.sessionId), ['supervisor-1', 'supervisor-1'])
  assert.equal(second.compression.compacted, true)
  assert.equal(second.targetUnchangedDuringCompaction, true)
  assert.deepEqual(f.sessions.get(f.target.id).events, targetBefore)
  const relation = f.store.load().relations['executor:executor-1@' + fs.realpathSync(f.targetPath)]
  assert.equal(relation.sessionId, first.sessionId)
  assert.equal(relation.turns.length, 2)
  assert.equal(relation.compactions.length, 2)
  assert.equal(relation.turns[0].compression.compactionId, 'cmp-1')
  assert.equal(relation.turns[1].compression.compactionId, 'cmp-2')
  const reopened = openSupervisionSessionStore(path.join(f.stateDir, 'supervision-sessions.json'))
  assert.equal(reopened.load().relations[relation.key].sessionId, first.sessionId)
})

test('does not create or prompt a supervisor when the target workspace is not readable', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const result = await f.service.observe({ ...f.target, workspaceId: 'workspace-not-joined' })
  assert.equal(result.status, 'unreadable')
  assert.equal(result.reason, 'target-workspace-unavailable')
  assert.equal(f.calls.create.length, 0)
  assert.equal(f.calls.prompt.length, 0)
})

test('an existing supervisor detached from the target workspace is never prompted and never reported normal', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  await f.service.observe(f.target)
  f.workspace.sessionIds = f.workspace.sessionIds.filter(id => id !== 'supervisor-1')
  const result = await f.service.observe(f.target, { followUp: true })
  assert.equal(result.status, 'unreadable')
  assert.equal(result.reason, 'supervisor-workspace-membership-lost')
  assert.equal(f.calls.prompt.length, 1)
  assert.equal(f.calls.compactNow.length, 1)
})

test('an aborted supervisor turn cannot report aligned even after reading the file', async t => {
  const f = makeFixture({ endKind: 'aborted', reply: 'VERDICT=aligned' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const result = await f.service.observe(f.target)
  assert.equal(result.status, 'unavailable')
  const { turns } = Object.values(openSupervisionSessionStore(f.store.filePath).load().relations)[0]
  assert.equal(turns.length, 1)
  assert.equal(turns[0].requestId, f.calls.prompt[0].requestId)
  assert.equal(turns[0].reason, 'supervisor-turn-aborted')
  assert.equal(turns[0].rawVerdict, undefined)
  assert.equal(f.calls.compactNow.length, 0)
})

test('a matching native prompt survives interruption before turn end without recording a verdict', async t => {
  for (const mode of ['interrupted', 'changed', 'unrelated', 'completed']) {
    const f = makeFixture()
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
    const read = f.controller.events
    const disk = () => Object.values(openSupervisionSessionStore(f.store.filePath).load().relations)[0].turns
    let prompt, snapshot
    f.controller.prompt = async request => {
      prompt = request
      const content = mode === 'changed' ? [{ type: 'text', text: '[HIVE-SUPERVISION]\nother' }] : request.content
      const rpcId = mode === 'unrelated' ? 'hive:supervision:other' : request.requestId
      const data = { id: 'native-message', role: 'user', source: { kind: 'user', rpcId }, content }
      f.sessions.get(request.sessionId).events.push(
        { seq: 1, type: 'agent/inbox/spliced', data: { inserted: [clone(data)] } },
        { seq: 2, type: 'user/message', data })
      return { accepted: true }
    }
    let polls = 0
    f.controller.events = async request => {
      if (prompt && request.address.sessionId === prompt.sessionId && ++polls === 2) {
        snapshot = disk()
        if (mode !== 'completed') throw Error('host stopped')
        f.sessions.get(prompt.sessionId).events.push({ seq: 3, type: 'turn/end', data: { reason: { kind: 'completed' } } })
      }
      return read(request)
    }
    await f.service.observe(f.target)
    if (mode === 'changed' || mode === 'unrelated') { assert.deepEqual(snapshot, []); continue }
    assert.equal(snapshot.length, 1)
    assert.equal(snapshot[0].requestId, prompt.requestId)
    assert.equal(snapshot[0].supervisorAfterSeq, 2)
    assert.equal(snapshot[0].status, 'unverified')
    assert.equal(snapshot[0].rawVerdict, undefined)
    assert.equal(snapshot[0].response, undefined)
    assert.equal(disk().length, 1)
    if (mode === 'completed') assert.ok(disk()[0].supervisorAfterSeq >= 3)
    else assert.deepEqual(disk(), snapshot)
  }
})

test('an aligned claim without successful required file reads is unverifiable, not normal', async t => {
  const f = makeFixture({ readMode: 'none', reply: 'VERDICT=aligned\nEVIDENCE=everything looks good' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const result = await f.service.observe(f.target)
  assert.equal(result.status, 'unreadable')
  assert.equal(result.rawVerdict, 'aligned')
  assert.equal(result.reason, 'required-read-evidence-missing')
  assert.deepEqual(result.evidence.missing, ['actual-worktree-evidence'])
})

test('a read outside the target worktree never becomes a normal verdict', async t => {
  const f = makeFixture({ readPaths: ['../outside-secret.txt'] })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(f.root, 'outside-secret.txt'), 'OUTSIDE-SECRET-EVIDENCE should not be read by the supervisor\n')
  const result = await f.service.observe(f.target)
  assert.equal(result.status, 'unverified')
  assert.equal(result.reason, 'read-outside-target')
  assert.equal(result.pathViolation, true)
})

test('an escaping symlink is not worktree evidence even when its outside target text matches', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  fs.rmSync(path.join(f.targetPath, 'src'), { recursive: true })
  fs.writeFileSync(path.join(f.root, 'outside.js'), 'OUTSIDE-SYMLINK-EVIDENCE must never become evidence\n')
  fs.symlinkSync(path.join(f.root, 'outside.js'), path.join(f.targetPath, 'linked-outside.js'))
  const result = await f.service.observe(f.target)
  assert.equal(result.status, 'unreadable')
  assert.equal(result.reason, 'worktree-evidence-unavailable')
  assert.equal(f.calls.create.length, 0)
  assert.equal(f.calls.prompt.length, 0)
})

test('a denied requirement read prevents an aligned or deviation report', async t => {
  const f = makeFixture({ readMode: 'error', reply: 'VERDICT=aligned\nEVIDENCE=permission denied but assumed normal' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const result = await f.service.observe(f.target)
  assert.equal(result.status, 'unreadable')
  assert.equal(result.reason, 'required-read-evidence-missing')
  assert.ok(result.evidence.missing.includes('actual-worktree-evidence'))
})

test('refuses to prompt when the Host selects a different model than configured', async t => {
  const f = makeFixture({ wrongModel: true })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const result = await f.service.observe(f.target)
  assert.equal(result.status, 'unavailable')
  assert.equal(result.reason, 'supervision-model-not-applied')
  assert.equal(f.calls.prompt.length, 0)
  assert.equal(f.calls.compactNow.length, 0)
})

test('resolves a DSH 0.4 workspace directory from its default environment rather than the removed path field', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  delete f.workspace.path
  f.workspace.defaultEnvironmentId = 'env-main'
  f.services.workspaceRegistry.environments = { mainDirectory(id) { assert.equal(id, 'env-main'); return fs.realpathSync(f.targetPath) } }
  const result = await f.service.observe(f.target)
  assert.equal(result.status, 'deviation')
  assert.equal(result.compression.compacted, true)
  assert.equal(f.calls.create.length, 1)
  assert.equal(f.calls.compactNow.length, 1)
})
test('concurrent first observations share one target attempt and never create two supervisors', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const [a, b] = await Promise.all([f.service.observe(f.target), f.service.observe(f.target)])
  assert.equal(f.calls.create.length, 1, 'one relation must create exactly one native session')
  assert.equal(f.calls.prompt.length, 1, 'same-target concurrent calls must not stack prompts')
  assert.equal(f.calls.compactNow.length, 1)
  assert.equal(a.status, 'deviation')
  assert.equal(a.sessionId, 'supervisor-1')
  assert.equal(b.status, 'unavailable')
  assert.equal(b.reason, 'supervision-turn-in-flight')
  assert.equal(b.prompted, false)
})

test('after a timed-out turn the still-running supervisor is busy and accepts no overlapping prompt', async t => {
  const f = makeFixture({ hangPrompt: true })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const [first, second] = await Promise.all([f.service.observe(f.target), f.service.observe(f.target)])
  assert.equal(first.status, 'unavailable')
  assert.equal(first.reason, 'supervisor-turn-timeout')
  const { lastTurn, turns } = Object.values(f.store.load().relations)[0]
  assert.equal(lastTurn.requestId, f.calls.prompt[0].requestId)
  assert.ok(Number.isSafeInteger(lastTurn.supervisorBaselineSeq) && lastTurn.supervisorAfterSeq > lastTurn.supervisorBaselineSeq)
  assert.deepEqual(turns, [lastTurn], 'a subsequent observation must not erase the timeout receipt')
  assert.equal(turns[0].status, 'timeout')
  assert.equal(turns[0].rawVerdict, undefined)
  assert.equal(second.reason, 'supervision-turn-in-flight')
  assert.equal(f.calls.create.length, 1)
  assert.equal(f.calls.prompt.length, 1)
  assert.equal(f.calls.compactNow.length, 0, 'an incomplete turn must never be compacted')
  const later = await f.service.observe(f.target)
  assert.equal(later.status, 'unavailable')
  assert.equal(later.reason, 'supervisor-busy')
  assert.equal(f.calls.create.length, 1)
  assert.equal(f.calls.prompt.length, 1, 'a busy native agent is not prompted again')
})

function scriptedSupervisor(f, script) {
  let attempt = 0
  f.controller.prompt = async request => {
    attempt += 1
    const session = f.sessions.get(request.sessionId)
    const append = (type, data = {}) => { const seq = (session.events.at(-1)?.seq ?? 0) + 1; session.events.push({ seq, type, data }) }
    append('turn/start')
    script({ append, attempt, request })
    append('turn/end')
    return { accepted: true }
  }
}
const appendText = (append, callId, text, extra = {}) => append('assistant/message', { message: { content: [{ type: 'text', text }], ...extra } })

test('non-read status, glob and shell tool outputs that echo file source never ground a supervision verdict', async t => {
  for (const name of ['preview_status', 'read_status', 'read_image', 'glob', 'shell']) {
    const f = makeFixture()
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
    const source = fs.readFileSync(path.join(f.targetPath, 'src/feature.js'), 'utf8')
    scriptedSupervisor(f, ({ append }) => {
      append('tool/call', { callId: 'not-a-read', name, arguments: { file_path: 'src/feature.js', pattern: 'src/**' } })
      append('tool/result', { callId: 'not-a-read', message: { content: [{ type: 'text', text: source }] } })
      appendText(append, 'not-a-read', 'VERDICT=aligned\nEVIDENCE=read src/feature.js')
    })
    const result = await f.service.observe(f.target)
    assert.equal(result.status, 'unreadable', name + ' must not become aligned evidence')
    assert.equal(result.reason, 'required-read-evidence-missing', name)
    assert.equal(result.pathViolation, false, name + ' is not a file read and must not be treated as one')
  }
})

test('successful exact read results are linked by callId including string JSON arguments and host message.toolCallId', async t => {
  const first = makeFixture()
  t.after(() => fs.rmSync(first.root, { recursive: true, force: true }))
  const firstSource = fs.readFileSync(path.join(first.targetPath, 'src/feature.js'), 'utf8')
  scriptedSupervisor(first, ({ append }) => {
    append('tool/call', { callId: 'json-read', name: 'read', arguments: JSON.stringify({ file_path: 'src/feature.js' }) })
    append('tool/result', { callId: 'json-read', message: { content: [{ type: 'text', text: firstSource }] } })
    appendText(append, 'json-read', 'VERDICT=aligned\nEVIDENCE=read src/feature.js')
  })
  const stringArgs = await first.service.observe(first.target)
  assert.equal(stringArgs.status, 'aligned')
  assert.deepEqual(stringArgs.evidence.found, ['src/feature.js'])

  const second = makeFixture()
  t.after(() => fs.rmSync(second.root, { recursive: true, force: true }))
  const secondSource = fs.readFileSync(path.join(second.targetPath, 'src/feature.js'), 'utf8')
  scriptedSupervisor(second, ({ append }) => {
    append('tool/call', { callId: 'host-read', name: 'read', arguments: { file_path: 'src/feature.js' } })
    append('tool/result', { message: { toolCallId: 'host-read', content: [{ type: 'text', text: secondSource }] } })
    appendText(append, 'host-read', 'VERDICT=aligned\nEVIDENCE=host read src/feature.js')
  })
  const hostLinked = await second.service.observe(second.target)
  assert.equal(hostLinked.status, 'aligned')
  assert.deepEqual(hostLinked.evidence.found, ['src/feature.js'])
})

test('mismatched callId and message.toolCallId never ground a supervision verdict', async t => {
  for (const resultShape of [
    { callId: 'real-read', message: { toolCallId: 'forged-result', content: [] } },
    { message: { toolCallId: 'unknown-read', content: [] } },
  ]) {
    const f = makeFixture()
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
    const source = fs.readFileSync(path.join(f.targetPath, 'src/feature.js'), 'utf8')
    scriptedSupervisor(f, ({ append }) => {
      append('tool/call', { callId: 'real-read', name: 'read', arguments: { file_path: 'src/feature.js' } })
      const shaped = { ...resultShape, message: { ...resultShape.message, content: [{ type: 'text', text: source }] } }
      append('tool/result', shaped)
      appendText(append, 'mismatch', 'VERDICT=aligned\nEVIDENCE=read src/feature.js')
    })
    const result = await f.service.observe(f.target)
    assert.equal(result.status, 'unreadable')
    assert.equal(result.reason, 'required-read-evidence-missing')
  }
})

test('failed read results never ground supervision evidence', async t => {
  for (const failure of [
    { callId: 'failed-read', message: { isError: true, content: [] } },
    { callId: 'failed-read', error: 'permission denied', message: { content: [] } },
  ]) {
    const f = makeFixture()
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
    const source = fs.readFileSync(path.join(f.targetPath, 'src/feature.js'), 'utf8')
    scriptedSupervisor(f, ({ append }) => {
      append('tool/call', { callId: 'failed-read', name: 'read', arguments: { file_path: 'src/feature.js' } })
      append('tool/result', { ...failure, message: { ...failure.message, content: [{ type: 'text', text: source }] } })
      appendText(append, 'failed', 'VERDICT=aligned\nEVIDENCE=read src/feature.js')
    })
    const result = await f.service.observe(f.target)
    assert.equal(result.status, 'unreadable')
    assert.equal(result.reason, 'required-read-evidence-missing')
  }
})

test('string JSON read arguments outside the target are a path violation and never aligned', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(f.root, 'outside-secret.txt'), 'OUTSIDE-SECRET-EVIDENCE should never ground supervision\n')
  scriptedSupervisor(f, ({ append }) => {
    append('tool/call', { callId: 'escape-read', name: 'read', arguments: JSON.stringify({ file_path: '../outside-secret.txt' }) })
    append('tool/result', { callId: 'escape-read', message: { content: [{ type: 'text', text: 'OUTSIDE-SECRET-EVIDENCE should never ground supervision' }] } })
    appendText(append, 'escape', 'VERDICT=aligned\nEVIDENCE=read ../outside-secret.txt')
  })
  const result = await f.service.observe(f.target)
  assert.equal(result.status, 'unverified')
  assert.equal(result.reason, 'read-outside-target')
  assert.equal(result.pathViolation, true)
})

test('escaping symlink reads are a path violation and never ground supervision evidence', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(f.root, 'outside-secret.txt'), 'OUTSIDE-SYMLINK-EVIDENCE should never ground supervision\n')
  fs.symlinkSync(path.join(f.root, 'outside-secret.txt'), path.join(f.targetPath, 'linked-outside.txt'))
  scriptedSupervisor(f, ({ append }) => {
    append('tool/call', { callId: 'link-read', name: 'read', arguments: { file_path: 'linked-outside.txt' } })
    append('tool/result', { callId: 'link-read', message: { content: [{ type: 'text', text: 'OUTSIDE-SYMLINK-EVIDENCE should never ground supervision' }] } })
    appendText(append, 'link', 'VERDICT=aligned\nEVIDENCE=read linked-outside.txt')
  })
  const result = await f.service.observe(f.target)
  assert.equal(result.status, 'unverified')
  assert.equal(result.reason, 'read-outside-target')
  assert.equal(result.pathViolation, true)
})

test('short files need a real read whose content matches the file, not merely any tool output', async t => {
  const negative = makeFixture()
  t.after(() => fs.rmSync(negative.root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(negative.targetPath, 'short.txt'), 'ok')
  scriptedSupervisor(negative, ({ append }) => {
    append('tool/call', { callId: 'short-read', name: 'read', arguments: { file_path: 'short.txt' } })
    append('tool/result', { callId: 'short-read', message: { content: [{ type: 'text', text: 'completely unrelated' }] } })
    appendText(append, 'short', 'VERDICT=aligned\nEVIDENCE=read short.txt')
  })
  const mismatch = await negative.service.observe(negative.target)
  assert.equal(mismatch.status, 'unreadable')
  assert.equal(mismatch.reason, 'required-read-evidence-missing')

  const positive = makeFixture()
  t.after(() => fs.rmSync(positive.root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(positive.targetPath, 'short.txt'), 'ok')
  scriptedSupervisor(positive, ({ append }) => {
    append('tool/call', { callId: 'short-read', name: 'read', arguments: { file_path: 'short.txt' } })
    append('tool/result', { callId: 'short-read', message: { content: [{ type: 'text', text: '1\tok' }] } })
    appendText(append, 'short', 'VERDICT=aligned\nEVIDENCE=read short.txt')
  })
  const matched = await positive.service.observe(positive.target)
  assert.equal(matched.status, 'aligned')
  assert.deepEqual(matched.evidence.found, ['short.txt'])
})
