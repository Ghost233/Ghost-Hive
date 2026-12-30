import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { resumeManagement } from '../resume-management.mjs'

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

function withFakeGh(t) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-res-gh-'))
  const ghPath = path.join(binDir, 'gh')
  fs.writeFileSync(ghPath, [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(2)',
    "if (args[0] === 'pr' && args[1] === 'list') { process.stdout.write('[]'); process.exit(0) }",
    "if (args[0] === 'issue' && args[1] === 'view') { process.stdout.write(JSON.stringify({ state: 'OPEN', title: 'T', body: '', updatedAt: '2026-12-29T00:00:00Z' })); process.exit(0) }",
    "if (args[0] === 'api') { process.stdout.write(args.includes('user') ? 'alice\n' : '{}'); process.exit(0) }",
    "process.stdout.write('{}')",
  ].join('\n') + '\n', { mode: 0o755 })
  const saved = process.env.PATH
  const savedGlobal = process.env.GIT_CONFIG_GLOBAL
  const savedSystem = process.env.GIT_CONFIG_SYSTEM
  const savedNoSys = process.env.GIT_CONFIG_NOSYSTEM
  const savedProtocols = process.env.GIT_ALLOW_PROTOCOL
  process.env.GIT_ALLOW_PROTOCOL = 'file'
  process.env.PATH = binDir + path.delimiter + saved
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => {
    process.env.PATH = saved
    if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = savedGlobal
    if (savedSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = savedSystem
    if (savedNoSys === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = savedNoSys
    if (savedProtocols === undefined) delete process.env.GIT_ALLOW_PROTOCOL; else process.env.GIT_ALLOW_PROTOCOL = savedProtocols
    fs.rmSync(binDir, { recursive: true, force: true })
  })
}

function setupPlugin() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-res-plugin-'))
  const stateDir = path.join(dir, 'state')
  const wsA = path.join(dir, 'ws-a')
  const wsB = path.join(dir, 'ws-b')
  fs.mkdirSync(wsA, { recursive: true })
  fs.mkdirSync(wsB, { recursive: true })

  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const spaceA = hive.createSpace({ name: 'Space A' })
  hive.bindWorkspace({
    spaceId: spaceA.id,
    workspace: { id: 'ws-a', title: 'app-a', path: wsA },
    repoFacts: { gitRoot: wsA, repoName: 'app-a', remote: { name: 'origin', url: 'https://github.com/acme/app-a.git', host: 'github.com', owner: 'acme', repo: 'app-a' }, devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' }, account: { status: 'verified', login: 'alice', host: 'github.com' } },
  })
  const spaceB = hive.createSpace({ name: 'Space B' })
  hive.bindWorkspace({
    spaceId: spaceB.id,
    workspace: { id: 'ws-b', title: 'app-b', path: wsB },
    repoFacts: { gitRoot: wsB, repoName: 'app-b', remote: { name: 'origin', url: 'https://github.com/acme/app-b.git', host: 'github.com', owner: 'acme', repo: 'app-b' }, devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' }, account: { status: 'verified', login: 'alice', host: 'github.com' } },
  })
  hive.setManagerSession({ spaceId: spaceA.id, sessionId: 'mgr-a' })
  hive.setManagerSession({ spaceId: spaceB.id, sessionId: 'mgr-b' })

  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const refA = parseIssueReference('acme/app-a#1')
  const refB = parseIssueReference('acme/app-b#2')
  const iA = intakes.takeOver({ space: hive.getSpace(spaceA.id), ref: refA, issue: { url: refA.url, title: 'A', state: 'OPEN', labels: [], bodyExcerpt: '## 验收标准\n- [ ] 验证 A\n', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' }, sessionId: 'mgr-a', startRequested: true, queue: { ready: true, blockers: [] } }).record
  const iB = intakes.takeOver({ space: hive.getSpace(spaceB.id), ref: refB, issue: { url: refB.url, title: 'B', state: 'OPEN', labels: [], bodyExcerpt: '## 验收标准\n- [ ] 验证 B\n', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' }, sessionId: 'mgr-b', startRequested: true, queue: { ready: true, blockers: [] } }).record

  const executions = openExecutionStore(path.join(stateDir, 'executions.json'))
  const makeExec = (space, intake, sessionId, cwd) => {
    const { record } = executions.acquireSeat({
      space: hive.getSpace(space.id),
      intake,
      slot: { slotId: 'slot-' + intake.repoKey + '#' + intake.number, status: 'granted', issueKey: intake.repoKey + '#' + intake.number, spaceId: space.id, resources: [] },
    })
    return executions.update(record.id, draft => {
      draft.sessionId = sessionId
      draft.originalSessionId = sessionId
      draft.sessions = [{ sessionId, replaces: null, reason: 'initial', at: '2026-12-29T00:00:00Z' }]
      draft.worktreePath = cwd
      draft.branch = 'feat/' + sessionId
      draft.status = 'active'
      draft.deliveries = [{ id: 'd-' + sessionId, sessionId, status: 'observed', endKind: null, requestedAt: '2026-12-29T00:00:00Z' }]
    })
  }
  const rA = makeExec(spaceA, iA, 'exec-a', wsA)
  const rB = makeExec(spaceB, iB, 'exec-b', wsB)

  const noop = () => {}
  let source = null
  const disposers = []
  const stubs = {
    tools: { include(s) { source = s }, register: noop },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {
      list: () => [{ id: 'ws-a', path: wsA, sessionIds: ['mgr-a', 'exec-a'] }, { id: 'ws-b', path: wsB, sessionIds: ['mgr-b', 'exec-b'] }],
      get: id => ({ 'ws-a': { id: 'ws-a', path: wsA, sessionIds: ['mgr-a', 'exec-a'] }, 'ws-b': { id: 'ws-b', path: wsB, sessionIds: ['mgr-b', 'exec-b'] } }[id] ?? null),
    },
    workingDirectory: { get: agent => agent?.cwd ?? null },
    sessions: { get: () => null },
    commands: { register: noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name] ?? null,
    on: noop,
    emit: noop,
    reflect: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
    effect: install => { const d = install?.(); if (typeof d === 'function') disposers.push(d) },
  }
  apply(ctx, {
    stateDir,
    pollEnabled: false,
    capacity: 2,
    capacityDispatchOverride: async ({ entry }) => executions.getByIssue(entry.repoKey, entry.number),
    capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same' }),
  })
  return { source, spaceA, spaceB, rA, rB, wsA, wsB, executions, dispose: () => { while (disposers.length) { try { disposers.pop()() } catch {} } } }
}

test('hive_exclusive_resource tool coordinates cross-space phone locking, query, fair waiting, and release', async t => {
  withFakeGh(t)
  const fx = setupPlugin()
  t.after(fx.dispose)
  const { source, wsA, wsB, executions } = fx
  const agentA = { id: 'exec-a', cwd: wsA, session: { id: 'exec-a', header: { cwd: wsA } } }
  const agentB = { id: 'exec-b', cwd: wsB, session: { id: 'exec-b', header: { cwd: wsB } } }

  // Preserve existing progressive-discovery default count (6 tools for execution role).
  assert.equal(source.getAll(agentA).length, 6)
  assert.equal(source.get('hive_exclusive_resource', agentA), undefined)
  await source.get('hive_tools', agentA).execute({ group: 'resources' }, { agent: agentA })
  await source.get('hive_tools', agentB).execute({ group: 'resources' }, { agent: agentB })
  const toolA = source.get('hive_exclusive_resource', agentA)
  const toolB = source.get('hive_exclusive_resource', agentB)
  assert.ok(toolA, 'hive_exclusive_resource must be visible after loading resources group')
  assert.ok(toolB, 'hive_exclusive_resource must be visible after loading resources group')

  // Manager can load it via hive_tools({ group: 'resources' }).
  const mgr = { id: 'mgr-a', cwd: wsA, session: { id: 'mgr-a', header: { cwd: wsA } } }
  await source.get('hive_tools', mgr).execute({ group: 'lifecycle' }, { agent: mgr })
  await resumeManagement(source.get('hive_lifecycle', mgr), 'mgr-a', wsA)
  assert.equal(source.get('hive_exclusive_resource', mgr), undefined)
  await source.get('hive_tools', mgr).execute({ group: 'resources' }, { agent: mgr })
  assert.ok(source.get('hive_exclusive_resource', mgr))

  // Space A acquires phone-pixel.
  const holdA = await toolA.execute({ action: 'request', resourceId: 'android:pixel-9', reason: 'A 端登录' }, { agent: agentA })
  assert.equal(holdA.status, 'held')
  assert.equal(holdA.spaceId, executions.getBySession('exec-a', wsA).spaceId)

  // Space B requests the same phone -> waits cleanly.
  const waitB = await toolB.execute({ action: 'request', resourceId: 'android:pixel-9', reason: 'B 端扫码' }, { agent: agentB })
  assert.equal(waitB.status, 'waiting')
  assert.equal(waitB.position, 1)
  assert.equal(waitB.entry.sessionId, 'exec-b')
  assert.equal(waitB.conflicts[0].holder.redacted, true)
  assert.doesNotMatch(JSON.stringify(waitB), /exec-a|A 端登录/)
  assert.doesNotMatch(toolB.output.render({ action: 'request' }, waitB)[0].text, /exec-a|A 端登录/)

  // Cross-space release attempt from B must fail.
  await assert.rejects(
    () => toolB.execute({ action: 'release', resourceId: 'android:pixel-9' }, { agent: agentB }),
    /无权释放|不属于/
  )

  // Space A queries, then releases (preserveData defaults to true) -> B is automatically backfilled!
  const q = await toolA.execute({ action: 'query', resourceId: 'android:pixel-9' }, { agent: agentA })
  assert.equal(q.resources[0].holder.sessionId, 'exec-a')
  assert.equal(q.resources[0].queue.length, 1)
  assert.equal(q.resources[0].queue[0].position, 1)
  assert.doesNotMatch(JSON.stringify(q), /exec-b|B 端扫码/)
  assert.doesNotMatch(toolA.output.render({ action: 'query' }, q)[0].text, /exec-b|B 端扫码/)

  const rel = await toolA.execute({ action: 'release', resourceId: 'android:pixel-9' }, { agent: agentA })
  assert.equal(rel.released, true)
  assert.equal(rel.preserveData, true)
  assert.equal(rel.backfilled.length, 1)
  assert.equal(rel.backfilled[0].redacted, true)
  assert.equal(rel.backfilled[0].status, 'held')
  assert.doesNotMatch(JSON.stringify(rel), /exec-b|B 端扫码/)
  assert.doesNotMatch(toolA.output.render({ action: 'release' }, rel)[0].text, /exec-b|B 端扫码/)

  const after = await toolB.execute({ action: 'query', resourceId: 'android:pixel-9' }, { agent: agentB })
  assert.equal(after.resources[0].holder.sessionId, 'exec-b')
  assert.equal(after.resources[0].queue.length, 0)

  // Unregistered session cannot request, query, or release exclusive resources.
  const stranger = { id: 'stranger-1', cwd: wsA, session: { id: 'stranger-1', header: { cwd: wsA } } }
  await assert.rejects(
    () => toolA.execute({ action: 'query', resourceId: 'android:pixel-9' }, { agent: stranger }),
    /已登记的受管执行会话|正式参与会话/
  )
  await assert.rejects(
    () => toolA.execute({ action: 'request', resourceId: 'android:pixel-9' }, { agent: stranger }),
    /已登记的受管执行会话|正式参与会话/
  )
})

test('真实 apply 交叉回归：仅余一席跨资源不超发、正式参与者等待释席/占席/prompt 唤醒/防重派、换人与取消拦截', async t => {
  withFakeGh(t)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-res-cross-'))
  const stateDir = path.join(dir, 'state')
  const wsA = path.join(dir, 'ws-a')
  const wsB = path.join(dir, 'ws-b')
  const wsC = path.join(dir, 'ws-c')
  fs.mkdirSync(wsA, { recursive: true })
  fs.mkdirSync(wsB, { recursive: true })
  fs.mkdirSync(wsC, { recursive: true })

  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const bind = (name, wsId, repoName, mgrId) => {
    const sp = hive.createSpace({ name })
    hive.bindWorkspace({
      spaceId: sp.id,
      workspace: { id: wsId, title: repoName, path: path.join(dir, wsId) },
      repoFacts: {
        gitRoot: path.join(dir, wsId), repoName,
        remote: { name: 'origin', url: 'https://github.com/acme/' + repoName + '.git', host: 'github.com', owner: 'acme', repo: repoName },
        devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
      },
    })
    hive.setManagerSession({ spaceId: sp.id, sessionId: mgrId })
    return hive.getSpace(sp.id)
  }
  const spaceA = bind('Space A', 'ws-a', 'app-a', 'mgr-a')
  const spaceB = bind('Space B', 'ws-b', 'app-b', 'mgr-b')
  const spaceC = bind('Space C', 'ws-c', 'app-c', 'mgr-c')

  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const take = (space, num, mgrId) => {
    const ref = parseIssueReference('acme/' + space.repo.remote.repo + '#' + num)
    return intakes.takeOver({
      space, ref,
      issue: { url: ref.url, title: 'T' + num, state: 'OPEN', labels: [], bodyExcerpt: '## 验收标准\n- [ ] 完成验证 ' + num + '\n', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
      sessionId: mgrId, startRequested: true, queue: { ready: true, blockers: [] },
    }).record
  }
  const iA = take(spaceA, 1, 'mgr-a')
  const iB = take(spaceB, 2, 'mgr-b')
  const iC = take(spaceC, 3, 'mgr-c')

  const executions = openExecutionStore(path.join(stateDir, 'executions.json'))
  const makeExec = (space, intake, sessionId, cwd, released = false) => {
    const { record } = executions.acquireSeat({
      space, intake,
      slot: { slotId: 'slot-' + intake.repoKey + '#' + intake.number, status: 'granted', issueKey: intake.repoKey + '#' + intake.number, spaceId: space.id, resources: [] },
    })
    return executions.update(record.id, draft => {
      draft.sessionId = sessionId
      draft.originalSessionId = sessionId
      draft.sessions = [{ sessionId, replaces: null, reason: 'initial', at: '2026-12-29T00:00:00Z' }]
      draft.worktreePath = cwd
      draft.branch = 'feat/' + sessionId
      draft.baseCommit = 'abc123'
      draft.status = 'active'
      draft.deliveries = [{ id: 'd-' + sessionId, sessionId, status: 'observed', endKind: released ? 'completed' : null, requestedAt: '2026-12-29T00:00:00Z' }]
      if (released) {
        draft.seats[0].status = 'released'
        draft.seats[0].releasedAt = '2026-12-29T00:00:30Z'
        draft.seats[0].releaseReason = 'settled'
        draft.seats[0].releaseCount = 1
      }
    })
  }
  const rA = makeExec(spaceA, iA, 'exec-a', wsA, false)
  const rB = makeExec(spaceB, iB, 'exec-b', wsB, true)
  const rC = makeExec(spaceC, iC, 'exec-c', wsC, true)

  // Seed formal participants in participationStore (part-b on space B, part-b2 cancelled, part-c on space C).
  const { openParticipationStore } = await import('../../plugin/dsh-ghost-hive/lib/participation.js')
  const participations = openParticipationStore(path.join(stateDir, 'participations.json'))
  participations.saveIssue({
    issueKey: iB.repoKey + '#2', repoKey: iB.repoKey, number: 2, spaceId: spaceB.id,
    primaryExecutorSessionId: 'exec-b',
    assignments: [
      {
        assignmentId: 'pa-00000000000000b1', sessionId: 'part-b', workspaceId: 'ws-b', summaryOwnerSessionId: null,
        label: 'B端真机验证员', kind: 'participant', stepIds: ['S1.1'], apps: ['android'],
        contextMode: 'isolated', continuityReason: null, assignedBySessionId: 'exec-b', assignedByRole: 'execution',
        assignedAt: '2026-12-29T00:00:10Z', status: 'assigned',
        delivery: { requestId: 'hive-part-b1', status: 'delivered', deliveredAt: '2026-12-29T00:00:10Z', confirmedBy: 'prompt-accepted', userSeq: 1, error: null },
        receipts: {}, lastReport: null,
      },
      {
        assignmentId: 'pa-00000000000000b2', sessionId: 'part-b-cancel', workspaceId: 'ws-b', summaryOwnerSessionId: null,
        label: 'B端将取消验证员', kind: 'participant', stepIds: ['S1.2'], apps: ['ios'],
        contextMode: 'isolated', continuityReason: null, assignedBySessionId: 'exec-b', assignedByRole: 'execution',
        assignedAt: '2026-12-29T00:00:10Z', status: 'assigned',
        delivery: { requestId: 'hive-part-b2', status: 'delivered', deliveredAt: '2026-12-29T00:00:10Z', confirmedBy: 'prompt-accepted', userSeq: 1, error: null },
        receipts: {}, lastReport: null,
      },
    ],
    updatedAt: '2026-12-29T00:00:10Z',
  })
  participations.saveIssue({
    issueKey: iC.repoKey + '#3', repoKey: iC.repoKey, number: 3, spaceId: spaceC.id,
    primaryExecutorSessionId: 'exec-c',
    assignments: [
      {
        assignmentId: 'pa-00000000000000c1', sessionId: 'part-c', workspaceId: 'ws-c', summaryOwnerSessionId: null,
        label: 'C端真机验证员', kind: 'participant', stepIds: ['S1.1'], apps: ['ios'],
        contextMode: 'isolated', continuityReason: null, assignedBySessionId: 'exec-c', assignedByRole: 'execution',
        assignedAt: '2026-12-29T00:00:10Z', status: 'assigned',
        delivery: { requestId: 'hive-part-c1', status: 'delivered', deliveredAt: '2026-12-29T00:00:10Z', confirmedBy: 'prompt-accepted', userSeq: 1, error: null },
        receipts: {}, lastReport: null,
      },
    ],
    updatedAt: '2026-12-29T00:00:10Z',
  })

  const promptCalls = []
  const promptBehavior = new Map()
  const noop = () => {}
  let source = null
  const disposers = []
  const liveSessions = new Map([
    ['part-b', { id: 'part-b', header: { cwd: wsB }, snapshotEvents: () => [] }],
    ['part-b-cancel', { id: 'part-b-cancel', header: { cwd: wsB }, snapshotEvents: () => [] }],
    ['part-c', { id: 'part-c', header: { cwd: wsC }, snapshotEvents: () => [] }],
  ])
  const wsList = [
    { id: 'ws-a', path: wsA, sessionIds: ['mgr-a', 'exec-a'] },
    { id: 'ws-b', path: wsB, sessionIds: ['mgr-b', 'exec-b', 'part-b', 'part-b-cancel'] },
    { id: 'ws-c', path: wsC, sessionIds: ['mgr-c', 'exec-c', 'part-c'] },
  ]
  const stubs = {
    tools: { include(s) { source = s }, register: noop },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => wsList, get: id => wsList.find(w => w.id === id) ?? null },
    workingDirectory: { get: agent => agent?.cwd ?? null },
    sessions: { get: id => liveSessions.get(id) ?? null },
    sessionController: {
      prompt: async args => {
        promptCalls.push(args)
        const mode = promptBehavior.get(args.sessionId) ?? 'accept'
        if (mode === 'unknown') throw new Error('simulated transport drop')
        if (mode === 'reject') return { accepted: false }
        return { accepted: true, userSeq: promptCalls.length + 10 }
      },
      readEvents: async () => [],
      state: async () => ({ running: false, queue: [], pendingInput: [] }),
    },
    commands: { register: noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name] ?? null,
    on: noop, emit: noop, reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
    effect: install => { const d = install?.(); if (typeof d === 'function') disposers.push(d) },
  }

  // Capacity = 1: only 1 active execution/participant slot across the entire Host.
  apply(ctx, {
    stateDir,
    pollEnabled: false,
    capacity: 1,
    capacityDispatchOverride: async ({ entry }) => executions.getByIssue(entry.repoKey, entry.number),
    capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same' }),
  })
  t.after(() => { while (disposers.length) { try { disposers.pop()() } catch {} } })

  const mkAgent = (id, cwd) => ({ id, cwd, session: { id, header: { cwd } } })
  const mgrA = mkAgent('mgr-a', wsA)
  await source.get('hive_tools', mgrA).execute({ group: 'lifecycle' }, { agent: mgrA })
  await resumeManagement(source.get('hive_lifecycle', mgrA), 'mgr-a', wsA)

  const execA = mkAgent('exec-a', wsA)
  const partB = mkAgent('part-b', wsB)
  const partBCancel = mkAgent('part-b-cancel', wsB)
  const partC = mkAgent('part-c', wsC)
  for (const ag of [execA, partB, partBCancel, partC]) {
    await source.get('hive_tools', ag).execute({ group: 'resources' }, { agent: ag })
  }
  const resTool = ag => source.get('hive_exclusive_resource', ag)

  // Space A primary executor acquires phone-1 and phone-2.
  assert.equal((await resTool(execA).execute({ action: 'request', resourceId: 'android:phone-1' }, { agent: execA })).status, 'held')
  assert.equal((await resTool(execA).execute({ action: 'request', resourceId: 'ios:phone-2' }, { agent: execA })).status, 'held')

  // Formal participants wait on different resources (part-b-cancel ordered first, part-b second on phone-1; part-c on phone-2).
  const wCancel = await resTool(partBCancel).execute({ action: 'request', resourceId: 'android:phone-1', explicitOrder: 1 }, { agent: partBCancel })
  const wB = await resTool(partB).execute({ action: 'request', resourceId: 'android:phone-1', explicitOrder: 2 }, { agent: partB })
  const wC = await resTool(partC).execute({ action: 'request', resourceId: 'ios:phone-2', explicitOrder: 3 }, { agent: partC })
  assert.equal(wCancel.status, 'waiting')
  assert.equal(wB.status, 'waiting')
  assert.equal(wC.status, 'waiting')

  // Verify waiting-only formal participants had waitState='waiting' set (do NOT occupy slots).
  const pBStore1 = JSON.parse(fs.readFileSync(path.join(stateDir, 'participations.json'), 'utf8'))
  assert.equal(pBStore1.issues[iB.repoKey + '#2'].assignments.find(a => a.sessionId === 'part-b').waitState, 'waiting')
  assert.equal(pBStore1.issues[iB.repoKey + '#2'].assignments.find(a => a.sessionId === 'part-b-cancel').waitState, 'waiting')

  // Make both resources available while the single execution seat is still held.
  for (const resourceId of ['android:phone-1', 'ios:phone-2']) {
    const release = await resTool(execA).execute({ action: 'release', resourceId }, { agent: execA })
    assert.equal(release.released, true)
    assert.deepEqual(release.backfilled, [])
  }
  assert.equal(promptCalls.length, 0)

  // Reopening with both resources free checks them in one backfill batch. The
  // first valid waiter wins the last seat after the cancelled request is skipped.
  pBStore1.issues[iB.repoKey + '#2'].assignments.find(a => a.sessionId === 'part-b-cancel').status = 'cancelled'
  fs.writeFileSync(path.join(stateDir, 'participations.json'), JSON.stringify(pBStore1, null, 2))
  const execDoc1 = JSON.parse(fs.readFileSync(path.join(stateDir, 'executions.json'), 'utf8'))
  const execA1 = execDoc1.executions.find(item => item.id === rA.id)
  execA1.seats[0].status = 'released'
  execA1.seats[0].releasedAt = '2026-12-29T00:05:00Z'
  execA1.seats[0].releaseReason = 'settled'
  execA1.seats[0].releaseCount = 1
  execA1.deliveries[0].endKind = 'completed'
  fs.writeFileSync(path.join(stateDir, 'executions.json'), JSON.stringify(execDoc1, null, 2))

  while (disposers.length) { try { disposers.pop()() } catch {} }
  source = null
  apply(ctx, {
    stateDir,
    pollEnabled: false,
    capacity: 1,
    capacityDispatchOverride: async ({ entry }) => executions.getByIssue(entry.repoKey, entry.number),
    capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same' }),
  })
  const mgrA2 = mkAgent('mgr-a', wsA)
  await source.get('hive_tools', mgrA2).execute({ group: 'lifecycle' }, { agent: mgrA2 })
  await resumeManagement(source.get('hive_lifecycle', mgrA2), 'mgr-a', wsA)
  for (const ag of [execA, partB, partC]) {
    await source.get('hive_tools', ag).execute({ group: 'resources' }, { agent: ag })
  }

  const releasedBatch = await resTool(execA).execute({ action: 'query', resourceIds: ['android:phone-1', 'ios:phone-2'] }, { agent: execA })
  const phone1 = releasedBatch.resources.find(item => item.resourceId === 'android:phone-1')
  const phone2 = releasedBatch.resources.find(item => item.resourceId === 'ios:phone-2')
  assert.equal(phone1.holder?.status, 'held')
  assert.equal(phone2.holder, null)
  assert.equal(phone2.queue[0]?.position, 1)
  assert.doesNotMatch(JSON.stringify(releasedBatch), /part-b|part-c|participant-cancelled|waiting-capacity|github[.]com/)
  const resourceEntries = JSON.parse(fs.readFileSync(path.join(stateDir, 'exclusive-resources.json'), 'utf8')).entries
  assert.equal(resourceEntries.find(item => item.sessionId === 'part-b-cancel')?.lastSkipReason, 'participant-cancelled')
  assert.equal(resourceEntries.find(item => item.sessionId === 'part-c')?.lastSkipReason, 'waiting-capacity')
  assert.equal(promptCalls.length, 1)
  assert.equal(promptCalls[0].sessionId, 'part-b')
  assert.equal(promptCalls[0].requestId, 'hive-resource-' + wB.requestId)
  assert.match(promptCalls[0].content[0].text, /android:phone-1/)
  assert.match(promptCalls[0].content[0].text, /保留应用数据/)

  // Participant B now occupies 1/1 seat (waitState cleared) and its resourceWait is consumed.
  const pBStore2 = JSON.parse(fs.readFileSync(path.join(stateDir, 'participations.json'), 'utf8'))
  const pBAssign = pBStore2.issues[iB.repoKey + '#2'].assignments.find(a => a.sessionId === 'part-b')
  assert.equal(pBAssign.waitState, undefined)
  assert.ok(pBAssign.resourceWait.consumedAt)

  // Multi-resource independent request: part-b already holds phone-1, requests free ios:ipad-1 -> granted without extra seat!
  const bIpad = await resTool(partB).execute({ action: 'request', resourceId: 'ios:ipad-1' }, { agent: partB })
  assert.equal(bIpad.status, 'held')
  assert.equal(promptCalls.length, 1, 'direct free-resource acquire must not send redundant wake prompt')

  // Anti-redispatch: releasing part-b's ipad-1 must NOT re-prompt part-b for phone-1!
  const relIpad = await resTool(partB).execute({ action: 'release', resourceId: 'ios:ipad-1' }, { agent: partB })
  assert.equal(relIpad.released, true)
  assert.equal(promptCalls.length, 1, 'must never re-send delivered wake prompt')

  // Releasing phone-1 while part-b is still assigned (1/1 seat occupied) must NOT grant part-c yet.
  const relBPhoneWhileActive = await resTool(partB).execute({ action: 'release', resourceId: 'android:phone-1' }, { agent: partB })
  assert.equal(relBPhoneWhileActive.released, true)
  assert.equal(relBPhoneWhileActive.backfilled.length, 0)
  assert.doesNotMatch(JSON.stringify(relBPhoneWhileActive), /part-c|waiting-capacity|ios:phone-2/)
  assert.equal(promptCalls.length, 1)

  // Now mark part-b reported and re-boot with capacity=2 (exec-a 1/2, part-c 2/2) to test unknown-receipt anti-redispatch.
  const pBStore3 = JSON.parse(fs.readFileSync(path.join(stateDir, 'participations.json'), 'utf8'))
  pBStore3.issues[iB.repoKey + '#2'].assignments.find(a => a.sessionId === 'part-b').status = 'reported'
  fs.writeFileSync(path.join(stateDir, 'participations.json'), JSON.stringify(pBStore3, null, 2))
  promptBehavior.set('part-c', 'unknown')
  const execDoc2 = JSON.parse(fs.readFileSync(path.join(stateDir, 'executions.json'), 'utf8'))
  const execA2 = execDoc2.executions.find(item => item.id === rA.id)
  execA2.seats.push({ id: 'seat-a-2', slotId: 'slot-a-2', resources: [], status: 'held', deliveryId: null, acquiredAt: '2026-12-29T00:10:00Z', releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, evidence: null })
  fs.writeFileSync(path.join(stateDir, 'executions.json'), JSON.stringify(execDoc2, null, 2))
  // Re-boot with capacity=2 so exec-a (1/2) can trigger release backfill for part-c (2/2).
  while (disposers.length) { try { disposers.pop()() } catch {} }
  source = null
  apply(ctx, {
    stateDir,
    pollEnabled: false,
    capacity: 2,
    capacityDispatchOverride: async ({ entry }) => executions.getByIssue(entry.repoKey, entry.number),
    capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same' }),
  })
  const mgrA4 = mkAgent('mgr-a', wsA)
  await source.get('hive_tools', mgrA4).execute({ group: 'lifecycle' }, { agent: mgrA4 })
  await resumeManagement(source.get('hive_lifecycle', mgrA4), 'mgr-a', wsA)
  await source.get('hive_tools', execA).execute({ group: 'resources' }, { agent: execA })

  // resumeManagement() with capacity=2 already backfilled part-c (2/2), hit the simulated drop, and recorded status='unknown'.
  const qPhone2 = await resTool(execA).execute({ action: 'query', resourceId: 'ios:phone-2' }, { agent: execA })
  assert.equal(qPhone2.resources[0].holder?.status, 'held')
  assert.doesNotMatch(JSON.stringify(qPhone2), /part-c|app-c#3/)
  assert.equal(promptCalls.length, 2)
  assert.equal(promptCalls[1].sessionId, 'part-c')
  assert.equal(promptCalls[1].requestId, 'hive-resource-' + wC.requestId)

  const pCStore = JSON.parse(fs.readFileSync(path.join(stateDir, 'participations.json'), 'utf8'))
  const pCAssign = pCStore.issues[iC.repoKey + '#3'].assignments.find(a => a.sessionId === 'part-c')
  assert.equal(pCAssign.waitState, undefined)
  assert.equal(pCAssign.resourceWakeReceipts['hive-resource-' + wC.requestId].status, 'unknown')

  // Subsequent release/backfill passes must NOT re-send the unknown wake prompt!
  const trig1 = await resTool(execA).execute({ action: 'request', resourceId: 'ios:trigger-1' }, { agent: execA })
  assert.equal(trig1.status, 'held')
  const relTrig1 = await resTool(execA).execute({ action: 'release', resourceId: 'ios:trigger-1' }, { agent: execA })
  assert.equal(relTrig1.released, true)
  assert.equal(relTrig1.backfilled.length, 0)
  assert.equal(relTrig1.participantWakes, undefined)
  assert.doesNotMatch(JSON.stringify(relTrig1), /part-c|ios:phone-2/)
  assert.equal(promptCalls.length, 2, 'unknown wake receipt must block blind redispatch')
  assert.ok(rB.id && rC.id)
})

test('真实 apply 交叉回归：同批多资源释放仅余一席不超发，换人/撤销旧请求被拦截', async t => {
  withFakeGh(t)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-res-batch-'))
  const stateDir = path.join(dir, 'state')
  const ws = id => path.join(dir, id)
  for (const id of ['ws-a', 'ws-b', 'ws-c']) fs.mkdirSync(ws(id), { recursive: true })

  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const bind = (name, wsId, repoName, mgrId) => {
    const sp = hive.createSpace({ name })
    hive.bindWorkspace({
      spaceId: sp.id,
      workspace: { id: wsId, title: repoName, path: ws(wsId) },
      repoFacts: {
        gitRoot: ws(wsId), repoName,
        remote: { name: 'origin', url: 'https://github.com/acme/' + repoName + '.git', host: 'github.com', owner: 'acme', repo: repoName },
        devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
      },
    })
    hive.setManagerSession({ spaceId: sp.id, sessionId: mgrId })
    return hive.getSpace(sp.id)
  }
  const spaceA = bind('A', 'ws-a', 'app-a', 'mgr-a')
  const spaceB = bind('B', 'ws-b', 'app-b', 'mgr-b')
  const spaceC = bind('C', 'ws-c', 'app-c', 'mgr-c')

  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const take = (space, num, mgrId) => {
    const ref = parseIssueReference('acme/' + space.repo.remote.repo + '#' + num)
    return intakes.takeOver({
      space, ref,
      issue: { url: ref.url, title: 'T' + num, state: 'OPEN', labels: [], bodyExcerpt: '## 验收标准\n- [ ] 完成 ' + num + '\n', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
      sessionId: mgrId, startRequested: true, queue: { ready: true, blockers: [] },
    }).record
  }
  const iA = take(spaceA, 1, 'mgr-a')
  const iB = take(spaceB, 2, 'mgr-b')
  const iC = take(spaceC, 3, 'mgr-c')

  const executions = openExecutionStore(path.join(stateDir, 'executions.json'))
  const mkExec = (space, intake, sid, cwd, released) => {
    const { record } = executions.acquireSeat({
      space, intake,
      slot: { slotId: 'slot-' + intake.repoKey + '#' + intake.number, status: 'granted', issueKey: intake.repoKey + '#' + intake.number, spaceId: space.id, resources: [] },
    })
    return executions.update(record.id, draft => {
      draft.sessionId = sid
      draft.originalSessionId = sid
      draft.sessions = [{ sessionId: sid, replaces: null, reason: 'initial', at: '2026-12-29T00:00:00Z' }]
      draft.worktreePath = cwd
      draft.branch = 'feat/' + sid
      draft.baseCommit = 'abc123'
      draft.status = 'active'
      draft.deliveries = [{ id: 'd-' + sid, sessionId: sid, status: 'observed', endKind: released ? 'completed' : null, requestedAt: '2026-12-29T00:00:00Z' }]
      if (released) {
        draft.seats[0].status = 'released'
        draft.seats[0].releasedAt = '2026-12-29T00:00:30Z'
        draft.seats[0].releaseReason = 'settled'
        draft.seats[0].releaseCount = 1
      }
    })
  }
  const rA = mkExec(spaceA, iA, 'exec-a', ws('ws-a'), false)
  const rB = mkExec(spaceB, iB, 'exec-b', ws('ws-b'), true)
  const rC = mkExec(spaceC, iC, 'exec-c', ws('ws-c'), true)

  const wsList = [
    { id: 'ws-a', path: ws('ws-a'), sessionIds: ['mgr-a', 'exec-a'] },
    { id: 'ws-b', path: ws('ws-b'), sessionIds: ['mgr-b', 'exec-b', 'exec-b-new'] },
    { id: 'ws-c', path: ws('ws-c'), sessionIds: ['mgr-c', 'exec-c'] },
  ]
  const noop = () => {}
  let source = null
  const disposers = []
  const stubs = {
    tools: { include(s) { source = s }, register: noop },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => wsList, get: id => wsList.find(w => w.id === id) ?? null },
    workingDirectory: { get: ag => ag?.cwd ?? null },
    sessions: { get: () => null },
    commands: { register: noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name] ?? null,
    on: noop, emit: noop, reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, cb) => cb(ctx),
    effect: install => { const d = install?.(); if (typeof d === 'function') disposers.push(d) },
  }
  const boot = () => apply(ctx, {
    stateDir, pollEnabled: false, capacity: 1,
    capacityDispatchOverride: async ({ entry }) => executions.getByIssue(entry.repoKey, entry.number),
    capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same' }),
  })
  boot()
  t.after(() => { while (disposers.length) { try { disposers.pop()() } catch {} } })

  const mkAgent = (id, cwd) => ({ id, cwd, session: { id, header: { cwd } } })
  const mgrA = mkAgent('mgr-a', ws('ws-a'))
  const execA = mkAgent('exec-a', ws('ws-a'))
  const execB = mkAgent('exec-b', ws('ws-b'))
  const execC = mkAgent('exec-c', ws('ws-c'))
  await source.get('hive_tools', mgrA).execute({ group: 'lifecycle' }, { agent: mgrA })
  await resumeManagement(source.get('hive_lifecycle', mgrA), 'mgr-a', ws('ws-a'))
  for (const ag of [execA, execB, execC]) await source.get('hive_tools', ag).execute({ group: 'resources' }, { agent: ag })
  const resTool = ag => source.get('hive_exclusive_resource', ag)

  // Space A holds 1/1 seat and phone-1 + phone-2.
  assert.equal((await resTool(execA).execute({ action: 'request', resourceId: 'android:p1' }, { agent: execA })).status, 'held')
  assert.equal((await resTool(execA).execute({ action: 'request', resourceId: 'ios:p2' }, { agent: execA })).status, 'held')

  // B waits on p1 (explicitOrder 1), C waits on p2 (explicitOrder 2).
  assert.equal((await resTool(execB).execute({ action: 'request', resourceId: 'android:p1', explicitOrder: 1 }, { agent: execB })).status, 'waiting')
  assert.equal((await resTool(execC).execute({ action: 'request', resourceId: 'ios:p2', explicitOrder: 2 }, { agent: execC })).status, 'waiting')

  // Handover B to exec-b-new AND free A's seat on disk, then reload.
  const execDoc = JSON.parse(fs.readFileSync(path.join(stateDir, 'executions.json'), 'utf8'))
  const aDoc = execDoc.executions.find(x => x.id === rA.id)
  aDoc.seats[0].status = 'released'
  aDoc.seats[0].releasedAt = '2026-12-29T00:05:00Z'
  aDoc.seats[0].releaseReason = 'settled'
  aDoc.seats[0].releaseCount = 1
  aDoc.deliveries[0].endKind = 'completed'
  const bDoc = execDoc.executions.find(x => x.id === rB.id)
  bDoc.sessionId = 'exec-b-new'
  bDoc.sessions.push({ sessionId: 'exec-b-new', replaces: 'exec-b', reason: 'handover', at: '2026-12-29T00:05:00Z' })
  fs.writeFileSync(path.join(stateDir, 'executions.json'), JSON.stringify(execDoc, null, 2))

  // Also test releasing p1 triggers backfill: old exec-b is rejected (owner-changed), C gets p2? No, p2 is still held by A.
  while (disposers.length) { try { disposers.pop()() } catch {} }
  source = null
  boot()
  await source.get('hive_tools', mgrA).execute({ group: 'lifecycle' }, { agent: mgrA })
  await resumeManagement(source.get('hive_lifecycle', mgrA), 'mgr-a', ws('ws-a'))
  for (const ag of [execA, execB, execC]) await source.get('hive_tools', ag).execute({ group: 'resources' }, { agent: ag })

  const relP1 = await resTool(execA).execute({ action: 'release', resourceId: 'android:p1' }, { agent: execA })
  assert.equal(relP1.released, true)
  assert.equal(relP1.backfilled.length, 0)
  assert.equal(relP1.skipped.some(s => s.redacted && s.resourceIds.includes('android:p1')), true)
  assert.doesNotMatch(JSON.stringify(relP1), /exec-b|owner-changed/)
  const readResources = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'exclusive-resources.json'), 'utf8')).entries
  assert.equal(readResources().find(item => item.sessionId === 'exec-b')?.lastSkipReason, 'owner-changed')

  // Now revoke C's intake before releasing p2 -> C must be skipped (scope-cancelled) and p2 remains free.
  const intakeDoc = JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8'))
  const cIntake = intakeDoc.intakes.find(x => x.spaceId === spaceC.id)
  cIntake.scope = { ...(cIntake.scope ?? {}), state: 'cancelled' }
  fs.writeFileSync(path.join(stateDir, 'intakes.json'), JSON.stringify(intakeDoc, null, 2))
  while (disposers.length) { try { disposers.pop()() } catch {} }
  source = null
  boot()
  await source.get('hive_tools', mgrA).execute({ group: 'lifecycle' }, { agent: mgrA })
  await resumeManagement(source.get('hive_lifecycle', mgrA), 'mgr-a', ws('ws-a'))
  await source.get('hive_tools', execA).execute({ group: 'resources' }, { agent: execA })

  const relP2 = await resTool(execA).execute({ action: 'release', resourceId: 'ios:p2' }, { agent: execA })
  assert.equal(relP2.released, true)
  assert.equal(relP2.backfilled.length, 0)
  assert.equal(relP2.skipped.some(s => s.redacted && s.resourceIds.includes('ios:p2')), true)
  assert.doesNotMatch(JSON.stringify(relP2), /exec-c|scope-cancelled/)
  assert.equal(readResources().find(item => item.sessionId === 'exec-c')?.lastSkipReason, 'scope-cancelled')
  assert.ok(rC.id)
})

test('hive_exclusive_resource tool supports atomic group request, query, release, capacity gate, and wake', async t => {
  withFakeGh(t)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-res-group-'))
  const stateDir = path.join(dir, 'state')
  const ws = name => path.join(dir, name)
  for (const name of ['ws-a', 'ws-b', 'ws-c']) fs.mkdirSync(ws(name), { recursive: true })

  const hive = openHiveStore(path.join(stateDir, 'spaces.json'))
  const bind = (name, wsId, repoName, mgrId) => {
    const sp = hive.createSpace({ name })
    hive.bindWorkspace({
      spaceId: sp.id,
      workspace: { id: wsId, title: repoName, path: ws(wsId) },
      repoFacts: {
        gitRoot: ws(wsId), repoName,
        remote: { name: 'origin', url: 'https://github.com/acme/' + repoName + '.git', host: 'github.com', owner: 'acme', repo: repoName },
        devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
        account: { status: 'verified', login: 'alice', host: 'github.com' },
      },
    })
    hive.setManagerSession({ spaceId: sp.id, sessionId: mgrId })
    return hive.getSpace(sp.id)
  }
  const spaceA = bind('Space A', 'ws-a', 'app-a', 'mgr-a')
  const spaceB = bind('Space B', 'ws-b', 'app-b', 'mgr-b')
  const spaceC = bind('Space C', 'ws-c', 'app-c', 'mgr-c')

  const intakes = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const take = (space, num, mgrId) => {
    const ref = parseIssueReference('acme/' + space.repo.remote.repo + '#' + num)
    return intakes.takeOver({
      space, ref,
      issue: { url: ref.url, title: 'T' + num, state: 'OPEN', labels: [], bodyExcerpt: '## 验收标准\n- [ ] 完成联测 ' + num + '\n', bodyTruncated: false, updatedAt: '2026-12-29T00:00:00Z' },
      sessionId: mgrId, startRequested: true, queue: { ready: true, blockers: [] },
    }).record
  }
  const iA = take(spaceA, 1, 'mgr-a')
  const iB = take(spaceB, 2, 'mgr-b')
  const iC = take(spaceC, 3, 'mgr-c')

  const executions = openExecutionStore(path.join(stateDir, 'executions.json'))
  const makeExec = (space, intake, sessionId, cwd, released = false) => {
    const { record } = executions.acquireSeat({
      space, intake,
      slot: { slotId: 'slot-' + intake.repoKey + '#' + intake.number, status: 'granted', issueKey: intake.repoKey + '#' + intake.number, spaceId: space.id, resources: [] },
    })
    return executions.update(record.id, draft => {
      draft.sessionId = sessionId
      draft.originalSessionId = sessionId
      draft.sessions = [{ sessionId, replaces: null, reason: 'initial', at: '2026-12-29T00:00:00Z' }]
      draft.worktreePath = cwd
      draft.branch = 'feat/' + sessionId
      draft.baseCommit = 'abc123'
      draft.status = 'active'
      draft.deliveries = [{ id: 'd-' + sessionId, sessionId, status: 'observed', endKind: released ? 'completed' : null, requestedAt: '2026-12-29T00:00:00Z' }]
      if (released) {
        draft.seats[0].status = 'released'
        draft.seats[0].releasedAt = '2026-12-29T00:00:30Z'
        draft.seats[0].releaseReason = 'settled'
        draft.seats[0].releaseCount = 1
      }
    })
  }
  const rA = makeExec(spaceA, iA, 'exec-a', ws('ws-a'), false)
  const rB = makeExec(spaceB, iB, 'exec-b', ws('ws-b'), true)
  const rC = makeExec(spaceC, iC, 'exec-c', ws('ws-c'), false)

  const { openParticipationStore } = await import('../../plugin/dsh-ghost-hive/lib/participation.js')
  const participations = openParticipationStore(path.join(stateDir, 'participations.json'))
  participations.saveIssue({
    issueKey: iB.repoKey + '#2', repoKey: iB.repoKey, number: 2, spaceId: spaceB.id,
    primaryExecutorSessionId: 'exec-b',
    assignments: [
      {
        assignmentId: 'pa-00000000000000b9', sessionId: 'part-b', workspaceId: 'ws-b', summaryOwnerSessionId: null,
        label: 'B端双端联测员', kind: 'participant', stepIds: ['S1.1'], apps: ['android', 'ios'],
        contextMode: 'isolated', continuityReason: null, assignedBySessionId: 'exec-b', assignedByRole: 'execution',
        assignedAt: '2026-12-29T00:00:10Z', status: 'assigned',
        delivery: { requestId: 'hive-part-b9', status: 'delivered', deliveredAt: '2026-12-29T00:00:10Z', confirmedBy: 'prompt-accepted', userSeq: 1, error: null },
        receipts: {}, lastReport: null,
      },
    ],
    updatedAt: '2026-12-29T00:00:10Z',
  })

  // Capacity = 2: exec-a and exec-c occupy 2/2 seats; part-b waits with 0 seats.
  fs.writeFileSync(path.join(stateDir, 'capacity.json'), JSON.stringify({ capacity: 2, paused: false }))
  const promptCalls = []
  const disposers = []
  const noop = () => {}
  const liveSessions = new Map([
    ['part-b', { id: 'part-b', header: { cwd: ws('ws-b') }, snapshotEvents: () => [] }],
    ['exec-a', { id: 'exec-a', header: { cwd: ws('ws-a') }, snapshotEvents: () => [] }],
    ['exec-c', { id: 'exec-c', header: { cwd: ws('ws-c') }, snapshotEvents: () => [] }],
  ])
  let source = null
  const wsList = [
    { id: 'ws-a', path: ws('ws-a'), sessionIds: ['mgr-a', 'exec-a'] },
    { id: 'ws-b', path: ws('ws-b'), sessionIds: ['mgr-b', 'exec-b', 'part-b'] },
    { id: 'ws-c', path: ws('ws-c'), sessionIds: ['mgr-c', 'exec-c'] },
  ]
  const stubs = {
    tools: { include(s) { source = s }, register: noop },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => wsList, get: id => wsList.find(w => w.id === id) ?? null },
    workingDirectory: { get: target => target?.cwd ?? target?.header?.cwd ?? null },
    sessions: { get: id => liveSessions.get(id) ?? null },
    sessionController: {
      prompt: async args => {
        promptCalls.push(args)
        return { accepted: true, userSeq: 10 }
      },
      readEvents: async () => [],
      state: async () => ({ running: false, queue: [], pendingInput: [] }),
    },
    commands: { register: noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name] ?? null,
    on: noop, emit: noop, reflect: { provide: noop },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
    effect: install => { const d = install?.(); if (typeof d === 'function') disposers.push(d) },
  }
  const boot = () => apply(ctx, {
    stateDir,
    pollEnabled: false,
    capacity: 2,
    capacityDispatchOverride: async ({ entry }) => executions.getByIssue(entry.repoKey, entry.number),
    capacityResumeScreenEvidence: () => ({ headCommit: 'abc123', commitProgress: 'same' }),
  })
  boot()
  t.after(() => { while (disposers.length) { try { disposers.pop()() } catch {} } })

  const agent = (id, cwd) => ({ id, cwd, session: { id, header: { cwd } } })
  const mgrA = agent('mgr-a', ws('ws-a'))
  const mgrB = agent('mgr-b', ws('ws-b'))
  const execA = agent('exec-a', ws('ws-a'))
  const execC = agent('exec-c', ws('ws-c'))
  const partB = agent('part-b', ws('ws-b'))
  await source.get('hive_tools', mgrA).execute({ group: 'lifecycle' }, { agent: mgrA })
  await resumeManagement(source.get('hive_lifecycle', mgrA), 'mgr-a', ws('ws-a'))
  for (const ag of [execA, execC, partB, mgrB]) await source.get('hive_tools', ag).execute({ group: 'resources' }, { agent: ag })
  const tool = ag => source.get('hive_exclusive_resource', ag)

  // Space A holds [android:p1, ios:p2] atomically via public tool.
  const holdA = await tool(execA).execute({ action: 'request', resourceIds: ['ios:p2', 'android:p1'], reason: '阶段1双端联测' }, { agent: execA })
  assert.equal(holdA.status, 'held')
  assert.deepEqual(holdA.resourceIds, ['android:p1', 'ios:p2'])
  const renderedHold = tool(execA).output.render({ action: 'request' }, holdA)[0].text
  assert.match(renderedHold, /android:p1, ios:p2/)

  // Mutual exclusion between resourceId and resourceIds enforced at public tool.
  await assert.rejects(
    () => tool(execC).execute({ action: 'request', resourceId: 'android:p1', resourceIds: ['ios:p2'] }, { agent: execC }),
    /同时提供/
  )

  // Participant B requests overlapping [android:p1, ios:p2] -> waits without holding any device or occupying a seat.
  const waitB = await tool(partB).execute({ action: 'request', resourceIds: ['android:p1', 'ios:p2'], reason: 'B端双端联测' }, { agent: partB })
  assert.equal(waitB.status, 'waiting')
  assert.deepEqual(waitB.blockingResourceIds, ['android:p1', 'ios:p2'])
  const renderedWait = tool(partB).output.render({ action: 'request' }, waitB)[0].text
  assert.match(renderedWait, /android:p1, ios:p2/)

  // Independent device ios:p3 runs in parallel on C.
  const holdC = await tool(execC).execute({ action: 'request', resourceId: 'ios:p3' }, { agent: execC })
  assert.equal(holdC.status, 'held')
  const qA = await tool(execA).execute({ action: 'query' }, { agent: execA })
  assert.deepEqual(qA.resources.map(item => item.resourceId), ['android:p1', 'ios:p2'])
  const qSingleB = await tool(partB).execute({ action: 'query', resourceId: 'android:p1' }, { agent: partB })
  assert.deepEqual(qSingleB.resources[0].holder.resourceIds, ['android:p1'])
  assert.deepEqual(qSingleB.mine[0].resourceIds, ['android:p1', 'ios:p2'])

  // Space A releases the whole group, still holding exec-a's seat (2/2 full) -> part-b stays waiting with blocking capacity gate.
  const relA = await tool(execA).execute({ action: 'release', resourceIds: ['ios:p2', 'android:p1'] }, { agent: execA })
  assert.equal(relA.released, true)
  assert.deepEqual(relA.resourceIds, ['android:p1', 'ios:p2'])
  assert.equal(relA.backfilled.length, 0)
  assert.equal(relA.skipped[0]?.blocking, true)
  assert.doesNotMatch(JSON.stringify(relA), /part-b|waiting-capacity|ios:p3/)
  const renderedRel = tool(execA).output.render({ action: 'release' }, relA)[0].text
  assert.match(renderedRel, /android:p1, ios:p2/)

  // Already-seated exec-c (shared slot) tries to jump ahead of part-b on android:p1 -> MUST queue behind!
  const jumpC = await tool(execC).execute({ action: 'request', resourceId: 'android:p1' }, { agent: execC })
  assert.equal(jumpC.status, 'waiting')
  assert.equal(jumpC.blockReason, 'queued-behind-waiter')

  // Query by requestId returns only part-b's group entry.
  const qB = await tool(partB).execute({ action: 'query', requestId: waitB.requestId }, { agent: partB })
  assert.deepEqual(qB.resources.map(r => r.resourceId), ['android:p1', 'ios:p2'])
  assert.equal(qB.mine.length, 1)
  assert.equal(qB.mine[0].requestId, waitB.requestId)

  // Now free exec-a's seat on disk and restart the plugin (0/2->1/2), then release C's independent p3 to trigger backfill -> part-b gets [android:p1, ios:p2] atomically and receives prompt wake!
  executions.update(rA.id, draft => {
    draft.seats[0].status = 'released'
    draft.seats[0].releasedAt = '2026-12-29T00:05:00Z'
    draft.seats[0].releaseReason = 'settled'
    draft.seats[0].releaseCount = 1
    draft.deliveries[0].endKind = 'completed'
  })
  while (disposers.length) { try { disposers.pop()() } catch {} }
  source = null
  boot()
  await source.get('hive_tools', mgrA).execute({ group: 'lifecycle' }, { agent: mgrA })
  await resumeManagement(source.get('hive_lifecycle', mgrA), 'mgr-a', ws('ws-a'))
  for (const ag of [execA, execC, partB, mgrB]) await source.get('hive_tools', ag).execute({ group: 'resources' }, { agent: ag })
  // Restart + resumeManagement already backfilled part-b atomically once exec-a's seat freed (1/2 -> 2/2).
  const qAfter = await tool(partB).execute({ action: 'query', requestId: waitB.requestId }, { agent: partB })
  assert.equal(qAfter.mine.length, 1)
  assert.equal(qAfter.mine[0].status, 'held', JSON.stringify(qAfter))
  assert.deepEqual(qAfter.mine[0].resourceIds, ['android:p1', 'ios:p2'])
  assert.equal(promptCalls.some(c => c.sessionId === 'part-b' && c.requestId === 'hive-resource-' + waitB.requestId), true)
  // Independent device ios:p3 releases cleanly without disturbing part-b's group hold.
  const relC = await tool(execC).execute({ action: 'release', requestId: holdC.requestId }, { agent: execC })
  assert.equal(relC.released, true)
  assert.equal(relC.backfilled.length, 0)

  // Space B manager can release the whole group by resourceIds (in any order).
  const relByMgr = await tool(mgrB).execute({ action: 'release', resourceIds: ['ios:p2', 'android:p1'] }, { agent: mgrB })
  assert.equal(relByMgr.released, true)
  assert.deepEqual(relByMgr.resourceIds, ['android:p1', 'ios:p2'])
  assert.equal(relByMgr.backfilled.length, 1, JSON.stringify({ skipped: relByMgr.skipped, backfilled: relByMgr.backfilled }))
  assert.equal(relByMgr.backfilled[0].redacted, true)
  assert.doesNotMatch(JSON.stringify(relByMgr), /exec-c|ios:p3/)
  assert.ok(rB.id && rC.id)
})
