// #184 fixed-candidate repair: write-time authority/policy checks on public main-delivery paths.
import { resumeManagement } from './resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openFinalCandidateStore } from '../plugin/dsh-ghost-hive/lib/final-candidate-store.js'
import { openMainSettleStore } from '../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { openStartAuthorizationStore } from '../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { openLifecycleGate } from '../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { parseIssueReference } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { approveRepoDelivery, settleMainIssue, planFingerprintOf } from '../plugin/dsh-ghost-hive/lib/main-settle.js'
import { apply as applyPlugin } from '../plugin/dsh-ghost-hive/index.js'
import { getHostEntry } from '../plugin/dsh-ghost-hive/lib/host-registry.js'

const MAIN = 'session-main'
const REPO = 'github.com/acme-org/service'
const MAIN_KEY = REPO + '#60'
const MAIN_REF = 'acme-org/service#60'
const CHILD_KEY = REPO + '#61'
const CANDIDATE = 'a'.repeat(40)
const TARGET = 'dev'
const T1 = 'b'.repeat(40)
const T2 = '2'.repeat(40)
const NOW = '2026-12-26T00:00:00.000Z'

function turnEvents(sessionId, text, seq = 10) {
  return [
    { type: 'turn/start', seq: seq - 1, time: 1000 + seq - 1, data: { sessionId } },
    { type: 'user/message', seq, time: 1000 + seq, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
  ]
}

async function makeEnv(t, { reportOnly = false, candidate = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-h184-write-guard-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state'); fs.mkdirSync(stateDir, { recursive: true })
  const wsDir = path.join(root, 'ws'); fs.mkdirSync(wsDir, { recursive: true })
  // Offline local Git only: a temp worktree with a temp bare origin (never the real remote/user config).
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
  const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, stdio: 'ignore' })
  git(wsDir, ['init', '-q', '-b', TARGET])
  fs.writeFileSync(path.join(wsDir, 'README.md'), 'local fixture\n')
  git(wsDir, ['add', 'README.md'])
  git(wsDir, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'fixture'])
  const bareDir = path.join(root, 'origin.git'); fs.mkdirSync(bareDir)
  git(bareDir, ['init', '--bare', '-q'])
  git(wsDir, ['remote', 'add', 'origin', bareDir])
  git(wsDir, ['push', '-q', 'origin', TARGET])
  const workspace = { id: 'ws-1', path: wsDir, title: 'ws-1', sessionIds: [MAIN] }
  const workspaceRegistry = { get: id => (id === workspace.id ? workspace : undefined), list: () => [workspace] }
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = store.createSpace({ name: 'Project', multiRepoMode: false })
  store.bindWorkspace({ spaceId: space.id, workspace, repoFacts: { repoName: 'service', gitRoot: wsDir, remote: { name: 'origin', host: 'github.com', owner: 'acme-org', repo: 'service', url: 'https://github.com/acme-org/service.git' }, account: { login: 'bot', status: 'verified' }, devBranch: { name: TARGET } }, displayName: 'service' })
  store.setManagerSession({ spaceId: space.id, sessionId: MAIN })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const mainBody = '完成后需要正式合入并交付。'
  const body = reportOnly ? '仅报告即可，无需代码变更，不要求合入或部署。' : mainBody
  const mainIssue = { number: 60, title: '主单', bodyExcerpt: mainBody, bodyTruncated: false, state: 'OPEN', labels: [], url: 'https://github.com/acme-org/service/issues/60', author: 'owner', updatedAt: NOW }
  intakeStore.takeOver({ space: store.getSpace(space.id), ref: parseIssueReference(MAIN_REF), issue: mainIssue, sessionId: MAIN, startRequested: true, claimMainSession: true })
  {
    const file = path.join(stateDir, 'intakes.json')
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    const main = doc.intakes[0]
    main.plan = { version: 1, truncated: false, items: [{ key: MAIN_KEY, role: 'root', included: true, cancelled: false, repoKey: REPO }, { key: CHILD_KEY, role: 'child', included: true, cancelled: false, repoKey: REPO, number: 61, title: '子单' }] }
    const child = { ...structuredClone(main), id: 'intake-child-61', number: 61, url: 'https://github.com/acme-org/service/issues/61', title: '子单', bodyExcerpt: body, baseline: { ...structuredClone(main.baseline), title: '子单', body, bodyTruncated: false }, role: 'child', parentKey: MAIN_KEY, directParentKey: MAIN_KEY, plan: undefined, researchDeliveries: [{ id: 'research-61-1', digest: '1'.padStart(64, '0'), deliveredAt: NOW, sessionId: MAIN, model: null, markdown: '## 调研交付', findings: [], pendingDecisions: [], remote: { state: 'posted', commentUrl: 'https://github.com/acme-org/service/issues/61#issuecomment-1', commentId: 1 } }] }
    doc.intakes.push(child)
    fs.writeFileSync(file, JSON.stringify(doc, null, 2))
  }
  const policyStore = openStartAuthorizationStore({ filePath: path.join(stateDir, 'start-authorization.json') })
  const candidateStore = openFinalCandidateStore(path.join(stateDir, 'final-candidates.json'))
  if (candidate) candidateStore.register({
    spaceId: space.id, mainKey: REPO, mainNumber: 60, repoKey: REPO, host: 'github.com', owner: 'acme-org', repo: 'service',
    iterationId: 'iteration-fixture', integrationBranch: 'dev-acme--org-service-60', headBranch: 'dev-final', targetBranch: TARGET,
    headCommit: CANDIDATE, integrationHead: CANDIDATE, targetBaseCommit: T1, targetTip: T1, scene: { kind: 'fixture' },
    sources: [{ issueKey: CHILD_KEY, number: 61, executionId: 'exec-61', reviewId: 'review-61', executionPrId: 'execpr-61', integrationMergeId: 'merge-61', candidateCommit: CANDIDATE, mergeCommit: CANDIDATE, changedFiles: ['module.js'], checks: { rerun: [], reused: [{ command: 'true' }] }, review: { round: 1, verdict: 'pass', tests: [{ command: 'true' }] }, settled: true }],
    drift: { changed: false, advancedFiles: [], conflicted: false, resolvedCommit: null }, verification: { reused: [{ command: 'true' }], rerun: [] }, joint: { expectations: [], complete: true }, gaps: [], risks: [], complete: true, status: 'prepared',
    pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' }, prReadback: null, history: [], bodySync: 'synced', pendingBody: null, pendingPush: null, planFingerprint: 'fixture', lastError: null, attempts: 1, lastWritePhase: null,
  })
  const calls = { merge: 0, close: 0 }
  const currentState = { state: 'open', events: [] }
  const issueAdapter = {
    authenticate: async () => ({ login: 'bot' }),
    readIntegrationState: async () => ({ containsMerge: true, parents: [T1, CANDIDATE], affectedPaths: [{ path: 'module.js' }], revertedPaths: [], modifiedPaths: [] }),
    readIssue: async ({ number }) => ({ number, url: 'https://github.com/acme-org/service/issues/' + number, title: number === 60 ? '主单' : '子单', body, state: number === 60 ? currentState.state : 'open' }),
    readIssueEvents: async () => currentState.events,
    closeIssue: async () => { calls.close += 1; currentState.state = 'closed'; currentState.events = [{ id: '11', event: 'closed', actor: 'bot', at: NOW }]; return { number: 60, state: 'closed', closedAt: NOW } },
  }
  const mergeAdapter = {
    authenticate: async () => ({ login: 'bot' }),
    readPr: async () => ({ number: 1000, state: 'open', merged: false, mergeable: true, base: { owner: 'acme-org', repo: 'service' }, head: { owner: 'acme-org', repo: 'service' }, baseRefName: TARGET, headRefName: 'dev-final', headSha: CANDIDATE }),
    readProtection: async () => ({}), readCheckConclusions: async () => [],
    merge: async () => { calls.merge += 1; return { merged: true, sha: T1 } },
  }
  const tools = new Map(); const noop = () => {}; const disposers = []
  t.after(() => { for (const dispose of disposers.reverse()) { try { dispose() } catch {} } })
  const stubs = { tools: { register: def => tools.set(def.name, def) }, logger: { info: noop, warn: noop, error: noop, debug: noop }, workspaceRegistry, sessionController: { state: async () => ({ running: false }) }, sessions: {}, agents: {}, permissionPresets: {}, llm: {}, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: { ask: async () => ({ answers: [] }) } }
  const ctx = { get: name => stubs[name], on: noop, emit: noop, workspaceRegistry, effect: factory => { const result = factory(); if (typeof result === 'function') disposers.push(result) }, reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, inject: (_d, cb) => cb(ctx) }
  applyPlugin(ctx, { stateDir, startAuthorizationStore: policyStore, settleAdapters: { issue: issueAdapter, merge: mergeAdapter } })
  const host = getHostEntry('dsh-ghost-hive')
  let events = turnEvents(MAIN, '核实整体交付并关单')
  const agent = { session: { id: MAIN, header: { id: MAIN, cwd: wsDir }, readEvents: async () => events } }
  await resumeManagement(tools.get('hive_lifecycle'), MAIN, wsDir)
  async function run(name, args) { try {
    return { ok: true, value: await tools.get(name).execute(args, { agent, signal: new AbortController().signal }) }
  } catch (error) { return { ok: false, code: error?.code ?? null, message: error?.message ?? String(error) } } }
  return { stateDir, store, space, intakeStore, candidateStore, policyStore, host, mainStore: host.mainSettleStore, calls, issueAdapter, mergeAdapter, run, setTurn: text => { events = turnEvents(MAIN, text) } }
}

test('hive_settle_main_issue write guard: paused space and disabled Hive refuse with zero close', async t => {
  const paused = await makeEnv(t, { reportOnly: true })
  paused.setTurn('暂停空间 Project')
  const pauseResult = await paused.run('hive_pause_space', { spaceId: paused.space.id, reason: 'test pause' })
  assert.equal(pauseResult.ok, true, pauseResult.message)
  paused.setTurn('核实整体交付并关单')
  const p = await paused.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(p.ok, false, JSON.stringify(p)); assert.equal(p.code, 'SPACE_NOT_ACTIVE', p.message); assert.equal(paused.calls.close, 0)
  const disabled = await makeEnv(t, { reportOnly: true })
  openLifecycleGate(path.join(disabled.stateDir, 'lifecycle.json')).beginDisable({ reason: 'test disable', inFlight: [] })
  const d = await disabled.run('hive_settle_main_issue', { main: MAIN_REF })
  assert.equal(d.ok, false); assert.equal(d.code, 'SPACE_NOT_ACTIVE', d.message); assert.equal(disabled.calls.close, 0)
})

test('hive_approve_main_delivery write guard: forbid refuses zero approval; async pause during account read also refuses zero approval', async t => {
  const forbid = await makeEnv(t, { candidate: true })
  forbid.policyStore.setForbidden({ scope: 'global' }, true)
  forbid.setTurn('批准交付 main=' + MAIN_KEY + ' repo=' + REPO + ' candidate=' + CANDIDATE)
  const f = await forbid.run('hive_approve_main_delivery', {})
  assert.equal(f.ok, false, JSON.stringify(f)); assert.equal(f.code, 'MERGE_FORBIDDEN_BY_POLICY', f.message); assert.equal(forbid.mainStore.list().length, 0)
  const approvalText = '批准交付 main=' + MAIN_KEY + ' repo=' + REPO + ' candidate=' + CANDIDATE
  const paused = await makeEnv(t, { candidate: true })
  const auth = paused.mergeAdapter.authenticate
  paused.mergeAdapter.authenticate = async input => {
    // Pause through the real public entry against the plugin's own live store while approval async verification is in flight.
    paused.setTurn('暂停空间 Project')
    const pauseResult = await paused.run('hive_pause_space', { spaceId: paused.space.id, reason: 'async pause' })
    assert.equal(pauseResult.ok, true, pauseResult.message)
    paused.setTurn(approvalText)
    return auth(input)
  }
  paused.setTurn(approvalText)
  const p = await paused.run('hive_approve_main_delivery', {})
  assert.equal(p.ok, false, JSON.stringify(p)); assert.equal(p.code, 'SPACE_NOT_ACTIVE', p.message); assert.equal(paused.mainStore.list().length, 0)
})

test('the previous manager cannot approve after handover during live account verification', async t => {
  const fx = await makeEnv(t, { candidate: true })
  fx.mergeAdapter.authenticate = async () => {
    fx.host.store.replaceManagerSession({ spaceId: fx.space.id, sessionId: 'next-manager', expectedSessionId: MAIN })
    return { login: 'bot' }
  }
  fx.setTurn('批准交付 main=' + MAIN_KEY + ' repo=' + REPO + ' candidate=' + CANDIDATE)
  const result = await fx.run('hive_approve_main_delivery', {})
  assert.equal(fx.host.store.getSpace(fx.space.id).managerSessionId, 'next-manager')
  assert.equal(result.code, 'CALLER_NOT_AUTHORIZED', result.message)
  assert.equal(fx.mainStore.list().length, 0)
})

function approveScene(t, { authorizationStore = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-h184-approve-scene-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openMainSettleStore(path.join(dir, 'settles.json'))
  const space = { id: 'space-1', name: 's', multiRepoMode: false, repo: { workspaceId: 'ws-1', workspacePath: dir, remote: { name: 'origin', host: 'github.com', owner: 'acme-org', repo: 'service', url: 'https://github.com/acme-org/service.git' }, account: { login: 'bot', status: 'verified' }, devBranch: { name: TARGET }, devBranchName: TARGET } }
  const intake = { repoKey: REPO, number: 60, spaceId: 'space-1', mainSessionId: 'session-main', scope: { state: 'active' }, title: 'main', url: 'https://github.com/acme-org/service/issues/60', issueState: 'OPEN', takeover: { state: 'taken-over' }, plan: { version: 1, truncated: false, items: [{ key: MAIN_KEY, role: 'root', included: true, cancelled: false, repoKey: REPO }, { key: REPO + '#61', role: 'child', included: true, cancelled: false, repoKey: REPO }] } }
  const candidate = { id: 'final-candidate-1', spaceId: 'space-1', mainKey: REPO, mainNumber: 60, repoKey: REPO, headCommit: CANDIDATE, headBranch: 'dev-final', targetBranch: TARGET, status: 'prepared', complete: true, stale: false, bodySync: 'synced', pendingPush: null, risks: [], gaps: [], drift: { advancedFiles: [] }, createdAt: NOW, pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' }, sources: [{ issueKey: REPO + '#61', executionId: 'exec-61', reviewId: 'review-61', candidateCommit: CANDIDATE, changedFiles: ['a.js'] }] }
  const calls = { auth: 0, merge: 0 }
  const mergeAdapter = { authenticate: async () => { calls.auth += 1; return { login: 'bot' } }, readPr: async () => null, readProtection: async () => ({}), readCheckConclusions: async () => [], merge: async () => { calls.merge += 1; return { merged: true, sha: T1 } } }
  const args = { space, intake, intakeStore: { getTakeover: () => intake }, repoKey: REPO, candidateCommit: CANDIDATE, candidateStore: { list: () => [candidate] }, mainSettleStore: store, mergeAdapter, authorizationStore, exec: async () => ({ stdout: T1 + '\n' }), userTurn: { sessionId: 'session-main', seq: 10, at: NOW, text: '批准交付 main=' + MAIN_KEY + ' repo=' + REPO + ' candidate=' + CANDIDATE } }
  return { store, calls, args }
}

test('approveRepoDelivery core: assertPreWrite async refusal leaves zero approval', async t => {
  const s = approveScene(t)
  const phases = []
  s.args.assertPreWrite = async ({ phase }) => { phases.push(phase); if (phase === 'approve-seal') throw Object.assign(new Error('paused during async verification'), { code: 'SPACE_NOT_ACTIVE' }) }
  const err = await approveRepoDelivery(s.args).catch(error => error)
  assert.equal(err.code, 'SPACE_NOT_ACTIVE', err.message)
  assert.deepEqual(phases, ['approve-entry', 'approve-seal'])
  assert.equal(s.calls.auth, 1)
  assert.equal(s.store.list().length, 0)
})

test('approveRepoDelivery core: policy forbid introduced during async verification refuses zero approval', async t => {
  const s = approveScene(t)
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-h184-policy-')), 'policy.json')
  const policyStore = openStartAuthorizationStore({ filePath: file })
  s.args.authorizationStore = policyStore
  const auth = s.args.mergeAdapter.authenticate
  s.args.mergeAdapter.authenticate = async input => { policyStore.setForbidden({ scope: 'global' }, true); return auth(input) }
  const err = await approveRepoDelivery(s.args).catch(error => error)
  assert.equal(err.code, 'MERGE_FORBIDDEN_BY_POLICY', err.message)
  assert.equal(s.store.list().length, 0)
})

test('settleMainIssue core: authority revoked while async archive gate is pending writes no close seal and closes nothing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-h184-settle-core-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = openMainSettleStore(path.join(dir, 'settles.json'))
  const space = { id: 'space-1', multiRepoMode: false, repo: { workspaceId: 'ws-1', workspacePath: dir, repoName: 'service', displayName: 'service', remote: { name: 'origin', url: 'https://' + REPO + '.git', host: 'github.com', owner: 'acme-org', repo: 'service' }, account: { status: 'verified', login: 'alice', host: 'github.com' }, devBranch: { name: 'dev' } } }
  const body = '完成后需要正式合入，不要求发布或部署。'
  const intake = { repoKey: REPO, number: 60, spaceId: 'space-1', mainSessionId: 'session-main-1', title: 'main issue', url: 'https://' + REPO + '/issues/60', issueState: 'OPEN', takeover: { state: 'taken-over' }, bodyExcerpt: body, bodyTruncated: false, baseline: { version: 1, capturedAt: NOW, title: 'main issue', body, bodyTruncated: false, state: 'OPEN', labels: [], subIssues: [] } }
  const trusted = { ...intake, scope: { state: 'active' }, plan: { items: [{ role: 'root', included: true, cancelled: false, key: MAIN_KEY, repoKey: REPO }, { role: 'child', included: true, cancelled: false, key: CHILD_KEY, repoKey: REPO }] } }
  const candidate = { id: 'final-candidate-1', spaceId: 'space-1', mainKey: REPO, mainNumber: 60, repoKey: REPO, status: 'prepared', stale: false, bodySync: 'synced', pendingPush: null, complete: true, headCommit: CANDIDATE, targetBranch: TARGET, headBranch: 'dev-final', createdAt: NOW, pr: { number: 1000, url: 'https://' + REPO + '/pull/1000' }, sources: [{ issueKey: CHILD_KEY, changedFiles: ['a.js'] }], risks: [], gaps: [], drift: { advancedFiles: [] } }
  const issue = { state: 'open', events: [], closeCount: 0 }
  const issueAdapter = {
    readIntegrationState: async () => ({ containsMerge: true, parents: [T1, CANDIDATE], affectedPaths: [{ path: 'a.js' }], revertedPaths: [], modifiedPaths: [] }),
    readIssue: async ({ number } = {}) => ({ number: Number(number) || 60, url: 'https://' + REPO + '/issues/' + (Number(number) || 60), title: 'main issue', body, state: issue.state }),
    readIssueEvents: async () => issue.events,
    closeIssue: async () => { issue.closeCount += 1; issue.state = 'closed'; issue.events = [{ id: '11', event: 'closed', actor: 'alice', at: NOW }]; return { number: 60, state: 'closed', closedAt: NOW } },
  }
  const mergeAdapter = { authenticate: async () => ({ login: 'alice' }), readPr: async () => null, readProtection: async () => ({}), readCheckConclusions: async () => [], merge: async () => { throw new Error('must not merge') } }
  const record = store.approve({ spaceId: 'space-1', mainKey: REPO, mainNumber: 60, repoKey: REPO, candidateId: 'final-candidate-1', pr: { number: 1000, url: 'https://' + REPO + '/pull/1000' }, approval: { candidateCommit: CANDIDATE, targetBranch: TARGET, approvedBy: 'alice', approvedAt: NOW, instruction: '批准交付', source: { kind: 'native-user-turn', sessionId: 'session-main-1', seq: 900, at: NOW } }, target: { branch: TARGET, head: T1, verifiedAt: NOW } })
  store.recordReceipt(record.id, { state: 'confirmed', phase: 'merge', prNumber: 1000, prUrl: 'https://' + REPO + '/pull/1000', head: T2, base: T1, detail: 'proved' })
  store.saveSummary({ id: 'main-summary-1', spaceId: 'space-1', mainKey: REPO, mainNumber: 60, status: 'partial', generatedAt: NOW, repos: [], remaining: [], mainClose: null, mainCloseAttempt: null, closeWatermark: null, closeSealAt: null, receipts: [], planFingerprint: planFingerprintOf(trusted) })
  let revoked = false
  const phases = []
  const err = await settleMainIssue({
    space, intake, intakeStore: { getTakeover: ({ number } = {}) => ({ ...trusted, number: Number(number) || 60, url: 'https://' + REPO + '/issues/' + (Number(number) || 60) }) }, candidateStore: { list: () => [candidate] }, mainSettleStore: store, mergeAdapter, issueAdapter,
    beforeClose: async () => { revoked = true; return { allow: true } },
    assertPreWrite: async ({ phase, spaceId }) => {
      assert.equal(spaceId, 'space-1')
      phases.push(phase)
      if (revoked) throw Object.assign(new Error('manager replaced while archive gate pending'), { code: 'CALLER_NOT_AUTHORIZED' })
    },
  }).catch(error => error)
  assert.equal(err.code, 'CALLER_NOT_AUTHORIZED', err.message)
  assert.deepEqual(phases, ['settle-scope', 'close-main-seal', 'close-main-seal'])
  assert.equal(issue.closeCount, 0)
  assert.equal(store.getSummary({ spaceId: 'space-1', mainKey: REPO, mainNumber: 60 }).closeSealAt, null)
})
