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
      append(session, 'user/message', { id: `msg-${promptCount}`, role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content })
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
  const service = createSupervisionSessionService({ stateDir, services, store, selection: options.selection ?? SELECTION, timeoutMs: 500, pollMs: 2, now: options.now ?? (() => 1000) })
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

test('reused supervisor applies and clears session effort without changing the global default', async t => {
  let selection = { ...SELECTION, reasoningEffort: 'high' }
  const f = makeFixture({ selection: () => selection })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const create = f.controller.create
  let current
  f.controller.create = async req => {
    const info = await create(req)
    f.agents.get(info.sessionId).model = { select: value => { current = value }, current: () => ({ reasoningEffort: 'medium', ...current }) }
    return info
  }
  const checked = []
  f.services.llm = { resolveCallConfig: async value => checked.push(value) }
  assert.equal((await f.service.observe(f.target)).status, 'deviation')
  assert.equal(current.reasoningEffort, 'high')
  selection = SELECTION
  const reused = await f.service.observe(f.target)
  assert.equal(reused.reused, true)
  assert.equal(reused.status, 'deviation')
  assert.deepEqual(current, SELECTION)
  assert.deepEqual(checked, [{ ...SELECTION, reasoningEffort: 'high' }, SELECTION])
  assert.equal(f.calls.selectModel.length, 0)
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
    append('user/message', { id: 'msg-scripted-' + attempt, role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content })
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

test('a prompt written natively before a client timeout is traced and recovered without re-prompting', async t => {
  for (const completeBeforeThrow of [true, false]) {
    const f = makeFixture()
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
    let nativeUserSeq = null
    const source = fs.readFileSync(path.join(f.targetPath, 'src/feature.js'), 'utf8')
    f.controller.prompt = async (request, signal) => {
      f.calls.prompt.push(clone(request))
      const session = f.sessions.get(request.sessionId)
      const append = (type, data = {}) => { const seq = (session.events.at(-1)?.seq ?? 0) + 1; session.events.push({ seq, type, data }); return seq }
      append('turn/start', { turn: 1 })
      nativeUserSeq = append('user/message', { id: 'native-u-1', role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content })
      append('tool/call', { callId: 'c-1', name: 'read', arguments: { file_path: 'src/feature.js' } })
      append('tool/result', { callId: 'c-1', message: { toolCallId: 'c-1', content: [{ type: 'text', text: source }] } })
      const finish = () => {
        append('assistant/message', { message: { content: [{ type: 'text', text: 'VERDICT=deviation\nEVIDENCE=src/feature.js 已读取\nFINDING=REQ-001 缺测试输出' }] } })
        append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      }
      if (completeBeforeThrow) finish()
      else setTimeout(finish, 30)
      const error = new Error('prompt client timed out')
      error.name = 'TimeoutError'
      throw error
    }
    const result = await f.service.observe(f.target, { timeoutMs: 500 })
    assert.equal(result.status, 'deviation')
    assert.equal(f.calls.prompt.length, 1, 'a natively written prompt must never be sent twice')
    assert.equal(result.prompted, true)
    const { turns } = f.service.relation('executor:' + f.target.id + '@' + fs.realpathSync(f.targetPath))
    assert.equal(turns.length, 1)
    assert.equal(turns[0].requestId, f.calls.prompt[0].requestId)
    assert.ok(turns[0].supervisorAfterSeq >= nativeUserSeq)
  }
})

test('a budget-expired prompt timeout keeps a window and later recovers the native turn without re-prompting', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  let nativeUserSeq = null
  let finished = false
  const source = fs.readFileSync(path.join(f.targetPath, 'src/feature.js'), 'utf8')
  f.controller.prompt = async (request, signal) => {
    f.calls.prompt.push(clone(request))
    const session = f.sessions.get(request.sessionId)
    const append = (type, data = {}) => { const seq = (session.events.at(-1)?.seq ?? 0) + 1; session.events.push({ seq, type, data }); return seq }
    append('turn/start', { turn: 1 })
    nativeUserSeq = append('user/message', { id: 'native-u-slow', role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content })
    append('tool/call', { callId: 'c-slow', name: 'read', arguments: { file_path: 'src/feature.js' } })
    append('tool/result', { callId: 'c-slow', message: { toolCallId: 'c-slow', content: [{ type: 'text', text: source }] } })
    setTimeout(() => {
      finished = true
      append('assistant/message', { message: { content: [{ type: 'text', text: 'VERDICT=deviation\nEVIDENCE=src/feature.js 已读取\nFINDING=REQ-001 缺测试输出' }] } })
      append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    }, 140)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ accepted: true }), 1000)
      signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')) }, { once: true })
    })
  }
  const first = await f.service.observe(f.target, { timeoutMs: 60 })
  assert.equal(finished, false)
  assert.equal(first.status, 'unavailable')
  assert.equal(first.reason, 'supervisor-turn-timeout')
  const key = 'executor:' + f.target.id + '@' + fs.realpathSync(f.targetPath)
  const timeoutTurns = f.service.relation(key).turns
  assert.equal(timeoutTurns.length, 1)
  assert.equal(timeoutTurns[0].requestId, f.calls.prompt[0].requestId)
  assert.equal(timeoutTurns[0].status, 'timeout')
  assert.equal(timeoutTurns[0].rawVerdict, undefined)
  assert.ok(timeoutTurns[0].supervisorAfterSeq < nativeUserSeq, 'budget-expired prompt must not read past abort to advance the cursor')
  assert.equal(f.calls.compactNow.length, 0)

  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(finished, true)
  const second = await f.service.observe(f.target, { followUp: true, timeoutMs: 500 })
  assert.equal(second.status, 'deviation')
  assert.equal(f.calls.prompt.length, 1, 'recovery must read the native window rather than prompt again')
  const afterTurns = f.service.relation(key).turns
  assert.equal(afterTurns.length, 1)
  assert.equal(afterTurns[0].requestId, timeoutTurns[0].requestId)
  assert.equal(f.calls.compactNow.length, 1)
})

test('an accepted prompt with a transient first history read failure recovers within budget without re-prompting', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const originalEvents = f.controller.events
  let failedOnce = false
  f.controller.events = async (request, signal) => {
    if (!failedOnce && f.calls.prompt.length > 0 && request.address.sessionId === 'supervisor-1') {
      failedOnce = true
      throw Error('transient first read failure')
    }
    return originalEvents(request, signal)
  }
  const result = await f.service.observe(f.target, { timeoutMs: 500 })
  assert.equal(failedOnce, true)
  assert.equal(result.status, 'deviation')
  assert.equal(f.calls.prompt.length, 1)
  const { turns } = f.service.relation('executor:' + f.target.id + '@' + fs.realpathSync(f.targetPath))
  assert.equal(turns.length, 1)
  assert.equal(turns[0].status, 'deviation')
})

test('a persistent post-accept read outage leaves a traceable unverified window and later recovers natively without re-prompting', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const originalEvents = f.controller.events
  let outage = true
  f.controller.events = async (request, signal) => {
    if (outage && f.calls.prompt.length > 0 && request.address.sessionId === 'supervisor-1') throw Error('history outage')
    return originalEvents(request, signal)
  }
  const first = await f.service.observe(f.target, { timeoutMs: 40, pollMs: 5 })
  assert.equal(first.status, 'unavailable')
  assert.equal(f.calls.prompt.length, 1)
  const key = 'executor:' + f.target.id + '@' + fs.realpathSync(f.targetPath)
  const pending = f.service.relation(key).turns
  assert.equal(pending.length, 1)
  assert.equal(pending[0].requestId, f.calls.prompt[0].requestId)
  assert.ok(Number.isSafeInteger(pending[0].supervisorBaselineSeq))
  assert.equal(pending[0].supervisorAfterSeq, pending[0].supervisorBaselineSeq, 'unread native history must not fabricate a message cursor')
  assert.equal(pending[0].rawVerdict, undefined)
  assert.equal(pending[0].response, undefined)
  outage = false
  const second = await f.service.observe(f.target, { followUp: true, timeoutMs: 500 })
  assert.equal(second.status, 'deviation')
  assert.equal(f.calls.prompt.length, 1, 'native window already exists; do not send a duplicate prompt')
  const after = f.service.relation(key).turns
  assert.equal(after.length, 1)
  assert.equal(after[0].requestId, pending[0].requestId)
})

test('an earlier turn after baseline but before the native request message never ends or grounds this request', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  f.controller.prompt = async request => {
    f.calls.prompt.push(clone(request))
    const session = f.sessions.get(request.sessionId)
    session.events.push(
      { seq: 1, type: 'turn/start', data: { turn: 99 } },
      { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'VERDICT=aligned\nEVIDENCE=stale other turn' }] } } },
      { seq: 3, type: 'turn/end', data: { turn: 99, reason: { kind: 'completed' } } },
      { seq: 4, type: 'turn/start', data: { turn: 100 } },
      { seq: 5, type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content } },
    )
    return { accepted: true }
  }
  const result = await f.service.observe(f.target, { timeoutMs: 60, pollMs: 5 })
  assert.equal(result.status, 'unavailable')
  assert.equal(result.reason, 'supervisor-turn-timeout')
  assert.equal(result.rawVerdict, undefined)
  assert.equal(f.calls.compactNow.length, 0)
  const { turns } = f.service.relation('executor:' + f.target.id + '@' + fs.realpathSync(f.targetPath))
  assert.equal(turns.length, 1)
  assert.equal(turns[0].rawVerdict, undefined)
})

test('a non-user or altered-content user/message with matching rpcId never fabricates prompt receipt', async t => {
  for (const variant of ['source', 'content']) {
    const f = makeFixture()
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
    const source = fs.readFileSync(path.join(f.targetPath, 'src/feature.js'), 'utf8')
    f.controller.prompt = async request => {
      f.calls.prompt.push(clone(request))
      const session = f.sessions.get(request.sessionId)
      session.events.push(
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: variant === 'source' ? 'plugin' : 'user', rpcId: request.requestId }, content: variant === 'content' ? [{ type: 'text', text: 'forged' }] : request.content } },
        { seq: 3, type: 'tool/call', data: { callId: 'fr', name: 'read', arguments: { file_path: 'src/feature.js' } } },
        { seq: 4, type: 'tool/result', data: { callId: 'fr', message: { content: [{ type: 'text', text: source }] } } },
        { seq: 5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'VERDICT=aligned\nEVIDENCE=read' }] } } },
        { seq: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      )
      return { accepted: true }
    }
    const result = await f.service.observe(f.target, { timeoutMs: 50, pollMs: 5 })
    assert.equal(result.status, 'unavailable', variant)
    assert.equal(result.rawVerdict, undefined, variant)
    assert.equal(f.calls.compactNow.length, 0, variant)
  }
})

test('external cancellation reaches native calls, stays distinguishable from budget timeout and never prompts after abort', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const external = new AbortController()
  let promptSignal = null
  let nativeUserSeq = null
  f.controller.prompt = (request, signal) => {
    f.calls.prompt.push(clone(request))
    promptSignal = signal
    const session = f.sessions.get(request.sessionId)
    session.events.push({ seq: 1, type: 'turn/start', data: {} })
    nativeUserSeq = 2
    session.events.push({ seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content } })
    return new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
    })
  }
  const originalEvents = f.controller.events
  f.controller.events = async (request, signal) => {
    if (signal?.aborted) throw signal.reason ?? Error('aborted')
    return originalEvents(request, signal)
  }
  setTimeout(() => external.abort(), 20)
  const started = Date.now()
  const result = await f.service.observe(f.target, { timeoutMs: 10_000, signal: external.signal, pollMs: 5 })
  assert.ok(Date.now() - started < 3000, 'external cancel must not wait for the 10s budget')
  assert.ok(promptSignal && promptSignal.aborted, 'combined signal must abort controller.prompt on external abort')
  assert.equal(result.status, 'unavailable')
  assert.equal(result.reason, 'supervisor-aborted')
  assert.equal(f.calls.compactNow.length, 0)
  const key = 'executor:' + f.target.id + '@' + fs.realpathSync(f.targetPath)
  const { turns } = f.service.relation(key)
  assert.equal(turns.length, 1)
  assert.equal(turns[0].reason, 'supervisor-aborted')
  assert.equal(turns[0].rawVerdict, undefined)
  assert.ok(turns[0].supervisorAfterSeq < nativeUserSeq, 'cursor stays at last known position without a post-abort read')
  const promptCount = f.calls.prompt.length
  const pre = new AbortController()
  pre.abort()
  const preResult = await f.service.observe(f.target, { timeoutMs: 10_000, signal: pre.signal })
  assert.equal(preResult.reason, 'supervisor-aborted')
  assert.equal(f.calls.prompt.length, promptCount, 'already-aborted caller signal must not prompt')
})

test('prompt, polling and compaction share one time budget instead of resetting timeoutMs per phase', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const delay = (ms, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? Error('aborted')) }, { once: true })
  })
  const originalPrompt = f.controller.prompt
  f.controller.prompt = async (request, signal) => {
    await delay(120, signal)
    return originalPrompt(request, signal)
  }
  let compactSignal = null
  f.services.compaction.compactNow = async (agent, signal) => {
    compactSignal = signal
    await delay(180, signal)
    return { compacted: true }
  }
  const started = Date.now()
  await f.service.observe(f.target, { timeoutMs: 200 })
  const elapsed = Date.now() - started
  assert.ok(compactSignal instanceof AbortSignal, 'compactNow must receive an AbortSignal')
  assert.ok(elapsed < 265, 'single budget must cap compaction to remaining time, observed ' + elapsed + 'ms')
})
test('a prior timed-out turn whose native turn already ended aborted is not re-polled forever and does not block a fresh prompt', async t => {
  const f = makeFixture({ timeoutMs: 60 })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const nativePrompt = f.controller.prompt
  const promptIds = []
  f.controller.prompt = async (request, signal) => {
    promptIds.push(request.requestId)
    if (promptIds.length === 1) {
      const session = f.sessions.get(request.sessionId)
      session.events.push(
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content } }
      )
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    return nativePrompt(request, signal)
  }
  const timedOut = await f.service.observe(f.target)
  assert.equal(timedOut.reason, 'supervisor-turn-timeout')
  f.agents.get('supervisor-1').status = 'idle'
  const session = f.sessions.get('supervisor-1')
  session.events.push({ seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } })
  const fresh = await f.service.observe(f.target, { followUp: true, timeoutMs: 500 })
  assert.equal(fresh.status, 'deviation')
  assert.equal(promptIds.length, 2, 'ended aborted turn may be followed by a fresh request')
  assert.equal(f.calls.prompt.length, 1, 'one real fixture prompt ran after the aborted window')
  assert.notEqual(f.service.relation(fresh.key).turns.at(-1).requestId, session.events[1].data.source.rpcId)
})
test('an accepted prompt without turn end keeps one prior requestId and window across timeout observations', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  f.controller.prompt = async request => {
    f.calls.prompt.push(clone(request))
    const session = f.sessions.get(request.sessionId)
    session.events.push(
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content } }
    )
    return { accepted: true }
  }
  const first = await f.service.observe(f.target, { timeoutMs: 30, pollMs: 2 })
  assert.equal(first.reason, 'supervisor-turn-timeout')
  const key = 'executor:' + f.target.id + '@' + fs.realpathSync(f.targetPath)
  const second = await f.service.observe(f.target, { followUp: true, timeoutMs: 30, pollMs: 2 })
  assert.equal(second.reason, 'supervisor-turn-timeout')
  assert.equal(f.calls.prompt.length, 1, 'open prior turn must not be prompted again')
  const turns = f.service.relation(key).turns
  assert.equal(turns.length, 1, 'prior identity and window must be updated in place')
  assert.deepEqual(turns.map(turn => turn.requestId), [f.calls.prompt[0].requestId])
})

test('cross-round recovery binds original prompt and target snapshot and never adopts an obsolete verdict', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const source = fs.readFileSync(path.join(f.targetPath, 'src/feature.js'), 'utf8')
  f.controller.prompt = async (request, signal) => {
    f.calls.prompt.push(clone(request))
    const session = f.sessions.get(request.sessionId)
    session.events.push(
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content } },
      { seq: 3, type: 'tool/call', data: { callId: 'old-read', name: 'read', arguments: { file_path: 'src/feature.js' } } },
      { seq: 4, type: 'tool/result', data: { callId: 'old-read', message: { content: [{ type: 'text', text: source }] } } }
    )
    setTimeout(() => session.events.push(
      { seq: 5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'VERDICT=deviation\nEVIDENCE=旧需求快照\nFINDING=obsolete' }] } } },
      { seq: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
    ), 60)
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  const first = await f.service.observe(f.target, { timeoutMs: 30, pollMs: 2 })
  assert.equal(first.reason, 'supervisor-turn-timeout')
  await new Promise(resolve => setTimeout(resolve, 80))
  const changedTarget = { ...f.target, requirement: { ...f.target.requirement, text: f.target.requirement.text + ' 新增联验验收标准。' } }
  const second = await f.service.observe(changedTarget, { followUp: true, timeoutMs: 200, pollMs: 5 })
  assert.equal(second.status, 'unverified')
  assert.equal(second.reason, 'supervisor-context-changed-deferred')
  assert.equal(second.rawVerdict, undefined)
  assert.equal(f.calls.prompt.length, 1, 'changed target defers safely without adopting or prompting on stale window')
  assert.equal(f.calls.compactNow.length, 0)
})

test('cross-round recovery rejects altered native prompt content even when turn completed', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const source = fs.readFileSync(path.join(f.targetPath, 'src/feature.js'), 'utf8')
  f.controller.prompt = async (request, signal) => {
    f.calls.prompt.push(clone(request))
    const session = f.sessions.get(request.sessionId)
    session.events.push(
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: [{ type: 'text', text: request.content[0].text + '\n篡改的附加指令' }] } },
      { seq: 3, type: 'tool/call', data: { callId: 'forged-r', name: 'read', arguments: { file_path: 'src/feature.js' } } },
      { seq: 4, type: 'tool/result', data: { callId: 'forged-r', message: { content: [{ type: 'text', text: source }] } } },
      { seq: 5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'VERDICT=deviation\nEVIDENCE=x\nFINDING=obsolete' }] } } },
      { seq: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
    )
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  await f.service.observe(f.target, { timeoutMs: 30, pollMs: 2 })
  const result = await f.service.observe(f.target, { followUp: true, timeoutMs: 100, pollMs: 5 })
  assert.notEqual(result.status, 'deviation')
  assert.equal(result.rawVerdict, undefined)
  assert.equal(f.calls.compactNow.length, 0)
})

test('turn/start fallback never crosses another user/message or another turn start', async t => {
  {
    const f = makeFixture()
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
    f.controller.prompt = async request => {
      f.calls.prompt.push(clone(request))
      f.sessions.get(request.sessionId).events.push(
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId: 'other-rpc' }, content: [{ type: 'text', text: 'other prompt' }] } },
        { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'VERDICT=deviation\nEVIDENCE=other\nFINDING=other finding' }] } } },
        { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
      )
      return { accepted: true }
    }
    const result = await f.service.observe(f.target, { timeoutMs: 40, pollMs: 3 })
    assert.equal(result.status, 'unavailable')
    assert.equal(result.rawVerdict, undefined)
    assert.equal(f.calls.compactNow.length, 0)
  }
  {
    const f = makeFixture()
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
    const source = fs.readFileSync(path.join(f.targetPath, 'src/feature.js'), 'utf8')
    f.controller.prompt = async request => {
      f.calls.prompt.push(clone(request))
      f.sessions.get(request.sessionId).events.push(
        { seq: 1, type: 'turn/start', data: {} },
        { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content } },
        { seq: 3, type: 'turn/start', data: {} },
        { seq: 4, type: 'tool/call', data: { callId: 'next-r', name: 'read', arguments: { file_path: 'src/feature.js' } } },
        { seq: 5, type: 'tool/result', data: { callId: 'next-r', message: { content: [{ type: 'text', text: source }] } } },
        { seq: 6, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'VERDICT=aligned\nEVIDENCE=next turn' }] } } },
        { seq: 7, type: 'turn/end', data: { reason: { kind: 'completed' } } }
      )
      return { accepted: true }
    }
    const result = await f.service.observe(f.target, { timeoutMs: 40, pollMs: 3 })
    assert.equal(result.status, 'unavailable')
    assert.equal(result.rawVerdict, undefined)
    assert.equal(f.calls.compactNow.length, 0)
  }
})

test('an accepted prompt whose native message appears late is never sent again on the next observation', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  f.controller.prompt = async request => {
    f.calls.prompt.push(clone(request))
    const session = f.sessions.get(request.sessionId)
    setTimeout(() => {
      session.events.push(
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content } }
      )
    }, 90)
    return { accepted: true }
  }
  const first = await f.service.observe(f.target, { timeoutMs: 30, pollMs: 2 })
  assert.equal(first.reason, 'supervisor-turn-timeout')
  await new Promise(resolve => setTimeout(resolve, 15))
  const second = await f.service.observe(f.target, { followUp: true, timeoutMs: 30, pollMs: 2 })
  assert.equal(f.calls.prompt.length, 1, 'accepted prompt whose message has not appeared yet must not be re-prompted')
  const key = 'executor:' + f.target.id + '@' + fs.realpathSync(f.targetPath)
  assert.deepEqual(f.service.relation(key).turns.map(turn => turn.requestId), [f.calls.prompt[0].requestId])
})

test('budget expiry after a late native completion never starts a grace read window or trusts post-timeout results', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const source = fs.readFileSync(path.join(f.targetPath, 'src/feature.js'), 'utf8')
  f.controller.prompt = async (request, signal) => {
    f.calls.prompt.push(clone(request))
    const session = f.sessions.get(request.sessionId)
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
      session.events.push(
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content } },
        { seq: 3, type: 'tool/call', data: { callId: 'late-r', name: 'read', arguments: { file_path: 'src/feature.js' } } },
        { seq: 4, type: 'tool/result', data: { callId: 'late-r', message: { content: [{ type: 'text', text: source }] } } },
        { seq: 5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'VERDICT=deviation\nEVIDENCE=late\nFINDING=post-timeout' }] } } },
        { seq: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
      )
      reject(signal.reason ?? new Error('aborted'))
    }, { once: true }))
  }
  const result = await f.service.observe(f.target, { timeoutMs: 30, pollMs: 2 })
  assert.equal(result.status, 'unavailable')
  assert.equal(result.reason, 'supervisor-turn-timeout')
  assert.equal(result.rawVerdict, undefined)
  assert.equal(f.calls.compactNow.length, 0)
})

test('context-change deferral keeps the prior window recoverable when the target requirement returns', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const source = fs.readFileSync(path.join(f.targetPath, 'src/feature.js'), 'utf8')
  let gateOpen = false
  f.controller.prompt = async (request, signal) => {
    f.calls.prompt.push(clone(request))
    const session = f.sessions.get(request.sessionId)
    session.events.push(
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content } }
    )
    const timer = setInterval(() => {
      if (!gateOpen) return
      if (session.events.some(event => event.type === 'turn/end')) { clearInterval(timer); return }
      session.events.push(
        { seq: 3, type: 'tool/call', data: { callId: 'orig-r', name: 'read', arguments: { file_path: 'src/feature.js' } } },
        { seq: 4, type: 'tool/result', data: { callId: 'orig-r', message: { content: [{ type: 'text', text: source }] } } },
        { seq: 5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'VERDICT=deviation\nEVIDENCE=orig\nFINDING=orig-window-recovered' }] } } },
        { seq: 6, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
      )
    }, 5)
    timer.unref()
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  const first = await f.service.observe(f.target, { timeoutMs: 30, pollMs: 2 })
  assert.equal(first.reason, 'supervisor-turn-timeout')
  const changed = structuredClone(f.target)
  changed.requirement.text = '临时变更的需求'
  const deferred = await f.service.observe(changed, { timeoutMs: 60, pollMs: 3 })
  assert.equal(deferred.status, 'unverified')
  assert.equal(deferred.reason, 'supervisor-context-changed-deferred')
  assert.equal(f.calls.prompt.length, 1)
  gateOpen = true
  const recovered = await f.service.observe(f.target, { timeoutMs: 200, pollMs: 5 })
  assert.equal(recovered.status, 'deviation')
  assert.equal(f.calls.prompt.length, 1, 'original native turn still grounds the relation after deferral')
  assert.equal(f.service.relation(recovered.key).turns.at(-1).requestId, f.calls.prompt[0].requestId)
})

test('a context-changed prior window that already ended is closed unadopted and next observe sends a fresh request', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const source = fs.readFileSync(path.join(f.targetPath, 'src/feature.js'), 'utf8')
  f.controller.prompt = async (request) => {
    f.calls.prompt.push(clone(request))
    const session = f.sessions.get(request.sessionId)
    const push = (type, data) => session.events.push({ seq: (session.events.at(-1)?.seq ?? 0) + 1, type, data })
    const turn = session.events.filter(event => event.type === 'turn/start').length + 1
    push('turn/start', { turn })
    push('user/message', { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content })
    if (f.calls.prompt.length > 1) {
      push('tool/call', { callId: 'fresh-r', name: 'read', arguments: { file_path: 'src/feature.js' } })
      push('tool/result', { callId: 'fresh-r', message: { content: [{ type: 'text', text: source }] } })
      push('assistant/message', { message: { content: [{ type: 'text', text: 'VERDICT=deviation\nEVIDENCE=新需求已重读\nFINDING=fresh-target-verdict' }] } })
      push('turn/end', { turn, reason: { kind: 'completed' } })
    }
    return { accepted: true }
  }
  const first = await f.service.observe(f.target, { timeoutMs: 30, pollMs: 2 })
  assert.equal(first.reason, 'supervisor-turn-timeout')
  const firstRequestId = f.calls.prompt[0].requestId
  const session = f.sessions.get(first.sessionId)
  session.events.push(
    { seq: session.events.at(-1).seq + 1, type: 'tool/call', data: { callId: 'old-r', name: 'read', arguments: { file_path: 'src/feature.js' } } },
    { seq: session.events.at(-1).seq + 2, type: 'tool/result', data: { callId: 'old-r', message: { content: [{ type: 'text', text: source }] } } },
    { seq: session.events.at(-1).seq + 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'VERDICT=deviation\nEVIDENCE=旧快照\nFINDING=must-not-apply' }] } } },
    { seq: session.events.at(-1).seq + 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
  )
  const changed = structuredClone(f.target)
  changed.requirement.text = 'REQ-001 永久变更为另一份需求'
  const deferred = await f.service.observe(changed, { timeoutMs: 60, pollMs: 2 })
  assert.equal(deferred.status, 'unverified')
  assert.equal(deferred.reason, 'supervisor-context-changed-deferred')
  assert.equal(deferred.rawVerdict, undefined)
  assert.equal(f.calls.prompt.length, 1, 'do not prompt in the same call that discovers the ended prior window')
  const key = 'executor:' + f.target.id + '@' + fs.realpathSync(f.targetPath)
  const closed = f.service.relation(key).turns.at(-1)
  assert.equal(closed.requestId, firstRequestId)
  assert.equal(closed.status, 'unverified')
  for (let index = 0; index < 3; index += 1) {
    const next = await f.service.observe(changed, { timeoutMs: 100, pollMs: 2 })
    assert.notEqual(next.reason, 'supervisor-context-changed-deferred')
  }
  assert.equal(f.calls.prompt.length, 4)
  assert.notEqual(f.calls.prompt[1].requestId, firstRequestId)
  assert.ok(!f.calls.prompt.slice(1).some(call => call.requestId === firstRequestId))
})

test('prompt abort followed by throw performs no history read after the signal aborted', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const ext = new AbortController()
  const baseEvents = f.controller.events.bind(f.controller)
  let promptAborted = false
  let readsAfterAbort = 0
  f.controller.events = async (...args) => {
    if (promptAborted) readsAfterAbort += 1
    return baseEvents(...args)
  }
  f.controller.prompt = async (request, signal) => {
    f.calls.prompt.push(clone(request))
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
      promptAborted = true
      reject(signal.reason ?? new Error('aborted'))
    }, { once: true }))
  }
  setTimeout(() => ext.abort(new Error('caller-cancel')), 15)
  const result = await f.service.observe(f.target, { timeoutMs: 500, signal: ext.signal, pollMs: 2 })
  assert.equal(result.status, 'unavailable')
  assert.equal(result.reason, 'supervisor-aborted')
  assert.equal(readsAfterAbort, 0, 'aborted prompt must not trigger an extra out-of-budget events read')
})

test('changing a read file during supervisor compaction defers the stale verdict and requires a fresh read', async t => {
  const f = makeFixture({
    reply: count => count === 1
      ? 'VERDICT=deviation\nEVIDENCE=已读 src/feature.js\nFINDING=REQ-001 缺测试输出'
      : 'VERDICT=aligned\nEVIDENCE=重读最新 src/feature.js\n',
  })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const targetBefore = clone(f.sessions.get(f.target.id).events)
  const compact = f.services.compaction.compactNow
  f.services.compaction.compactNow = async (...args) => {
    const result = await compact(...args)
    if (f.calls.compactNow.length === 1) {
      fs.writeFileSync(path.join(f.targetPath, 'src/feature.js'), 'export function delivered() { return "REQ-001 updated with verified test output" }\n')
    }
    return result
  }
  const first = await f.service.observe(f.target)
  assert.deepEqual(f.sessions.get(f.target.id).events, targetBefore)
  assert.equal(first.status, 'unverified')
  assert.equal(first.reason, 'supervisor-context-changed-deferred')
  assert.equal(first.rawVerdict, 'deviation')
  assert.equal(first.targetUnchangedDuringCompaction, true)
  assert.equal(first.compression.compacted, true)
  const savedTurn = f.service.relation(first.key).turns.at(-1)
  assert.equal(savedTurn.status, 'unverified')
  assert.equal(savedTurn.reason, 'supervisor-context-changed-deferred')

  const second = await f.service.observe(f.target, { followUp: true })
  assert.equal(f.calls.prompt.length, 2)
  assert.equal(second.sessionId, first.sessionId)
  assert.equal(second.status, 'aligned')
  assert.match(f.calls.prompt[1].content[0].text, /上一轮.*未核实/)
})

test('appending a line, changing one of multiple read files, deleting, or replacing with an internal symlink during compaction all defer', async t => {
  for (const mode of ['append', 'second-file', 'delete', 'internal-symlink']) {
    const f = makeFixture({ readPaths: mode === 'second-file' ? ['src/feature.js', 'src/helper.js'] : ['src/feature.js'] })
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
    const featurePath = path.join(f.targetPath, 'src/feature.js')
    const helperPath = path.join(f.targetPath, 'src/helper.js')
    const original = fs.readFileSync(featurePath, 'utf8')
    if (mode === 'second-file') fs.writeFileSync(helperPath, 'export const helperValue = "HELPER-OK-1234"\n')
    const compact = f.services.compaction.compactNow
    f.services.compaction.compactNow = async (...args) => {
      const result = await compact(...args)
      if (mode === 'append') fs.writeFileSync(featurePath, original + '// appended after read\n')
      if (mode === 'second-file') fs.writeFileSync(helperPath, 'export const helperValue = "HELPER-CHANGED"\n')
      if (mode === 'delete') fs.unlinkSync(featurePath)
      if (mode === 'internal-symlink') {
        const copyPath = path.join(f.targetPath, 'src/feature-copy.js')
        fs.writeFileSync(copyPath, original)
        fs.unlinkSync(featurePath)
        fs.symlinkSync(copyPath, featurePath)
      }
      return result
    }
    const result = await f.service.observe(f.target)
    assert.equal(result.status, 'unverified', mode)
    assert.equal(result.reason, 'supervisor-context-changed-deferred', mode)
    assert.equal(result.targetUnchangedDuringCompaction, true, mode)
    assert.equal(result.compression.compacted, true, mode)
  }
})

test('replacing a read file with an escaping symlink during compaction keeps read-outside-target', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const featurePath = path.join(f.targetPath, 'src/feature.js')
  const outsidePath = path.join(f.root, 'outside.js')
  fs.writeFileSync(outsidePath, fs.readFileSync(featurePath, 'utf8'))
  const compact = f.services.compaction.compactNow
  f.services.compaction.compactNow = async (...args) => {
    const result = await compact(...args)
    fs.unlinkSync(featurePath)
    fs.symlinkSync(outsidePath, featurePath)
    return result
  }
  const result = await f.service.observe(f.target)
  assert.equal(result.status, 'unverified')
  assert.equal(result.reason, 'read-outside-target')
  assert.equal(result.pathViolation, true)
})

test('unchanged read file during compaction keeps aligned and deviation even if an unrelated file changes', async t => {
  for (const verdict of ['aligned', 'deviation']) {
    const f = makeFixture({ reply: `VERDICT=${verdict}\nEVIDENCE=已读 src/feature.js\n${verdict === 'deviation' ? 'FINDING=REQ-001 缺测试输出' : ''}` })
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
    const compact = f.services.compaction.compactNow
    f.services.compaction.compactNow = async (...args) => {
      const result = await compact(...args)
      fs.writeFileSync(path.join(f.targetPath, 'src/unrelated.js'), 'export const untouched = true\n')
      return result
    }
    const result = await f.service.observe(f.target)
    assert.equal(result.status, verdict)
    assert.equal(result.reason, null)
    assert.equal(result.targetUnchangedDuringCompaction, true)
    assert.equal(result.compression.compacted, true)
  }
})

test('compaction abort or missing receipt takes precedence over file changes during compaction', async t => {
  {
    const f = makeFixture()
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
    const ext = new AbortController()
    const compact = f.services.compaction.compactNow
    f.services.compaction.compactNow = async (...args) => {
      const result = await compact(...args)
      fs.writeFileSync(path.join(f.targetPath, 'src/feature.js'), 'export function delivered() { return "changed" }\n')
      ext.abort(new Error('cancel-after-compact'))
      return result
    }
    const result = await f.service.observe(f.target, { signal: ext.signal })
    assert.equal(result.status, 'unavailable')
    assert.equal(result.reason, 'supervisor-aborted')
  }
  {
    const f = makeFixture()
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
    f.services.compaction.compactNow = async () => {
      fs.writeFileSync(path.join(f.targetPath, 'src/feature.js'), 'export function delivered() { return "changed" }\n')
      return null
    }
    const result = await f.service.observe(f.target)
    assert.equal(result.status, 'unverified')
    assert.equal(result.reason, 'supervisor-compaction-unverified')
  }
})

test('same-size edits and edits after 16 KiB during compaction defer with bounded sync file reads', async t => {
  for (const mode of ['same-size', 'after-16kib']) {
    const f = makeFixture({ readPaths: [mode === 'same-size' ? 'src/feature.js' : 'src/large.js'] })
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
    const featurePath = path.join(f.targetPath, 'src/feature.js')
    const largePath = path.join(f.targetPath, 'src/large.js')
    fs.writeFileSync(featurePath, 'export function delivered() { return "REQ-001 check has no test output" }\n// xx yy\n')
    fs.writeFileSync(largePath, 'export function largeFeature() { return "LARGE-OK" }\n' + '// pad-0123456789abcdef\n'.repeat(2000))
    const compact = f.services.compaction.compactNow
    f.services.compaction.compactNow = async (...args) => {
      const result = await compact(...args)
      if (mode === 'same-size') {
        const original = fs.readFileSync(featurePath, 'utf8')
        const updated = original.replace('xx yy', 'aa bb')
        assert.notEqual(updated, original)
        assert.equal(Buffer.byteLength(updated), Buffer.byteLength(original))
        fs.writeFileSync(featurePath, updated)
      } else {
        const fd = fs.openSync(largePath, 'r+')
        try { fs.writeSync(fd, Buffer.from('X'.repeat(32)), 0, 32, 20 * 1024) } finally { fs.closeSync(fd) }
      }
      return result
    }
    const bytesReadByFd = new Map()
    const openTargetFds = new Set()
    const canonicalTarget = fs.realpathSync(f.targetPath)
    const originalOpenSync = fs.openSync
    const originalCloseSync = fs.closeSync
    const originalReadSync = fs.readSync
    fs.openSync = function (p, ...rest) {
      const fd = originalOpenSync.call(this, p, ...rest)
      if (typeof p === 'string' && path.resolve(p).startsWith(canonicalTarget + path.sep)) {
        openTargetFds.add(fd)
        bytesReadByFd.set(fd, 0)
      }
      return fd
    }
    fs.closeSync = function (fd) {
      openTargetFds.delete(fd)
      return originalCloseSync.call(this, fd)
    }
    fs.readSync = function (fd, ...rest) {
      const count = originalReadSync.call(this, fd, ...rest)
      if (openTargetFds.has(fd)) bytesReadByFd.set(fd, (bytesReadByFd.get(fd) ?? 0) + count)
      return count
    }
    let result
    try { result = await f.service.observe(f.target) } finally {
      fs.openSync = originalOpenSync
      fs.closeSync = originalCloseSync
      fs.readSync = originalReadSync
    }
    assert.ok(bytesReadByFd.size > 0 && Math.max(...bytesReadByFd.values()) <= 16 * 1024, `${mode}: sync file reads must stay bounded: ${JSON.stringify([...bytesReadByFd.values()])}`)
    assert.equal(result.status, 'unverified', mode)
    assert.equal(result.reason, 'supervisor-context-changed-deferred', mode)
    assert.equal(result.evidence.grounded, true, `${mode}: bounded fingerprint recheck alone still matches`)
  }
})


test('caller cancellation while compactNow rejects saves supervisor-aborted marker and resumes without re-prompting', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const ext = new AbortController()
  const nativeCompact = f.services.compaction.compactNow
  let cancelledCompacts = 0
  f.services.compaction.compactNow = async (agent, signal) => {
    cancelledCompacts += 1
    ext.abort(new Error('caller-cancel-during-compact'))
    throw signal?.reason ?? new Error('compaction aborted')
  }
  const key = 'executor:' + f.target.id + '@' + fs.realpathSync(f.targetPath)
  const cancelled = await f.service.observe(f.target, { signal: ext.signal })
  assert.equal(cancelled.status, 'unavailable')
  assert.equal(cancelled.reason, 'supervisor-aborted')
  assert.equal(cancelledCompacts, 1)
  assert.equal(f.calls.prompt.length, 1)
  const saved = f.service.relation(key).turns.at(-1)
  assert.equal(saved.status, 'unavailable')
  assert.equal(saved.reason, 'supervisor-aborted')
  assert.equal(saved.requestId, f.calls.prompt[0].requestId)
  const targetSeqBeforeRecovery = f.sessions.get(f.target.id).events.length

  f.services.compaction.compactNow = nativeCompact
  const recovered = await f.service.observe(f.target)
  assert.equal(recovered.status, 'deviation')
  assert.equal(f.calls.prompt.length, 1, 'recovering after compaction cancel must not resend the prompt')
  assert.equal(f.calls.create.length, 1, 'recovery reuses the same supervisor session')
  assert.equal(f.sessions.get(f.target.id).events.length, targetSeqBeforeRecovery, 'target history is never compacted during recovery')
})

test('caller cancellation while compactNow returns normally still saves supervisor-aborted marker and does not adopt verdict', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const ext = new AbortController()
  const nativeCompact = f.services.compaction.compactNow
  f.services.compaction.compactNow = async (agent, signal) => {
    const result = await nativeCompact(agent, signal)
    ext.abort(new Error('caller-cancel-after-compact'))
    return result
  }
  const key = 'executor:' + f.target.id + '@' + fs.realpathSync(f.targetPath)
  const cancelled = await f.service.observe(f.target, { signal: ext.signal })
  assert.equal(cancelled.status, 'unavailable')
  assert.equal(cancelled.reason, 'supervisor-aborted')
  assert.equal(f.calls.prompt.length, 1)
  const saved = f.service.relation(key).turns.at(-1)
  assert.equal(saved.status, 'unavailable')
  assert.equal(saved.reason, 'supervisor-aborted')
  assert.equal(saved.requestId, f.calls.prompt[0].requestId)

  f.services.compaction.compactNow = nativeCompact
  const recovered = await f.service.observe(f.target)
  assert.equal(recovered.status, 'deviation')
  assert.equal(f.calls.prompt.length, 1, 'recovering after normal-returning compactNow under cancel must not resend')
  assert.equal(f.calls.create.length, 1)
})
test('compaction budget expiry is recorded as timeout and the completed window stays recoverable without re-prompting', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const nativeCompact = f.services.compaction.compactNow
  let compactAttempts = 0
  f.services.compaction.compactNow = (agent, signal) => new Promise((resolve, reject) => {
    compactAttempts += 1
    const timer = setTimeout(() => {
      reject(new Error('unexpected compaction completion after budget'))
    }, 2000)
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('compaction aborted')) }, { once: true })
  })
  const key = 'executor:' + f.target.id + '@' + fs.realpathSync(f.targetPath)
  const timedOut = await f.service.observe(f.target, { timeoutMs: 400, pollMs: 2 })
  assert.equal(timedOut.status, 'timeout')
  assert.equal(timedOut.reason, 'supervisor-turn-timeout')
  assert.equal(timedOut.compression?.compacted, false)
  assert.equal(compactAttempts, 1, 'timeout happened inside supervisor compaction, after the prompt window had already ended')
  const saved = f.service.relation(key).turns.at(-1)
  assert.equal(saved.status, 'timeout')
  assert.equal(saved.reason, 'supervisor-turn-timeout')
  assert.equal(f.calls.prompt.length, 1)

  f.services.compaction.compactNow = nativeCompact
  const recovered = await f.service.observe(f.target, { timeoutMs: 500, pollMs: 2 })
  assert.equal(recovered.status, 'deviation')
  assert.equal(f.calls.prompt.length, 1, 'recovering a completed window after compaction timeout must not resend the prompt')
  assert.equal(f.calls.compactNow.length, 1, 'recovery compacts only the supervisor session after a fresh verified pass')
})

test('unfinished prior window under context change cannot defer forever and times out without reprompt or forced turn end', async t => {
  let clock = 1_000_000
  const f = makeFixture({ now: () => clock })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  f.controller.prompt = async request => {
    f.calls.prompt.push(clone(request))
    const session = f.sessions.get(request.sessionId)
    session.events.push(
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content } },
    )
    return { accepted: true }
  }
  const key = 'executor:' + f.target.id + '@' + fs.realpathSync(f.targetPath)
  const first = await f.service.observe(f.target, { timeoutMs: 20, pollMs: 2 })
  assert.equal(first.reason, 'supervisor-turn-timeout')
  const changed = { ...f.target, requirement: { ...f.target.requirement, text: f.target.requirement.text + ' 新增验收要求。' } }

  clock += 5
  const deferred1 = await f.service.observe(changed, { timeoutMs: 30, pollMs: 2 })
  assert.equal(deferred1.status, 'unverified')
  assert.equal(deferred1.reason, 'supervisor-context-changed-deferred')
  clock += 15
  const deferred2 = await f.service.observe(changed, { timeoutMs: 30, pollMs: 2 })
  assert.equal(deferred2.reason, 'supervisor-context-changed-deferred', 'within the bounded grace the old unfinished window still defers safely')
  assert.equal(f.calls.prompt.length, 1)

  clock += 20
  const expired = await f.service.observe(changed, { timeoutMs: 30, pollMs: 2 })
  assert.notEqual(expired.reason, 'supervisor-context-changed-deferred', 'an endlessly unfinished old window must stop deferring after its grace budget')
  assert.equal(expired.reason, 'supervisor-turn-timeout')
  assert.equal(expired.prompted, false)
  assert.equal(f.calls.prompt.length, 1, 'never resend while the old window is still open')
  assert.ok(!f.sessions.get('supervisor-1').events.some(event => event.type === 'turn/end'), 'never force-terminate the old native turn')
  assert.equal(f.service.relation(key).turns.at(-1).reason, 'supervisor-turn-timeout')

  clock += 500
  const again = await f.service.observe(changed, { timeoutMs: 30, pollMs: 2 })
  assert.equal(again.reason, 'supervisor-turn-timeout', 'later patrols must not re-enter indefinite deferral')
  assert.equal(f.calls.prompt.length, 1)
})

test('supervision titles follow the current issue on reuse and never rename the target', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const names = []
  f.controller.rename = async request => names.push(request)
  await f.service.observe(f.target)
  f.target.evidenceContext.issueKey = 'github.com/acme-org/service#23'
  await f.service.observe(f.target)
  assert.deepEqual(names, [22, 23].map(number => ({ sessionId: 'supervisor-1', title: `监督 · service · #${number}` })))
})

test('owner supervision displays the bound repository and active numbers once', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const names = []
  f.controller.rename = async request => names.push(request.title)
  f.target.role = 'repo-owner'
  f.target.evidenceContext = { repoName: 'Service', issueKeys: ['github.com/acme/service#22', 'github.com/acme/service#23'] }
  await f.service.observe(f.target)
  await f.service.observe(f.target)
  assert.deepEqual(names, ['监督 · Service · #22、#23'])
})

function patrolFixture(t, stream) {
  const f = makeFixture({ selection: () => ({ ...SELECTION, reasoningEffort: 'low' }) })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  f.services.llm = { stream }
  const events = f.sessions.get(f.target.id).events
  const line = fs.readFileSync(path.join(f.targetPath, 'src/feature.js'), 'utf8').trim()
  const readCall = { rootCallId: 'root', name: 'read', subCallId: 'read1', arguments: { file_path: 'src/feature.js' } }
  events.push({ seq: 4, type: 'tool/ptc-dispatch-start', data: readCall })
  events.push({ seq: 5, type: 'tool/ptc-dispatch', data: { ...readCall, isError: false,
    arguments: { file_path: 'src/feature.js' }, content: [{ type: 'text', text: '1: ' + line }] } })
  return { f, events, run: options => f.service.observe(f.target, { periodic: true, ...options }) }
}

test('automatic patrol uses one bounded tool-free request with verified lines only', async t => {
  const requests = []
  const { f, run, events } = patrolFixture(t, async function* (request) {
    requests.push(request)
    yield { type: 'text-delta', text: 'VERDICT=deviation\nEVIDENCE=1\nFINDING=REQ-001 missing test output' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  events[1].data.message.content[0].text = 'PRIVATE HISTORY'.repeat(10000)
  const result = await run()
  assert.equal(result.status, 'deviation', result.reason)
  assert.deepEqual(result.evidence.files, ['src/feature.js'])
  assert.equal(requests.length, 1)
  assert.equal(requests[0].reasoningEffort, 'low')
  assert.equal(requests[0].maxTokens, 1024)
  assert.equal(requests[0].tools?.length ?? 0, 0)
  const body = JSON.stringify(requests[0])
  assert.match(body, /export function delivered/)
  assert.doesNotMatch(body, /PRIVATE HISTORY|run_code|skill-catalog/)
  assert.ok(body.length < 16000)
  assert.equal(f.calls.create.length + f.calls.prompt.length + f.calls.compactNow.length, 0)
})

test('automatic patrol never trusts failed, stale or outside reads or launches an agent for missing proof', async t => {
  const { f, run, events } = patrolFixture(t, () => assert.fail('no model request'))
  const data = events.at(-1).data
  for (const diff of [{ rootCallId: 'other' }, { isError: true }, { arguments: { file_path: '../secret' } }, { content: [{ type: 'text', text: 'stale' }] }]) {
    events.at(-1).data = { ...data, ...diff }
    assert.equal((await run()).status, 'unverified')
  }
  assert.equal(f.calls.create.length, 0)
})

test('automatic timeout aborts a stalled stream and never retries via a native session', async t => {
  let signal
  const { f, run } = patrolFixture(t, request => {
    signal = request.signal
    return { async *[Symbol.asyncIterator]() { await new Promise(resolve => setTimeout(resolve, 100)) } }
  })
  assert.equal((await run({ timeoutMs: 25 })).reason, 'supervisor-turn-timeout')
  assert.ok(signal.aborted)
  assert.equal(f.calls.create.length, 0)
})

test('manual check accepts documented null only with stable verified reads, without claiming compression', async t => {
  const f = makeFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  f.services.compaction.compactNow = async () => null
  const result = await f.service.observe(f.target)
  assert.equal(result.status, 'deviation', result.reason)
  assert.equal(result.compression.compacted, false)
  assert.equal(result.compression.error, null)
})

test('automatic verdicts cannot cite an unknown file or survive file and target changes', async t => {
  let change
  const { f, run, events } = patrolFixture(t, async function* () {
    change()
    yield { type: 'text-delta', text: 'VERDICT=aligned\nEVIDENCE=' + id }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  let id = 2
  change = () => {}
  assert.equal((await run()).status, 'unverified')
  id = 1
  change = () => events.push({ seq: 6, type: 'turn/start', data: {} })
  assert.equal((await run()).status, 'unverified')
  change = () => fs.appendFileSync(path.join(f.targetPath, 'src/feature.js'), '// changed')
  assert.equal((await run()).status, 'unverified')
})

test('bounded fallback reads named source and role docs only, never symlinks or hidden files', async t => {
  const requests = []
  const { f, events, run } = patrolFixture(t, async function* (request) {
    requests.push(JSON.parse(request.messages[0].content[0].text))
    yield { type: 'text-delta', text: 'VERDICT=unreadable' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  events.pop()
  fs.writeFileSync(path.join(f.targetPath, 'README.md'), 'Role instructions')
  fs.writeFileSync(path.join(f.targetPath, '.private.js'), 'sensitive fixture')
  fs.symlinkSync(path.join(f.targetPath, '.private.js'), path.join(f.targetPath, 'link.js'))
  f.target.requirement.text = 'Check `src/feature.js`, `link.js` and `.private.js`.'
  await run()
  assert.deepEqual(requests[0].files.map(item => item.file), ['src/feature.js'])
  f.target.role = 'repo-owner'
  f.target.requirement.text = 'Check repository duties'
  await run()
  assert.deepEqual(requests[1].files.map(item => item.file), ['README.md'])
  assert.equal(f.calls.create.length, 0)
})

test('manual supervision validates the paired PTC read emitted by run_code', async t => {
  const f = makeFixture({ readMode: 'none' })
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const prompt = f.controller.prompt
  f.controller.prompt = async request => {
    const result = await prompt(request)
    const events = f.sessions.get(request.sessionId).events
    const data = { rootCallId: 'r', subCallId: 's', name: 'read', arguments: { file_path: 'src/feature.js' } }
    const text = fs.readFileSync(path.join(f.targetPath, 'src/feature.js'), 'utf8')
    events.splice(-2, 0, { type: 'tool/ptc-dispatch-start', data },
      { type: 'tool/ptc-dispatch', data: { ...data, isError: false, content: [{ type: 'text', text }] } })
    events.forEach((row, i) => { row.seq = i + 1 })
    return result
  }
  assert.equal((await f.service.observe(f.target)).status, 'deviation')
})

test('background output cap defers a partial verdict with legacy read receipts', async t => {
  let requested = false
  const { events, run } = patrolFixture(t, async function* () {
    requested = true
    yield { type: 'text-delta', text: 'VERDICT=aligned\nEVIDENCE=1' }
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  })
  const result = events.pop().data.content[0].text
  events.pop()
  events.push({ seq: 4, type: 'tool/call', data: { callId: 'r', name: 'read', arguments: { file_path: 'src/feature.js' } } },
    { seq: 5, type: 'tool/result', data: { callId: 'r', message: { content: [] }, result } })
  const observed = await run()
  assert.ok(requested)
  assert.equal(observed.status, 'unverified')
  assert.equal(observed.reason, 'patrol-incomplete')
})
