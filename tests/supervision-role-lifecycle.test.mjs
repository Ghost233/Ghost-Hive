import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { testCommandDigest } from '../plugin/dsh-ghost-hive/lib/review.js'
import path from 'node:path'
import { createSupervisionService } from '../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { openSupervisionSessionStore, createSupervisionSessionService, buildSupervisionPrompt } from '../plugin/dsh-ghost-hive/lib/supervision-session.js'
import { FORMAL_SUPERVISION_ROLES, classifySupervisionSession, selectFormalRoleTargets } from '../plugin/dsh-ghost-hive/lib/supervision-targets.js'

const REPO = 'github.com/acme-org/service'
const clone = value => JSON.parse(JSON.stringify(value))

test('owner supervision gets scoped native test receipts, never raw commands or another checkout', () => {
  const workspace = { id: 'w', path: process.cwd(), sessionIds: ['owner'] }
  const repo = { workspaceId: 'w', workspacePath: workspace.path, remote: { host: 'github.com', owner: 'acme-org', repo: 'service' }, owner: { id: 'o', sessionId: 'owner' } }
  const issue = { spaceId: 'here', repoKey: REPO, number: 22, issueState: 'OPEN', takeover: { state: 'taken-over' },
    startIntent: { requested: true }, role: 'child', bodyExcerpt: 'Run tests' }
  const run = { sessionId: 'worker', branch: 'issue/22', cwd: '/private/work', head: 'a'.repeat(40), callSeq: 51, exitCode: 1, command: 'private' }
  const execution = { ...issue, issueKey: REPO + '#22', sessionId: run.sessionId, branch: run.branch, worktreePath: run.cwd, status: 'active',
    testRuns: [run, ...[{ sessionId: 'old' }, { cwd: 'other' }, { branch: 'other' }].map(diff => ({ ...run, ...diff, exitCode: 0 }))] }
  const evidence = (diff = {}) => selectFormalRoleTargets({ spaces: [{ id: 'here', repo }], intakes: [issue], executions: [{ ...execution, ...diff }],
    workspaceRegistry: { list: () => [workspace], get: () => workspace } }).targets[0].target.evidenceContext
  assert.deepEqual(evidence().tests, [{ issueKey: execution.issueKey, branch: run.branch, head: run.head, callSeq: 51, exitCode: 1 }])
  const prompt = buildSupervisionPrompt({ target: { role: 'repo-owner', evidenceContext: evidence() } })
  assert.match(prompt, /原生前台测试登记摘要.*不证明具体命令/)
  const pending = buildSupervisionPrompt({ target: { role: 'repo-owner', evidenceContext: evidence({ testRuns: [] }) } })
  for (const snapshot of [pending, prompt]) {
    assert.match(snapshot, /原生测试回执.*工作树.*缺少.*unreadable/)
  }
  assert.doesNotMatch(pending, /"exitCode"|"callSeq"/)
  assert.doesNotMatch(buildSupervisionPrompt({ target: { role: 'executor' } }), /本仓各单的原生测试回执/)
  assert.match(prompt, /角色绑定的仓库工作区/)
  assert.doesNotMatch(prompt, /当前目标工作目录就是实际受管执行工作树/)
  assert.match(prompt, /"exitCode":1/)
  assert.doesNotMatch(JSON.stringify(evidence()), /private/)
  for (const diff of [{ spaceId: 'elsewhere' }, { number: 23 }, { issueKey: REPO + '#23' }, { testRuns: [] }]) {
    assert.equal(evidence(diff).tests?.length ?? 0, 0)
  }
})

test('role supervision uses only current managed requirements from its exact space and repository', () => {
  const repo = { workspaceId: 'ws', workspacePath: process.cwd(), remote: { host: 'github.com', owner: 'Acme-Org', repo: 'Service' },
    owner: { id: 'o', sessionId: 'owner', displayName: 'Owner', responsibility: 'Verify delivery' } }
  const space = { id: 'here', repo, managerSessionId: 'manager' }
  const workspace = { id: 'ws', path: process.cwd(), sessionIds: ['owner', 'manager'] }
  const workspaceRegistry = { list: () => [workspace], get: () => workspace }
  const issue = { repoKey: REPO, spaceId: space.id, number: 22, issueState: 'OPEN', takeover: { state: 'taken-over' },
    role: 'child', startIntent: { requested: true }, bodyExcerpt: 'Preserve quoted phrases', bodyTruncated: false }
  const get = (intakes, role = 'repo-owner') => selectFormalRoleTargets({ spaces: [space], intakes, workspaceRegistry })
    .targets.find(row => row.role === role)?.target.requirement
  const other = [{ spaceId: 'elsewhere' }, { repoKey: 'github.com/another/service' }, { issueState: 'CLOSED' },
    { scope: { state: 'cancelled' } }, { takeover: { state: 'released' } }, { startIntent: { requested: true, revoked: true } }]
    .map(diff => ({ ...issue, bodyExcerpt: 'excluded', ...diff }))
  const root = { ...issue, role: 'root', number: 20, bodyExcerpt: 'Coordinate delivery', startIntent: { requested: false } }
  const req = get([issue, ...other, { ...issue, number: 23, bodyExcerpt: 'Count code points' }])
  assert.match(req.text, /Verify delivery.*service#22.*Preserve quoted phrases.*service#23.*Count code points/s)
  assert.doesNotMatch(req.text, /excluded/)
  assert.match(req.text, /负责人协议.*不直接正式开发/s)
  const stages = selectFormalRoleTargets({ spaces: [space], workspaceRegistry, intakes: [issue], executions: [
    { spaceId: space.id, repoKey: REPO, number: 22, status: 'active', updatedAt: '2026-01-01' },
    { spaceId: 'other', repoKey: REPO, number: 22, status: 'foreign', updatedAt: '2026-02-01' },
  ] }).targets.find(row => row.role === 'repo-owner').requirement.text
  assert.match(stages, /service#22.*执行状态=active/)
  assert.doesNotMatch(stages, /foreign/)
  assert.equal(req.complete, true)
  const main = get([root, issue, ...other], 'space-manager')
  assert.match(main.text, /service#20.*Coordinate delivery/s)
  assert.doesNotMatch(main.text, /excluded|Preserve quoted/)
  for (const diff of [{ bodyTruncated: true }, { bodyExcerpt: '' }, { bodyExcerpt: 'x'.repeat(6001) }]) {
    const partial = get([{ ...issue, ...diff }])
    assert.equal(partial.complete, false)
    assert.ok(partial.text.length <= 6000)
  }
  repo.owner.responsibility = ''
  assert.equal(get([]), undefined)
  assert.equal(get(other), undefined)
  assert.equal(get([{ ...issue, queue: { after: 'prior', ready: false } }]), undefined)
  const owners = status => selectFormalRoleTargets({ spaces: [space], workspaceRegistry, intakes: [issue],
    executions: [{ spaceId: space.id, repoKey: REPO, number: 22, status }] }).targets.filter(row => row.role === 'repo-owner')
  assert.deepEqual(owners('running')[0].evidenceContext.issueKeys, [REPO + '#22'])
  assert.deepEqual(owners('settled'), [])
  assert.deepEqual(owners('failed'), [])
})

test('temporary roles, internal subagents, supervisors and ordinary sessions are never separate formal targets', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive116-class-'))
  const dir = path.join(root, 'repo')
  fs.mkdirSync(dir, { recursive: true })
  const space = {
    id: 'space-1', name: 'Work', lifecycle: { state: 'active', since: '2026-12-21T00:00:00.000Z', reason: null },
    multiRepoMode: false, managerSessionId: 'manager-session',
    repo: { workspaceId: 'ws-1', workspacePath: dir, repoName: 'service', remote: { host: 'github.com', owner: 'acme-org', repo: 'service' }, displayName: 'service', owner: { id: 'owner-1', displayName: '负责人', responsibility: '负责业务验收', supplement: '', revision: 1, sessionId: 'owner-session' } },
  }
  const workspace = { id: 'ws-1', path: dir, sessionIds: ['manager-session', 'owner-session', 'review-session', 'arb-session'] }
  const registry = { list: () => [workspace], get: id => id === workspace.id ? workspace : null }
  const review = { id: 'review-1', spaceId: 'space-1', issueKey: REPO + '#22', repoKey: REPO, number: 22, reviewer: { sessionId: 'review-session' }, worktreePath: dir, status: 'in-review', requirements: { source: 'https://github.com/acme-org/service/issues/22', title: 'Deliver', body: 'REQ-001 must hold' }, currentCandidate: { commit: 'a'.repeat(40), round: 1 }, rounds: [] }
  const adjudication = { id: 'adj-1', spaceId: 'space-1', issueKey: REPO + '#23', repoKey: REPO, number: 23, reviewId: 'review-2', adjudicator: { sessionId: 'arb-session' }, status: 'in-progress' }
  const selected = selectFormalRoleTargets({ spaces: [space], reviews: [review], adjudications: [adjudication], workspaceRegistry: registry })
  assert.deepEqual(selected.targets.map(item => item.role).sort(), ['arbitration', 'repo-owner', 'review', 'space-manager'])
  assert.ok(FORMAL_SUPERVISION_ROLES.includes('executor') && FORMAL_SUPERVISION_ROLES.includes('review'))
  for (const role of ['diagnostician', 'supervisor', 'subagent', 'ordinary']) {
    assert.equal(classifySupervisionSession('x', { role, formalSessionIds: ['x'] }).eligible, false)
    assert.equal(classifySupervisionSession('x', { role, formalSessionIds: ['x'] }).reason, 'temporary-role')
  }
  assert.equal(classifySupervisionSession('x', { role: 'reviewer', formalSessionIds: ['x'] }).reason, 'not-formal-role')
  const rows = [{ sessionId: 'subagent-session', parentSessionId: 'manager-session' }]
  assert.deepEqual(classifySupervisionSession('subagent-session', { role: 'review', formalSessionIds: ['subagent-session'], sessionRows: rows }), { eligible: false, reason: 'internal-subagent' })
  assert.equal(classifySupervisionSession('supervisor-1', { role: 'review', formalSessionIds: ['supervisor-1'], supervisorSessionIds: ['supervisor-1'] }).reason, 'supervisor-self')
  assert.equal(classifySupervisionSession('diag-1', { role: 'review', formalSessionIds: ['diag-1'], temporarySessionIds: ['diag-1'] }).reason, 'temporary-diagnosis')
  assert.equal(classifySupervisionSession('ordinary-session', { role: 'review', formalSessionIds: ['review-session'] }).reason, 'ordinary-session')
  // Even if a persisted formal record points at a temporary identity, it is excluded.
  const misregistered = clone(space)
  misregistered.repo.owner.sessionId = 'diag-1'
  const excluded = selectFormalRoleTargets({ spaces: [misregistered], workspaceRegistry: { list: () => [{ ...workspace, sessionIds: [...workspace.sessionIds, 'diag-1'] }] }, temporarySessionIds: ['diag-1'], sessionRows: rows })
  assert.ok(excluded.excluded.some(item => item.role === 'repo-owner' && item.reason === 'temporary-diagnosis'))
  assert.ok(!excluded.targets.some(item => item.role === 'repo-owner'))
  fs.rmSync(root, { recursive: true, force: true })
})

test('lifecycle dispositions cover pause, resume, completion, archive and waiting roles', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive116-state-'))
  const dir = path.join(root, 'repo')
  fs.mkdirSync(dir, { recursive: true })
  const base = { id: 'space-1', name: 'Work', multiRepoMode: false, managerSessionId: 'manager-session', repo: { workspaceId: 'ws-1', workspacePath: dir, repoName: 'service', remote: { host: 'github.com', owner: 'acme-org', repo: 'service' }, displayName: 'service', owner: { id: 'owner-1', displayName: '负责人', responsibility: '负责验收', revision: 1, sessionId: 'owner-session' } } }
  const registry = { list: () => [{ id: 'ws-1', path: dir, sessionIds: ['manager-session', 'owner-session', 'review-session', 'arb-session'] }] }
  const review = status => ({ id: 'review-1', spaceId: 'space-1', issueKey: REPO + '#22', repoKey: REPO, number: 22, reviewer: { sessionId: 'review-session' }, worktreePath: dir, status, requirements: { source: 'u', title: 'Deliver', body: 'REQ-001' }, currentCandidate: { commit: 'a'.repeat(40), round: 1 }, rounds: [] })
  const adjudication = status => ({ id: 'adj-1', spaceId: 'space-1', issueKey: REPO + '#23', repoKey: REPO, number: 23, reviewId: 'review-2', adjudicator: { sessionId: 'arb-session' }, status })
  const find = (space, reviews, adjudications) => selectFormalRoleTargets({ spaces: [space], reviews, adjudications, workspaceRegistry: registry })
  assert.equal(find({ ...base, lifecycle: { state: 'paused' } }, [review('in-review')], []).targets.every(item => !item.disposition.checkable && item.disposition.reason === 'paused'), true)
  assert.equal(find({ ...base, lifecycle: { state: 'archived' } }, [review('in-review')], []).targets.every(item => !item.disposition.checkable && item.disposition.reason === 'archived'), true)
  const active = find({ ...base, lifecycle: { state: 'active' } }, [review('in-review')], [])
  assert.equal(active.targets.every(item => item.disposition.checkable), true, 'resume restores checkability')
  const removed = find({ ...base, id: 'other-space' }, [review('in-review')], [adjudication('in-progress')])
  assert.ok(!removed.targets.some(item => ['review', 'arbitration'].includes(item.role)))
  const waiting = find(base, [review('fix-requested')], [adjudication('in-progress')])
  assert.deepEqual(waiting.targets.find(item => item.role === 'review').disposition, { state: 'waiting', checkable: false, reason: 'waiting-executor' })
  assert.equal(waiting.targets.find(item => item.role === 'arbitration').disposition.checkable, true)
  const completed = find(base, [review('passed')], [adjudication('concluded')])
  assert.equal(completed.targets.find(item => item.role === 'review').disposition.reason, 'completed')
  assert.equal(completed.targets.find(item => item.role === 'arbitration').disposition.reason, 'completed')
  fs.rmSync(root, { recursive: true, force: true })
})

function makeSessionFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive116-session-'))
  const targetPath = path.join(root, 'target')
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(path.join(targetPath, 'src'), { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(path.join(targetPath, 'src/feature.js'), 'export const feature = true\n')
  const initialEvents = [{ seq: 1, type: 'turn/start', data: {} }, { seq: 2, type: 'turn/end', data: {} }]
  const sessions = new Map([['incumbent-a', { id: 'incumbent-a', events: clone(initialEvents) }], ['incumbent-b', { id: 'incumbent-b', events: clone(initialEvents) }]])
  const calls = { create: [], prompt: [], preset: [], compactNow: [] }
  const workspace = { id: 'ws-target', path: targetPath, sessionIds: ['incumbent-a', 'incumbent-b'] }
  const registry = { list: () => [workspace], get: id => id === workspace.id ? workspace : undefined }
  const agents = new Map([['incumbent-a', { id: 'incumbent-a', status: 'idle', session: { id: 'incumbent-a' } }], ['incumbent-b', { id: 'incumbent-b', status: 'idle', session: { id: 'incumbent-b' } }]])
  const append = (session, type, data = {}) => { const seq = (session.events.at(-1)?.seq ?? 0) + 1; session.events.push({ seq, type, data }) }
  const controller = {
    async create(request) { calls.create.push(clone(request)); const id = 'supervisor-' + calls.create.length; workspace.sessionIds.push(id); sessions.set(id, { id, events: [] }); agents.set(id, { id, status: 'idle', session: { id } }); return { sessionId: id } },
    async selectModel(request) { return { selected: { provider: request.provider, model: request.model } } },
    async events({ address: { sessionId } }) { return { records: clone(sessions.get(sessionId).events).map(event => ({ type: 'event', event })), hasMore: false } },
    async prompt(request) {
      calls.prompt.push(clone(request))
      const session = sessions.get(request.sessionId)
      append(session, 'turn/start')
      append(session, 'tool/call', { callId: 'call-' + calls.prompt.length, name: 'read', arguments: { file_path: 'src/feature.js' } })
      append(session, 'tool/result', { callId: 'call-' + calls.prompt.length, message: { isError: false, content: [{ type: 'text', text: fs.readFileSync(path.join(targetPath, 'src/feature.js'), 'utf8') }] } })
      append(session, 'assistant/message', { message: { content: [{ type: 'text', text: 'VERDICT=aligned\nEVIDENCE=read src/feature.js' }] } })
      append(session, 'turn/end', { reason: { kind: 'completed' } })
      return { accepted: true }
    },
  }
  const permissionPresets = { set(session, preset) { calls.preset.push({ sessionId: session.id, preset }) } }
  const compaction = { async compactNow(agent) { const session = sessions.get(agent.session.id); const start = (session.events.at(-1)?.seq ?? 0) + 1; session.events.push({ seq: start, type: 'compaction/start', data: {} }); session.events.push({ seq: start + 1, type: 'compaction/summary', data: {} }); session.events.push({ seq: start + 2, type: 'compaction/end', data: {} }); return { compactionId: 'cmp-' + calls.compactNow.length, startSeq: start, summarySeq: start + 1, endSeq: start + 2 } } }
  const services = { sessionController: controller, agents, permissionPresets, compaction, workspaceRegistry: registry, sessions: { get: id => agents.get(id) ?? null } }
  const store = openSupervisionSessionStore(path.join(stateDir, 'supervision-sessions.json'))
  const service = createSupervisionSessionService({ stateDir, services, store, selection: { provider: 'magpie-responses', model: 'codex/gpt-6-luna' }, timeoutMs: 500, pollMs: 2, now: () => 1000 })
  const target = sessionId => ({ id: 'review-1', sessionId, role: 'review', workspaceId: workspace.id, path: targetPath, requirement: { source: 'https://github.com/acme-org/service/issues/22', title: 'Deliver', text: 'REQ-001', complete: true }, evidenceContext: {} })
  return { root, stateDir, workspace, store, service, target, calls }
}

test('replacing the incumbent retires the old relation and supervises only the new session with a fresh supervisor', async t => {
  const f = makeSessionFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const first = await f.service.observe(f.target('incumbent-a'))
  assert.equal(first.status, 'aligned', JSON.stringify({ reason: first.reason, evidence: first.evidence, compression: first.compression, pathViolation: first.pathViolation, targetUnchanged: first.targetUnchangedDuringCompaction }))
  assert.equal(first.sessionId, 'supervisor-1')
  const key = Object.keys(f.store.load().relations)[0]
  assert.equal(f.store.load().relations[key].targetSessionId, 'incumbent-a')
  const second = await f.service.observe(f.target('incumbent-b'))
  assert.equal(second.status, 'aligned')
  assert.equal(second.sessionId, 'supervisor-2')
  assert.equal(second.reused, false)
  const saved = f.store.load()
  assert.equal(saved.relations[key].targetSessionId, 'incumbent-b')
  assert.equal(saved.relations[key].sessionId, 'supervisor-2')
  assert.equal(saved.retired.length, 1)
  assert.equal(saved.retired[0].reason, 'target-replaced')
  assert.equal(saved.retired[0].targetSessionId, 'incumbent-a')
  assert.equal(saved.retired[0].supervisorSessionId, 'supervisor-1')
  assert.deepEqual(f.calls.prompt.map(call => call.sessionId), ['supervisor-1', 'supervisor-2'], 'the old supervisor is never prompted for the new incumbent')
  assert.equal(f.calls.create.length, 2)
})

test('a legacy relation without a recorded incumbent is retired instead of adopted', async t => {
  const f = makeSessionFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  const key = 'review:review-1@' + fs.realpathSync(f.target('incumbent-a').path)
  f.store.save({ version: 1, relations: { [key]: { key, role: 'review', targetId: 'review-1', workspaceId: f.workspace.id, workspacePath: fs.realpathSync(f.target('incumbent-a').path), sessionId: 'legacy-supervisor', createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z', turns: [], compactions: [] } } })
  const result = await f.service.observe(f.target('incumbent-a'))
  assert.equal(result.status, 'aligned')
  assert.equal(result.sessionId, 'supervisor-1')
  const saved = f.store.load()
  assert.equal(saved.retired[0].reason, 'incumbent-unverified')
  assert.equal(saved.retired[0].supervisorSessionId, 'legacy-supervisor')
  assert.ok(!f.calls.prompt.some(call => call.sessionId === 'legacy-supervisor'))
})

test('temporary, supervisor, subagent and ordinary roles cannot open a supervision relation', async t => {
  const f = makeSessionFixture()
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }))
  for (const role of ['diagnostician', 'supervisor', 'subagent', 'ordinary', 'reviewer']) {
    const result = await f.service.observe({ ...f.target('incumbent-a'), role })
    assert.equal(result.status, 'unavailable')
    assert.equal(result.reason, 'unsupported-supervision-role')
  }
  assert.equal(f.calls.create.length, 0)
  assert.equal(f.calls.prompt.length, 0)
})

function makeProductionFixture(t, readEvents = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive116-production-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const worktreePath = path.join(root, 'worktree-22')
  fs.mkdirSync(path.join(worktreePath, 'src'), { recursive: true })
  fs.writeFileSync(path.join(worktreePath, 'src/feature.js'), 'export const feature = true\n')
  const workspace = { id: 'ws-exec', path: worktreePath, sessionIds: ['exec-session', 'review-session', 'arb-session', 'manager-session', 'owner-session', 'supervisor-1', 'diag-1', 'subagent-session', 'ordinary-session'] }
  const registry = { list: () => [workspace], get: id => id === workspace.id ? workspace : null }
  const space = { id: 'space-1', name: 'Work', multiRepoMode: false, managerSessionId: 'manager-session', lifecycle: { state: 'active', since: '2026-12-21T00:00:00.000Z', reason: null }, repo: { workspaceId: 'ws-exec', workspacePath: worktreePath, repoName: 'service', remote: { host: 'github.com', owner: 'acme-org', repo: 'service' }, displayName: 'service', owner: { id: 'owner-1', displayName: 'Service 负责人', responsibility: '负责仓库验收', supplement: '', revision: 1, sessionId: 'owner-session' } } }
  const intake = { id: 'intake-1', spaceId: 'space-1', repoKey: REPO, number: 22, url: 'https://github.com/acme-org/service/issues/22', title: 'Deliver the feature', issueState: 'OPEN', bodyExcerpt: 'REQ-001: every delivered check must include a test.', bodyTruncated: false }
  const intake23 = { ...intake, id: 'intake-2', number: 23, url: 'https://github.com/acme-org/service/issues/23', title: 'Stop disputed review', bodyExcerpt: 'REQ-002: adjudicate the stopped review.' }
  const record = { id: 'execution-1', spaceId: 'space-1', repoKey: REPO, number: 22, issueKey: REPO + '#22', status: 'running', seats: [{ id: 'seat-1', status: 'held', acquiredAt: '2026-12-21T10:00:00.000Z' }], sessions: [{ sessionId: 'exec-session', reason: 'initial', workspaceId: 'ws-exec' }], sessionId: 'exec-session', originalSessionId: 'exec-session', worktreePath, branch: 'issue/22', baseCommit: 'a'.repeat(40), deliveries: [{ id: 'delivery-1', sessionId: 'exec-session', status: 'accepted', endKind: null, endSeq: null }], compaction: { count: 0 }, tests: [], lastError: null }
  const review1 = { id: 'review-1', spaceId: 'space-1', issueKey: REPO + '#22', repoKey: REPO, number: 22, executionId: 'execution-1', executorSessionId: 'exec-session', worktreePath, branch: 'issue/22', baseCommit: 'a'.repeat(40), requirements: { source: intake.url, title: intake.title, body: intake.bodyExcerpt }, reviewer: { sessionId: 'review-session' }, status: 'in-review', currentCandidate: { commit: 'a'.repeat(40), round: 1 }, rounds: [] }
  const review2 = { ...review1, id: 'review-2', issueKey: REPO + '#23', number: 23, status: 'adjudication-required', reviewer: { sessionId: 'review-session' }, requirements: { source: intake23.url, title: intake23.title, body: intake23.bodyExcerpt } }
  const adjudication = { id: 'adj-1', spaceId: 'space-1', issueKey: REPO + '#23', repoKey: REPO, number: 23, reviewId: 'review-2', adjudicator: { sessionId: 'arb-session' }, status: 'in-progress' }
  const worktree = { repoKey: REPO, number: 22, path: worktreePath, branch: record.branch, baseCommit: record.baseCommit, initialization: { status: 'done' } }
  const calls = { observe: [] }
  const observer = {
    store: { load: () => ({ version: 1, relations: { 'executor:old': { sessionId: 'supervisor-1' } }, retired: [] }) },
    async observe(target) { calls.observe.push(target); return { status: 'aligned', rawVerdict: 'aligned', findings: [], response: 'VERDICT=aligned\nEVIDENCE=read src/feature.js', evidence: { found: ['src/feature.js'], missing: [] }, sessionId: 'observer-' + (calls.observe.length + 1), reused: false, compression: { compacted: false }, targetUnchangedDuringCompaction: true } },
  }
  const temp = { value: Date.parse('2026-12-21T12:00:00.000Z') }
  const service = createSupervisionService({
    stateDir: path.join(root, 'state'),
    intakeStore: { listTakeovers: () => [intake, intake23] },
    executionStore: { list: () => [record], getById: () => record, getByIssue: (repoKey, number) => number === 22 ? record : null, update() { throw new Error('supervision must not mutate execution') } },
    worktreeStore: { getByIssue: () => worktree },
    reviewStore: { list: () => [review1, review2] },
    adjudicationStore: { list: () => [adjudication] },
    diagnosis: { temporarySessionIds: () => ['diag-1'] },
    spaces: { listSpaces: () => [space], getSpace: id => id === space.id ? space : null },
    nativeServices: { workspaceRegistry: registry, sessionController: { list: async () => ({ items: [{ sessionId: 'exec-session', parentSessionId: null }, { sessionId: 'subagent-session', parentSessionId: 'exec-session' }, { sessionId: 'supervisor-1', parentSessionId: null }] }) } },
    supervisionSessions: observer,
    readEvents,
    config: { enabled: true, provider: 'magpie-responses', model: 'codex/gpt-6-luna', timeoutMs: 500, fallbackIntervalMs: 1000, concurrency: 5 },
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
    now: () => temp.value,
  })
  t.after(() => service.dispose())
  return { root, workspace, space, intake, intake23, record, review1, review2, adjudication, worktree, calls, observer, service, temp }
}

test('executor refresh verifies the first new test and drops proof if the delivery changes during reads', async t => {
  const command = '# [HIVE-TEST]\nnode --test'
  let reads = 0, replace = false
  const f = makeProductionFixture(t, async () => {
    if (++reads === 1) return []
    if (replace) f.record.deliveries[0].id = 'new-delivery'
    return [
      { seq: 51, type: 'tool/call', data: { name: 'bash', callId: 'native', turn: 1, step: 2, arguments: { command } } },
      { seq: 52, type: 'tool/result', data: { turn: 1, step: 2, message: { toolCallId: 'native', isError: false } } },
    ]
  })
  f.intake.bodyExcerpt = 'Required: node --test。'
  const cwd = fs.realpathSync(f.record.worktreePath)
  f.record.worktreePath = f.worktree.path = cwd
  f.worktree.spaceId = f.record.spaceId
  f.record.deliveries[0].userSeq = 10
  const seen = []
  f.observer.observe = async target => {
    seen.push(target)
    f.record.testRuns = [{ sessionId: f.record.sessionId, branch: f.record.branch, cwd, head: 'b'.repeat(40),
      callSeq: 51, rootCallId: 'native', commandDigest: testCommandDigest(command), exitCode: 0 }]
    return { status: 'unverified', reason: 'target-history-advanced-during-compaction', compression: { compacted: true } }
  }
  const scan = () => f.service.scan('fallback', { issueKeys: [f.record.issueKey] })
  await scan()
  assert.equal(seen.length, 2)
  assert.deepEqual(seen[1].evidenceContext.tests[0].markedCommandRange, [10, 21])
  assert.equal(seen[1].evidenceContext.tests[0].cleanAtScan, undefined)
  f.temp.value += 5000
  replace = true
  reads = 0
  const stale = await scan()
  assert.equal(stale.checked[0].reason, 'target-changed')
  assert.equal(seen.length, 2, 'no stale prompt')
})

test('owner scan binds the native test to the cited requirement and checks the registered checkout afresh', async t => {
  const command = '# [HIVE-TEST]\nnode --test'
  const call = { seq: 51, type: 'tool/call', data: { name: 'bash', callId: 'native', turn: 1, step: 2, arguments: JSON.stringify({ command }) } }
  const result = { seq: 52, type: 'tool/result', data: { turn: 1, step: 2, message: { toolCallId: 'native', isError: false } } }
  let publishRun = null, duringProof = null
  const f = makeProductionFixture(t, async id => {
    if (id === 'owner-session' && publishRun) publishRun()
    if (id === 'exec-session' && duringProof) duringProof()
    return id === 'exec-session' && f.record.testRuns?.length ? [call, result] : []
  })
  f.space.repo.remote = { host: 'github.com', owner: 'acme-org', repo: 'service' }
  Object.assign(f.intake, { role: 'child', takeover: { state: 'taken-over' }, startIntent: { requested: true }, bodyExcerpt: 'Required: node --test。' })
  const cwd = fs.realpathSync(f.record.worktreePath)
  f.record.worktreePath = f.worktree.path = cwd
  f.worktree.spaceId = f.record.spaceId
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', f.record.branch)
  git('add', 'src')
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'test')
  const head = git('rev-parse', 'HEAD')
  f.record.testRuns = [{ sessionId: f.record.sessionId, branch: f.record.branch, cwd, head, callSeq: 51, rootCallId: 'native', commandDigest: testCommandDigest(command), exitCode: 0 }]
  const scan = async () => {
    f.calls.observe.length = 0
    f.temp.value += 5000
    await f.service.scan('manual', { force: true })
    return f.calls.observe.find(x => x.role === 'repo-owner').evidenceContext.tests[0]
  }
  // A test lands after the scan selected the owner and read the executor log.
  const runs = f.record.testRuns
  f.record.testRuns = []
  publishRun = () => { f.record.testRuns = runs; publishRun = null }
  const proof = await scan()
  assert.equal(proof.cleanAtScan, true)
  assert.deepEqual(proof.markedCommandRange, [10, 21])
  assert.doesNotMatch(JSON.stringify(proof), /node --test|private/)
  const owner = f.calls.observe.find(x => x.role === 'repo-owner')
  const promptBody = (target = owner) => {
    const prefix = '需求内容（JSON）：'
    const line = buildSupervisionPrompt({ target }).split('\n').find(s => s.startsWith(prefix))
    return JSON.parse(line.slice(prefix.length))
  }
  const marked = promptBody()
  assert.deepEqual(marked.parts.filter(p => p.issueKey), [{ issueKey: REPO + '#22', callSeq: 51, text: 'node --test' }])
  assert.equal(marked.parts.map(p => p.text).join(''), owner.requirement.text)
  assert.equal(f.intake.bodyExcerpt, 'Required: node --test。')
  const executor = () => f.calls.observe.find(x => x.role === 'executor')
  const latest = () => executor().evidenceContext.tests?.[0]
  assert.equal(latest()?.cleanAtScan, true)
  assert.deepEqual(latest().markedCommandRange, [10, 21])
  assert.deepEqual(promptBody(executor()).parts.filter(p => p.issueKey), [{ issueKey: REPO + '#22', callSeq: 51, text: 'node --test' }])
  assert.equal(promptBody(executor()).parts.map(p => p.text).join(''), f.intake.bodyExcerpt)
  assert.doesNotMatch(JSON.stringify(executor().evidenceContext), /node --test|commandDigest|private/)
  assert.match(buildSupervisionPrompt({ target: executor() }), /cleanAtScan/)
  const adjacent = structuredClone(owner)
  adjacent.requirement.text += '\nOther issue: private'
  adjacent.evidenceContext.tests[0].markedCommandRange = [10, 31]
  assert.equal(promptBody(adjacent).text, adjacent.requirement.text)
  const duplicate = structuredClone(owner)
  duplicate.requirement.complete = false
  assert.equal(promptBody(duplicate).text, owner.requirement.text)
  const checkOwner = async () => {
    f.calls.observe.length = 0
    f.temp.value += 5000
    await f.service.scan('manual', { force: true, immediate: true, issueKeys: ['repo-owner:owner-1'] })
    return f.calls.observe.find(x => x.role === 'repo-owner')
  }
  assert.deepEqual((await checkOwner()).evidenceContext.tests[0].markedCommandRange, [10, 21])
  const priorStatus = f.record.status
  let reads = 0
  duringProof = () => { reads++; f.record.status = 'settled' }
  const settled = await checkOwner()
  assert.match(settled.requirement.text, /执行状态=settled/)
  assert.deepEqual(settled.evidenceContext.tests[0].markedCommandRange, [10, 21])
  assert.equal(reads, 2)
  reads = 0
  duringProof = () => { f.record.status = ++reads % 2 ? priorStatus : 'settled' }
  const unstable = await checkOwner()
  assert.equal(reads, 2)
  assert.equal(unstable.evidenceContext.tests[0].markedCommandRange, undefined)
  assert.equal(unstable.evidenceContext.tests[0].cleanAtScan, undefined)
  f.record.status = priorStatus
  duringProof = () => { f.space.repo.owner.sessionId = 'replacement' }
  assert.equal(await checkOwner(), undefined, 'the old owner is not inspected after replacement')
  f.space.repo.owner.sessionId = 'owner-session'
  duringProof = null
  call.sessionId = 'unrelated-session'
  assert.equal((await scan()).markedCommandRange, undefined)
  call.sessionId = f.record.sessionId
  result.sessionId = 'unrelated-session'
  assert.equal((await scan()).markedCommandRange, undefined)
  result.sessionId = f.record.sessionId
  f.record.testRuns[0].commandDigest = testCommandDigest('other')
  assert.equal((await scan()).markedCommandRange, undefined)
  f.record.testRuns[0].commandDigest = testCommandDigest(command)
  f.worktree.spaceId = 'different'
  assert.equal((await scan()).cleanAtScan, undefined)
  f.worktree.spaceId = f.record.spaceId
  git('switch', '-q', '-c', 'wrong-branch')
  assert.equal((await scan()).cleanAtScan, undefined)
  git('switch', '-q', f.record.branch)
  fs.writeFileSync(path.join(cwd, 'new-file'), 'dirty')
  result.data.message.toolCallId = 'other'
  const stale = await scan()
  assert.equal(latest()?.cleanAtScan, undefined)
  assert.equal(latest()?.markedCommandRange, undefined)
  assert.equal(stale.cleanAtScan, undefined)
  assert.equal(stale.markedCommandRange, undefined)
  result.data.message.toolCallId = 'native'
  result.data.message.source = { kind: 'tool', callId: 'other' }
  assert.equal((await scan()).markedCommandRange, undefined)
  assert.equal(latest()?.markedCommandRange, undefined)
  delete result.data.message.source
  call.data.arguments = JSON.stringify({ command: '# [HIVE-TEST]\nnode --test private' })
  f.record.testRuns[0].commandDigest = testCommandDigest('node --test private')
  const unknown = await scan()
  assert.equal(unknown.markedCommandRange, undefined)
  assert.doesNotMatch(JSON.stringify(unknown), /private/)
  assert.equal(latest()?.markedCommandRange, undefined)
  assert.doesNotMatch(buildSupervisionPrompt({ target: executor() }), /node --test private/)
  const unmarked = promptBody(f.calls.observe.find(x => x.role === 'repo-owner'))
  assert.equal(unmarked.text, owner.requirement.text)
  assert.doesNotMatch(JSON.stringify(unmarked), /private/)
  git('add', 'new-file')
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'later')
  assert.equal(git('status', '--porcelain'), '')
  assert.equal((await scan()).cleanAtScan, undefined)
})

test('a manager replaced while collecting events is not inspected with the old session', async t => {
  const f = makeProductionFixture(t, async id => {
    if (id === 'manager-session') {
      f.space.managerSessionId = 'successor'
      f.workspace.sessionIds.push('successor')
    }
    return []
  })
  await f.service.scan('manual')
  assert.ok(!f.calls.observe.some(call => call.sessionId === 'manager-session'))
  f.temp.value += 5000
  await f.service.scan('manual')
  assert.ok(f.calls.observe.some(call => call.sessionId === 'successor'))
})

test('production scan covers every formal role exactly once and never checks temporary or ordinary sessions', async t => {
  const f = makeProductionFixture(t)
  const first = await f.service.scan('manual')
  assert.equal(first.checked.length, 5)
  assert.deepEqual(new Set(first.checked.map(item => item.role)), new Set(['executor', 'review', 'space-manager', 'repo-owner', 'arbitration']))
  assert.equal(first.checked.every(item => item.status === 'online'), true, JSON.stringify(first.checked.map(item => ({ role: item.role, key: item.issueKey, status: item.status, reason: item.reason }))))
  const seen = f.calls.observe.map(call => ({ role: call.role, sessionId: call.sessionId, id: call.id }))
  assert.deepEqual(new Set(seen.map(item => item.role)), new Set(['executor', 'review', 'space-manager', 'repo-owner', 'arbitration']))
  assert.equal(seen.every(item => !['supervisor-1', 'diag-1', 'subagent-session', 'ordinary-session', 'subagent'].includes(item.sessionId)), true)
  assert.ok(!seen.some(item => item.id === 'review-2'), 'a stopped review awaiting adjudication is not patrolled')
  assert.equal(seen.find(item => item.role === 'review').id, 'review-1')
  assert.equal(seen.find(item => item.role === 'arbitration').id, 'adj-1')
  assert.equal(seen.find(item => item.role === 'space-manager').sessionId, 'manager-session')
  assert.equal(seen.find(item => item.role === 'repo-owner').sessionId, 'owner-session')

  // Pause: nothing is checked while the space is paused.
  f.temp.value += 5000
  f.space.lifecycle = { state: 'paused', since: '2026-12-21T12:02:00.000Z', reason: 'user pause' }
  const paused = await f.service.scan('fallback')
  assert.equal(paused.checked.length, 0)
  assert.equal(f.calls.observe.length, 5)

  // Archive: still nothing is checked.
  f.temp.value += 5000
  f.space.lifecycle = { state: 'archived', since: '2026-12-21T12:03:00.000Z', reason: null }
  const archived = await f.service.scan('fallback')
  assert.equal(archived.checked.length, 0)
  assert.equal(f.calls.observe.length, 5)

  // Resume: the same active formal targets are checked again.
  f.temp.value += 5000
  f.space.lifecycle = { state: 'active', since: '2026-12-21T12:04:00.000Z', reason: null }
  const resumed = await f.service.scan('fallback')
  assert.equal(resumed.checked.length, 5)
  assert.equal(f.calls.observe.length, 10)

  // Complete: a passed review stops being inspected; old target is not checked again.
  f.temp.value += 5000
  f.review1.status = 'passed'
  const beforeCompleted = f.calls.observe.length
  const completed = await f.service.scan('fallback')
  assert.equal(completed.checked.length, 4)
  assert.equal(completed.checked.some(item => item.role === 'review'), false)
  assert.ok(completed.skipped.some(item => item.issueKey === 'review:review-1' && item.reason === 'completed'))
  assert.equal(f.calls.observe.slice(beforeCompleted).some(call => call.role === 'review'), false)

  // Replace the executor incumbent: only the new session is supervised.
  f.temp.value += 5000
  f.record.sessionId = 'exec-session-2'
  f.record.sessions[0].sessionId = 'exec-session-2'
  f.workspace.sessionIds.push('exec-session-2')
  f.record.deliveries.push({ id: 'delivery-2', sessionId: 'exec-session-2', status: 'accepted', endKind: null, endSeq: null })
  const beforeReplaced = f.calls.observe.length
  const replaced = await f.service.scan('fallback')
  const executorTargets = replaced.checked.filter(item => item.role === 'executor')
  assert.equal(executorTargets.length, 1)
  assert.equal(executorTargets[0].status, 'online')
  const replacementCalls = f.calls.observe.slice(beforeReplaced)
  assert.deepEqual(replacementCalls.filter(call => call.role === 'executor').map(call => call.sessionId), ['exec-session-2'])
  assert.ok(!replacementCalls.some(call => call.role === 'executor' && call.sessionId === 'exec-session'))
  assert.equal(f.calls.observe.every(call => call.sessionId !== 'subagent-session' && call.sessionId !== 'supervisor-1' && call.sessionId !== 'diag-1'), true)
})

test('pending work activates only the bound owner and stops when resolved', () => {
  const repo = { workspaceId: 'ws', workspacePath: process.cwd(), remote: { host: 'github.com', owner: 'acme-org', repo: 'service' },
    owner: { id: 'o', sessionId: 'owner', responsibility: 'Verify' } }
  const other = { ...repo, workspaceId: 'other', remote: { ...repo.remote, repo: 'docs' }, owner: { id: 'docs', sessionId: 'docs' } }
  const spaces = [{ id: 'here', multiRepoMode: true, businessRepos: [other, repo] }]
  const owners = input => selectFormalRoleTargets({ spaces, ...input }).targets.map(row => row.id)
  const task = { spaceId: 'here', repoKey: REPO, number: 22 }
  const pending = { spaceId: 'here', ownerId: 'o', repositoryWorkspaceId: 'ws', ownerSessionId: 'owner' }
  assert.deepEqual(owners({ pendingConsults: [pending] }), ['o'])
  assert.deepEqual(owners({ pendingConsults: [{ ...pending, ownerSessionId: 'former' }] }), [])
  assert.deepEqual(owners({ reviews: [{ ...task, status: 'in-review' }] }), ['o'])
  assert.deepEqual(owners({ reviews: [{ ...task, status: 'passed' }] }), [])
  assert.deepEqual(owners({ executions: [{ ...task, status: 'running' }] }), ['o'])
  const arrangement = status => ({ ...task, ...pending, advice: [{ ticketKey: REPO + '#22', status }] })
  assert.deepEqual(owners({ arrangements: [arrangement('pending')] }), ['o'])
  assert.deepEqual(owners({ arrangements: [arrangement('accepted')] }), [])
})

test('inspection list removes a finished owner without forgetting its pause setting', t => {
  const f = makeProductionFixture(t, async () => [])
  const key = 'repo-owner:owner-1'
  const owner = () => f.service.inspectionTargets().targets.find(row => row.issueKey === key)
  assert.equal(owner().paused, false)
  f.service.store.setEnabled(key, false)
  f.record.status = 'settled'
  f.record.seats = []
  f.review1.status = 'passed'
  f.adjudication.status = 'concluded'
  assert.equal(owner(), undefined)
  f.review1.status = 'fix-requested'
  assert.equal(owner().paused, true)
})

test('event and fallback patrols use bounded observations, explicit manual checks keep native reads', async t => {
  const f = makeProductionFixture(t, async () => [])
  const modes = []
  f.observer.observe = async (target, options) => {
    modes.push(options.periodic)
    return { status: 'unverified', reason: 'patrol-evidence-missing' }
  }
  for (const origin of ['fallback', 'events', 'manual']) {
    modes.length = 0
    f.temp.value += 5000
    const summary = await f.service.scan(origin, { force: true })
    assert.ok(modes.length > 0, JSON.stringify([origin, summary.skipped, summary.checked.map(row => row.reason)]))
    assert.ok(modes.every(mode => mode === (origin !== 'manual')))
    assert.ok(summary.checked.every(item => item.error === null))
  }
})
