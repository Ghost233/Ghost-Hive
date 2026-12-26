import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openJointSource } from '../../plugin/dsh-ghost-hive/lib/joint-source.js'
import { handbackJointEvidence, resolveJointMain } from '../../plugin/dsh-ghost-hive/lib/joint/handback.js'
import { evaluateJointCoverage } from '../../plugin/dsh-ghost-hive/lib/joint/evaluate.js'

const A = 'github.com/acme-org/service'
const B = 'github.com/acme-org/billing'
const A1 = 'a'.repeat(40)
const A_OLD = '1'.repeat(40)
const NOW = '2026-12-26T00:00:00.000Z'
const MAIN = { spaceId: 'space-1', mainKey: A, mainNumber: 60 }

function fixture({ managerState = { running: false, pendingInput: [], queue: [] }, candidateStatus = 'prepared', candidateHead = A1, withCandidate = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-joint-handback-'))
  const jointSource = openJointSource({
    agreementsFile: path.join(root, 'joint-agreements.json'),
    evidenceFile: path.join(root, 'joint-evidence.json'),
  })
  const repo = {
    workspaceId: 'ws-1', workspacePath: '/tmp/repo-service', repoName: 'service', displayName: 'service',
    remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
    account: { status: 'verified', login: 'alice', host: 'github.com' },
    devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service owner', sessionId: 'owner-session-1' },
  }
  const space = { id: 'space-1', name: 'Alpha single repo space', multiRepoMode: false, repo }
  const intake = {
    ...MAIN, repoKey: A, owner: 'acme-org', repo: 'service', number: 60, key: A + '#60',
    mainSessionId: 'manager-session-1', title: 'main issue', url: 'https://github.com/acme-org/service/issues/60',
    issueState: 'OPEN', takeover: { state: 'taken-over' },
  }
  const workspaceRegistry = { list: () => [{ id: 'ws-1', path: '/tmp/repo-service', sessionIds: ['owner-session-1', 'manager-session-1'] }] }
  const sessionController = {
    state: async ({ sessionId }) => sessionId === 'manager-session-1' ? { sessionId, ...managerState } : { sessionId, running: true },
  }
  const intakeStore = { listTakeovers: () => [intake] }
  const candidate = {
    id: 'cand-a', ...MAIN, repoKey: A, status: candidateStatus, stale: false, bodySync: 'synced', pendingPush: null,
    complete: true, headCommit: candidateHead, targetBranch: 'dev', headBranch: 'dev-final', createdAt: NOW,
    pr: { number: 1000, url: 'https://github.com/acme-org/service/pull/1000' },
    sources: [{ issueKey: A + '#61', changedFiles: ['a.js'] }], risks: [], gaps: [], drift: { advancedFiles: [] },
  }
  const candidateStore = { list: () => withCandidate ? [candidate] : [] }
  const base = { space, intake, workspaceRegistry, sessionController, intakeStore, jointSource, candidateStore }
  return { root, jointSource, space, intake, workspaceRegistry, sessionController, intakeStore, candidateStore, candidate, base }
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, error => {
    assert.equal(error?.code, code)
    return true
  })
}

test('current owner hands back its own repo result bound to the current prepared candidate while manager is idle', async () => {
  const f = fixture()
  try {
    f.jointSource.registerAgreement({ ...MAIN, jointId: 'J1', summary: 'checkout flow', repos: [A], phase: 'pre-merge' })
    const result = await handbackJointEvidence({
      ...f.base, agent: { id: 'owner-session-1' }, repoKey: A, jointId: 'J1',
      command: 'node scripts/joint-service.mjs', exitCode: 0, commit: A1, summary: 'two services agreed', path: '/tmp/j1.log',
    })
    assert.equal(result.evidence.commit, A1)
    assert.equal(result.evidence.exitCode, 0)
    assert.equal(result.evidence.jointId, 'J1')
    assert.equal(result.handback.actor, 'repo-owner')
    assert.equal(result.handback.role, 'repo-owner')
    assert.equal(result.handback.actorSessionId, 'owner-session-1')
    assert.equal(result.handback.repoKey, A)
    assert.equal(result.handback.candidateCommit, A1)
    assert.equal(result.handback.evidenceCommit, A1)
    assert.equal(result.handback.candidateBound, true)
    assert.equal(result.handback.phase, 'pre-merge')
    assert.equal(result.handback.managerSessionId, 'manager-session-1')
    assert.equal(result.handback.managerState, 'idle')
    assert.match(result.handback.note, /合入前联验/)

    const joint = await evaluateJointCoverage({
      jointSource: f.jointSource, candidateStore: f.candidateStore, ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: new Set([A]),
    })
    assert.equal(joint.complete, true)
    assert.equal(joint.allVerified, true)
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true })
  }
})

test('owner handback refuses another repository, a stale candidate, a non-ready candidate, and a busy or unknown manager with zero recorded evidence', async () => {
  const f = fixture()
  try {
    f.jointSource.registerAgreement({ ...MAIN, jointId: 'J1', summary: 'checkout flow', repos: [A, B], phase: 'pre-merge' })
    const common = { ...f.base, agent: { id: 'owner-session-1' }, jointId: 'J1', command: 'node check.mjs', exitCode: 0, summary: 'result' }
    await rejectsCode(handbackJointEvidence({ ...common, repoKey: B, commit: A1 }), 'OWNER_REPO_MISMATCH')
    await rejectsCode(handbackJointEvidence({ ...common, repoKey: A, commit: A_OLD }), 'CANDIDATE_MISMATCH')
    await rejectsCode(handbackJointEvidence({ ...common, repoKey: A, jointId: 'J9', commit: A1 }), 'AGREEMENT_NOT_FOUND')
    await rejectsCode(handbackJointEvidence({ ...common, agent: { id: 'stranger-session' }, repoKey: A, commit: A1 }), 'CALLER_NOT_AUTHORIZED')

    const busy = fixture({ managerState: { running: true } })
    try {
      busy.jointSource.registerAgreement({ ...MAIN, jointId: 'J1', summary: 'checkout flow', repos: [A], phase: 'pre-merge' })
      await rejectsCode(handbackJointEvidence({ ...busy.base, agent: { id: 'owner-session-1' }, repoKey: A, jointId: 'J1', command: 'node check.mjs', exitCode: 0, commit: A1 }), 'MANAGER_NOT_IDLE')
      assert.equal(busy.jointSource.listEvidence({ ...MAIN, agreementId: busy.jointSource.listAgreements(MAIN)[0].id }).length, 0)
    } finally { fs.rmSync(busy.root, { recursive: true, force: true }) }

    const unknown = fixture({ managerState: { running: false, pendingInput: [{ id: 'pending' }], queue: [] } })
    try {
      unknown.jointSource.registerAgreement({ ...MAIN, jointId: 'J1', summary: 'checkout flow', repos: [A], phase: 'pre-merge' })
      await rejectsCode(handbackJointEvidence({ ...unknown.base, agent: { id: 'owner-session-1' }, repoKey: A, jointId: 'J1', command: 'node check.mjs', exitCode: 0, commit: A1 }), 'MANAGER_NOT_IDLE')
      assert.equal(unknown.jointSource.listEvidence({ ...MAIN, agreementId: unknown.jointSource.listAgreements(MAIN)[0].id }).length, 0)
    } finally { fs.rmSync(unknown.root, { recursive: true, force: true }) }

    for (const managerState of [{ running: false, queue: [{ id: 'q1' }] }, { running: 'unknown' }]) {
      const other = fixture({ managerState })
      try {
        other.jointSource.registerAgreement({ ...MAIN, jointId: 'J1', summary: 'checkout flow', repos: [A], phase: 'pre-merge' })
        const expectedCode = managerState.running === 'unknown' ? 'MANAGER_STATE_UNKNOWN' : 'MANAGER_NOT_IDLE'
        await rejectsCode(handbackJointEvidence({ ...other.base, agent: { id: 'owner-session-1' }, repoKey: A, jointId: 'J1', command: 'node check.mjs', exitCode: 0, commit: A1 }), expectedCode)
        assert.equal(other.jointSource.listEvidence({ ...MAIN, agreementId: other.jointSource.listAgreements(MAIN)[0].id }).length, 0)
      } finally { fs.rmSync(other.root, { recursive: true, force: true }) }
    }

    const pending = fixture({ candidateStatus: 'pending-verification' })
    try {
      pending.jointSource.registerAgreement({ ...MAIN, jointId: 'J1', summary: 'checkout flow', repos: [A], phase: 'pre-merge' })
      await rejectsCode(handbackJointEvidence({ ...pending.base, agent: { id: 'owner-session-1' }, repoKey: A, jointId: 'J1', command: 'node check.mjs', exitCode: 0, commit: A1 }), 'CANDIDATE_NOT_READY')
      assert.equal(pending.jointSource.listEvidence({ ...MAIN, agreementId: pending.jointSource.listAgreements(MAIN)[0].id }).length, 0)
    } finally { fs.rmSync(pending.root, { recursive: true, force: true }) }

    const none = fixture({ withCandidate: false })
    try {
      none.jointSource.registerAgreement({ ...MAIN, jointId: 'J1', summary: 'checkout flow', repos: [A], phase: 'pre-merge' })
      await rejectsCode(handbackJointEvidence({ ...none.base, agent: { id: 'owner-session-1' }, repoKey: A, jointId: 'J1', command: 'node check.mjs', exitCode: 0, commit: A1 }), 'CANDIDATE_NOT_FOUND')
      assert.equal(none.jointSource.listEvidence({ ...MAIN, agreementId: none.jointSource.listAgreements(MAIN)[0].id }).length, 0)
    } finally { fs.rmSync(none.root, { recursive: true, force: true }) }

    const agreementId = f.jointSource.listAgreements(MAIN)[0].id
    assert.equal(f.jointSource.listEvidence({ ...MAIN, agreementId }).length, 0)
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true })
  }
})

test('manager path keeps working; a result for another candidate version is preserved as history and never counts for the fixed candidate', async () => {
  const f = fixture()
  try {
    f.jointSource.registerAgreement({ ...MAIN, jointId: 'J1', summary: 'checkout flow', repos: [A], phase: 'pre-merge' })
    const old = await handbackJointEvidence({
      ...f.base, agent: { id: 'manager-session-1' }, repoKey: A, jointId: 'J1', command: 'node old.mjs', exitCode: 0, commit: A_OLD,
    })
    assert.equal(old.handback.actor, 'manager')
    assert.equal(old.handback.role, 'manager')
    assert.equal(old.handback.candidateBound, false)
    assert.equal(old.handback.evidenceCommit, A_OLD)
    assert.equal(old.handback.candidateCommit, A1)
    const oldVersion = await evaluateJointCoverage({
      jointSource: f.jointSource, candidateStore: f.candidateStore, ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: new Set([A]),
    })
    assert.equal(oldVersion.complete, false)
    assert.equal(oldVersion.expectations[0].repoEvidence[0].status, 'mismatch')
    assert.equal(oldVersion.expectations[0].repoEvidence[0].evidenceCommit, A_OLD)

    const current = await handbackJointEvidence({
      ...f.base, agent: { id: 'owner-session-1' }, repoKey: A, jointId: 'J1', command: 'node current.mjs', exitCode: 0, commit: A1,
    })
    assert.equal(current.handback.candidateBound, true)
    const currentVersion = await evaluateJointCoverage({
      jointSource: f.jointSource, candidateStore: f.candidateStore, ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: new Set([A]),
    })
    assert.equal(currentVersion.complete, true)
    assert.equal(currentVersion.allVerified, true)
    assert.equal(currentVersion.expectations[0].repoEvidence[0].evidenceCommit, A1)
    const all = f.jointSource.listEvidence({ ...MAIN, agreementId: f.jointSource.listAgreements(MAIN)[0].id })
    assert.equal(all.length, 2)
    assert.ok(all.some(item => item.commit === A_OLD))
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true })
  }
})

test('owner handback reports post-delivery phase and unclarified applicability without silently treating it as pre-merge', async () => {
  const f = fixture()
  try {
    f.jointSource.registerAgreement({ ...MAIN, jointId: 'J2', summary: 'post smoke', repos: [A], phase: 'post-delivery' })
    const post = await handbackJointEvidence({
      ...f.base, agent: { id: 'owner-session-1' }, repoKey: A, jointId: 'J2', command: 'node post.mjs', exitCode: 0, commit: A1,
    })
    assert.equal(post.handback.phase, 'post-delivery')
    assert.equal(post.handback.applicability, 'post-delivery')
    assert.equal(post.handback.candidateBound, true)
    assert.match(post.handback.note, /不阻止.*先交付|主单.*保持开启/)

    f.jointSource.registerAgreement({ ...MAIN, jointId: 'J3', summary: 'unclarified', repos: [A], phase: 'unknown' })
    const unknown = await handbackJointEvidence({
      ...f.base, agent: { id: 'owner-session-1' }, repoKey: A, jointId: 'J3', command: 'node unknown.mjs', exitCode: 0, commit: A1,
    })
    assert.equal(unknown.handback.phase, 'unknown')
    assert.equal(unknown.handback.applicability, 'unknown')
    assert.match(unknown.handback.note, /适用性未知.*先核实/)
    const joint = await evaluateJointCoverage({
      jointSource: f.jointSource, candidateStore: f.candidateStore, ...MAIN, repoKey: A, headCommit: A1, planRepoKeys: new Set([A]),
    })
    assert.equal(joint.complete, false)
    assert.equal(joint.expectations.find(item => item.id === 'J3').applicabilityUnknown, true)
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true })
  }
})

test('joint main reference resolves only the exact taken-over root and refuses children or foreign issues', () => {
  const f = fixture()
  try {
    const store = { getSpace: id => id === 'space-1' ? f.space : null }
    const resolved = resolveJointMain({ store, intakeStore: f.intakeStore, reference: 'acme-org/service#60' })
    assert.equal(resolved.main.key, A)
    assert.equal(resolved.main.number, 60)
    assert.equal(resolved.space.id, 'space-1')
    assert.throws(() => resolveJointMain({ store, intakeStore: f.intakeStore, reference: 'acme-org/service#61' }), error => error?.code === 'MAIN_NOT_TAKEN_OVER')
    assert.throws(() => resolveJointMain({ store, intakeStore: { listTakeovers: () => [{ ...f.intake, parentKey: A + '#60', number: 61 }] }, reference: 'acme-org/service#61' }), error => error?.code === 'MAIN_IDENTITY_MISMATCH')
    assert.throws(() => resolveJointMain({ store: { getSpace: () => null }, intakeStore: f.intakeStore, reference: 'acme-org/service#60' }), error => error?.code === 'ISSUE_MISMATCH')
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true })
  }
})

test('paused and archived spaces refuse owner and manager handback with zero recorded evidence', async () => {
  for (const state of ['paused', 'archived']) {
    const f = fixture()
    try {
      f.jointSource.registerAgreement({ ...MAIN, jointId: 'J1', summary: 'checkout flow', repos: [A], phase: 'pre-merge' })
      f.space.lifecycle = { state, since: NOW, reason: 'under test' }
      const common = { ...f.base, repoKey: A, jointId: 'J1', command: 'node check.mjs', exitCode: 0, commit: A1 }
      await rejectsCode(handbackJointEvidence({ ...common, agent: { id: 'owner-session-1' } }), 'SPACE_NOT_ACTIVE')
      await rejectsCode(handbackJointEvidence({ ...common, agent: { id: 'manager-session-1' } }), 'SPACE_NOT_ACTIVE')
      const agreementId = f.jointSource.listAgreements(MAIN)[0].id
      assert.equal(f.jointSource.listEvidence({ ...MAIN, agreementId }).length, 0)
    } finally {
      fs.rmSync(f.root, { recursive: true, force: true })
    }
  }
})

test('stale, unverified-body, pending-push and ambiguous owner candidates refuse with zero evidence', async () => {
  const f = fixture()
  try {
    f.jointSource.registerAgreement({ ...MAIN, jointId: 'J1', summary: 'checkout flow', repos: [A], phase: 'pre-merge' })
    const call = () => handbackJointEvidence({ ...f.base, agent: { id: 'owner-session-1' }, repoKey: A, jointId: 'J1', command: 'node check.mjs', exitCode: 0, commit: A1 })
    f.candidate.stale = true
    await rejectsCode(call(), 'CANDIDATE_NOT_READY')
    f.candidate.stale = false
    f.candidate.bodySync = 'pending-verification'
    await rejectsCode(call(), 'CANDIDATE_NOT_READY')
    f.candidate.bodySync = 'synced'
    f.candidate.pendingPush = { from: A_OLD, to: A1 }
    await rejectsCode(call(), 'CANDIDATE_NOT_READY')
    f.candidate.pendingPush = null
    const saved = f.candidate
    f.candidateStore.list = () => [saved, { ...saved, id: 'cand-a-2' }]
    await rejectsCode(call(), 'CANDIDATE_AMBIGUOUS')
    assert.equal(f.jointSource.listEvidence({ ...MAIN, agreementId: f.jointSource.listAgreements(MAIN)[0].id }).length, 0)
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true })
  }
})

test('owner candidate lookup is scoped to space, main and repo; another identity cannot pin evidence', async () => {
  const f = fixture()
  try {
    f.jointSource.registerAgreement({ ...MAIN, jointId: 'J1', summary: 'checkout flow', repos: [A], phase: 'pre-merge' })
    const call = () => handbackJointEvidence({ ...f.base, agent: { id: 'owner-session-1' }, repoKey: A, jointId: 'J1', command: 'node check.mjs', exitCode: 0, commit: A1 })
    const original = f.candidate
    for (const override of [{ spaceId: 'space-other' }, { mainNumber: 999 }, { repoKey: B }]) {
      Object.assign(f.candidate, override)
      await rejectsCode(call(), 'CANDIDATE_NOT_FOUND')
      Object.assign(f.candidate, original)
    }
    assert.equal(f.jointSource.listEvidence({ ...MAIN, agreementId: f.jointSource.listAgreements(MAIN)[0].id }).length, 0)
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true })
  }
})

function multiRepoScene(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-joint-handback-multi-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dirA = path.join(root, 'service')
  const dirB = path.join(root, 'billing')
  fs.mkdirSync(dirA); fs.mkdirSync(dirB)
  const repo = (key, name, wsId, dir, ownerSession, ownerId) => ({
    workspaceId: wsId, workspacePath: dir, repoName: name, displayName: name,
    remote: { name: 'origin', url: 'https://' + key + '.git', host: 'github.com', owner: 'acme-org', repo: name },
    account: { status: 'verified', login: 'alice', host: 'github.com' }, devBranch: { name: 'dev' },
    owner: { id: ownerId, sessionId: ownerSession, role: 'repo-owner', displayName: ownerId },
  })
  const coordinationRepo = repo(A, 'service', 'ws-a', dirA, 'owner-a', 'owner-a-id')
  const businessRepos = [repo(B, 'billing', 'ws-b', dirB, 'owner-b', 'owner-b-id')]
  const space = { id: 'space-1', name: 'Alpha multi repo space', multiRepoMode: true, coordinationRepo, businessRepos, managerSessionId: 'manager-1' }
  const workspaces = [
    { id: 'ws-a', title: 'service', path: dirA, sessionIds: ['owner-a', 'manager-1'] },
    { id: 'ws-b', title: 'billing', path: dirB, sessionIds: ['owner-b', 'manager-1'] },
  ]
  const workspaceRegistry = { list: () => workspaces }
  const intake = { key: 'acme-org/service#100', repoKey: A, number: 100, owner: 'acme-org', repo: 'service', spaceId: 'space-1', mainSessionId: 'manager-1', title: 'coordination main' }
  const jointSource = openJointSource({ agreementsFile: path.join(root, 'agreements.json'), evidenceFile: path.join(root, 'evidence.json') })
  const main = { spaceId: 'space-1', mainKey: A, mainNumber: 100 }
  jointSource.registerAgreement({ ...main, jointId: 'J1', summary: 'cross repo flow', repos: [A, B], phase: 'pre-merge' })
  const candidates = [
    { id: 'fc-a', ...main, repoKey: A, status: 'prepared', stale: false, bodySync: 'synced', pendingPush: null, headCommit: A1 },
    { id: 'fc-b', ...main, repoKey: B, status: 'prepared', stale: false, bodySync: 'synced', pendingPush: null, headCommit: 'b'.repeat(40) },
  ]
  const state = { managerState: { running: false } }
  const sessionController = {
    async state({ sessionId }) { return sessionId === 'manager-1' ? { sessionId, ...state.managerState } : { sessionId, running: false } },
  }
  const actor = id => ({ id, signal: new AbortController().signal })
  const handback = (who, input = {}) => handbackJointEvidence({
    space, intake, agent: actor(who), workspaceRegistry, sessionController, intakeStore: null,
    jointSource, candidateStore: { list: () => candidates }, repoKey: A, jointId: 'J1',
    command: 'node scripts/joint-check.mjs', exitCode: 0, commit: A1, summary: 'actual handback result', ...input,
  })
  const evidenceCount = () => jointSource.listEvidence({ ...main, agreementId: jointSource.listAgreements(main).find(item => item.jointId === 'J1').id }).length
  const expectCode = async (fn, code) => {
    try { await fn(); return { code: null } } catch (error) { return { code: error?.code ?? 'NO_ERROR', message: String(error?.message ?? error) } }
  }
  return { root, space, intake, main, workspaces, workspaceRegistry, jointSource, candidates, state, handback, evidenceCount, expectCode }
}

test('multi-repo owners hand back their own current candidate; subagent, stranger and detached owner refuse before write', async t => {
  const s = multiRepoScene(t)
  const attacker = await s.expectCode(() => s.handback('attacker-session'), 'CALLER_NOT_AUTHORIZED')
  assert.equal(attacker.code, 'CALLER_NOT_AUTHORIZED')
  const subagent = await s.expectCode(() => handbackJointEvidence({
    space: s.space, intake: s.intake, agent: { id: 'owner-a', session: { header: { origin: 'subagent' } } },
    workspaceRegistry: s.workspaceRegistry, sessionController: { state: async () => ({ running: false }) }, intakeStore: null,
    jointSource: s.jointSource, candidateStore: { list: () => s.candidates }, repoKey: A, jointId: 'J1',
    command: 'test', exitCode: 0, commit: A1,
  }), 'MAIN_SESSION_REQUIRED')
  assert.equal(subagent.code, 'MAIN_SESSION_REQUIRED')
  s.workspaces[0].sessionIds = ['manager-1']
  const detached = await s.expectCode(() => s.handback('owner-a'), 'OWNER_WORKSPACE_MISMATCH')
  assert.equal(detached.code, 'OWNER_WORKSPACE_MISMATCH')
  assert.equal(s.evidenceCount(), 0)
  s.workspaces[0].sessionIds = ['owner-a', 'manager-1']
  const first = await s.handback('owner-a')
  assert.equal(first.handback.actor, 'repo-owner')
  assert.equal(first.handback.actorSessionId, 'owner-a')
  assert.equal(first.handback.candidateBound, true)
  const second = await s.handback('owner-b', { repoKey: B, commit: 'b'.repeat(40) })
  assert.equal(second.handback.actorSessionId, 'owner-b')
  assert.equal(s.evidenceCount(), 2)
  const joint = await evaluateJointCoverage({ jointSource: s.jointSource, candidateStore: { list: () => s.candidates }, ...s.main, repoKey: A, planRepoKeys: new Set([A, B]) })
  assert.equal(joint.complete, true)
  assert.equal(joint.allVerified, true)
})

test('post-delivery handback is recorded as post-delivery and does not block the other repo delivery', async t => {
  const s = multiRepoScene(t)
  s.jointSource.cancelAgreement({ ...s.main, jointId: 'J1' })
  s.jointSource.registerAgreement({ ...s.main, jointId: 'J1', summary: 'post-delivery smoke', repos: [A, B], phase: 'post-delivery' })
  const a = await s.handback('owner-a')
  assert.equal(a.handback.phase, 'post-delivery')
  assert.equal(a.handback.applicability, 'post-delivery')
  assert.match(a.handback.note, /不阻止其他符合条件的仓先交付/)
  const joint = await evaluateJointCoverage({ jointSource: s.jointSource, candidateStore: { list: () => s.candidates }, ...s.main, repoKey: B, planRepoKeys: new Set([A, B]) })
  assert.equal(joint.complete, true)
  assert.equal(joint.postDeliveryComplete, false)
  assert.equal(joint.allVerified, false)
  assert.equal(joint.expectations[0].repoEvidence.find(item => item.repoKey === B).status, 'missing')
})
