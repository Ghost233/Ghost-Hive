import test from 'node:test'
import assert from 'node:assert/strict'
import { collectDiagnostics } from '../plugin/dsh-ghost-hive/lib/diagnostics.js'
import { recheckDiagnosticError, planRetryHandoff } from '../plugin/dsh-ghost-hive/lib/recheck.js'
import { planFingerprintOf } from '../plugin/dsh-ghost-hive/lib/main-settle.js'

const NOW = '2026-12-22T15:00:00.000Z'
const MAIN_KEY = 'github.com/ghost233/fixture-receipt-test'
const B_KEY = '127.0.0.1/hive-sim/b-untouched'
const MAIN_URL = 'https://github.com/Ghost233/fixture-receipt-test'

function makeSpace() {
  return {
    id: 'space-1', name: 'T88 synthetic space', multiRepoMode: true,
    coordinationRepo: {
      workspaceId: 'ws-1', workspacePath: '/tmp/t88-ws-a',
      remote: { name: 'origin', url: MAIN_URL + '.git', host: 'github.com', owner: 'Ghost233', repo: 'fixture-receipt-test' },
      account: { status: 'verified', login: 'Ghost233', host: 'github.com' }, devBranch: { name: 't77-rr-target-dev' },
    },
    businessRepos: [{
      workspaceId: 'ws-b', workspacePath: '/tmp/t88-ws-b',
      remote: { name: 'origin', url: 'http://127.0.0.1/hive-sim/b-untouched.git', host: '127.0.0.1', owner: 'hive-sim', repo: 'b-untouched' },
      account: { status: 'unverified', login: null, host: '127.0.0.1' }, devBranch: { name: 't77-b-dev' },
    }],
  }
}

function makeTrusted(num, childKeys, planFpOverride = null) {
  const items = [{ key: MAIN_KEY + '#' + num, role: 'root', included: true, cancelled: false, repoKey: MAIN_KEY }, ...childKeys.map(k => ({ key: k, role: 'child', included: true, cancelled: false, repoKey: MAIN_KEY }))]
  const t = {
    repoKey: MAIN_KEY, number: num, owner: 'Ghost233', repo: 'fixture-receipt-test',
    spaceId: 'space-1', mainSessionId: 'sess-mgr-1', issueState: 'OPEN', title: 'T77 main ' + num, url: MAIN_URL + '/issues/' + num,
    takeover: { state: 'taken-over' }, plan: { version: 1, truncated: false, ignored: [], items },
  }
  if (planFpOverride) t.__fpOverride = planFpOverride
  return t
}

function makeCandidate(id, num, prNum, headCommit, repoKey = MAIN_KEY, headBranch = 'branch-c' + num) {
  return {
    id, spaceId: 'space-1', mainKey: repoKey, mainNumber: num, repoKey,
    status: 'prepared', stale: false, complete: true, gaps: [],
    pr: { number: prNum, url: (repoKey === MAIN_KEY ? MAIN_URL : 'http://127.0.0.1/pr') + '/pull/' + prNum },
    headBranch, targetBranch: repoKey === MAIN_KEY ? 't77-rr-target-dev' : 't77-b-dev', headCommit,
  }
}

function harness() {
  const space = makeSpace()
  const doc = {
    version: 1,
    deliveries: [
      { id: 'd-s1', spaceId: 'space-1', mainKey: MAIN_KEY, mainNumber: 25, repoKey: MAIN_KEY, candidateId: 'cand-25', pr: { number: 20, url: MAIN_URL + '/pull/20' }, approval: { candidateCommit: 'a'.repeat(40), targetBranch: 't77-rr-target-dev', approvedBy: 'Ghost233' }, target: { branch: 't77-rr-target-dev', head: 'b'.repeat(40) }, status: 'approved', delivery: null, holdReason: null, pendingWrite: { phase: 'merge', candidateCommit: 'a'.repeat(40), base: 'b'.repeat(40), prNumber: 20 }, receipts: [], updatedAt: NOW },
      { id: 'd-s2', spaceId: 'space-1', mainKey: MAIN_KEY, mainNumber: 27, repoKey: MAIN_KEY, candidateId: 'cand-27', pr: { number: 21, url: MAIN_URL + '/pull/21' }, approval: { candidateCommit: 'c'.repeat(40), targetBranch: 't77-rr-target-dev', approvedBy: 'Ghost233' }, target: { branch: 't77-rr-target-dev', head: 'b'.repeat(40) }, status: 'delivered', delivery: { headAfter: 'd'.repeat(40), headBefore: 'b'.repeat(40) }, holdReason: null, pendingWrite: null, receipts: [], updatedAt: NOW },
      { id: 'd-s3', spaceId: 'space-1', mainKey: MAIN_KEY, mainNumber: 29, repoKey: MAIN_KEY, candidateId: 'cand-29', pr: { number: 22, url: MAIN_URL + '/pull/22' }, approval: { candidateCommit: 'e'.repeat(40), targetBranch: 't77-rr-target-dev', approvedBy: 'Ghost233' }, target: { branch: 't77-rr-target-dev', head: 'b'.repeat(40) }, status: 'delivered', delivery: { headAfter: 'f'.repeat(40), headBefore: 'b'.repeat(40) }, holdReason: null, pendingWrite: null, receipts: [], updatedAt: NOW },
    ],
    summaries: [],
  }
  const t25 = makeTrusted(25, [MAIN_KEY + '#26', B_KEY + '#501'])
  const t27 = makeTrusted(27, [MAIN_KEY + '#28'])
  const t29 = makeTrusted(29, [MAIN_KEY + '#30'])
  doc.summaries.push(
    { id: 's-27', spaceId: 'space-1', mainKey: MAIN_KEY, mainNumber: 27, status: 'partial', closeSealAt: '2026-12-22T14:32:00Z', closeWatermark: null, mainCloseAttempt: null, mainClose: null, planFingerprint: planFingerprintOf(t27), receipts: [], generatedAt: NOW },
    { id: 's-29', spaceId: 'space-1', mainKey: MAIN_KEY, mainNumber: 29, status: 'partial', closeSealAt: '2026-12-22T14:33:00Z', closeWatermark: null, mainCloseAttempt: { number: 29, state: 'closed', closedAt: '2026-12-22T14:33:08Z' }, mainClose: null, planFingerprint: planFingerprintOf(t29), receipts: [], generatedAt: NOW },
  )
  const candidates = [
    makeCandidate('cand-25', 25, 20, 'a'.repeat(40)),
    makeCandidate('cand-27', 27, 21, 'c'.repeat(40)),
    { ...makeCandidate('cand-29', 29, 22, 'e'.repeat(40)), sources: [{ issueKey: MAIN_KEY + '#30', changedFiles: ['src/a.js'] }], createdAt: NOW },
  ]
  const executions = [{ id: 'ex-1', issueKey: MAIN_KEY + '#26', manualGate: { active: false }, sessions: [{ sessionId: 'sess-exec-internal' }] }]
  const snap = collectDiagnostics({
    now: NOW, spaces: [space], executions, worktrees: [], supervision: [],
    native: { available: true, rows: [], error: null }, capacity: { available: false }, mainSettles: doc,
  })
  const calls = { readPr: 0, readIssue: 0, authenticate: 0, readIssueEvents: 0, readIntegrationState: 0 }
  const issueEvents = {
    27: [{ id: '6001', event: 'closed', actor: 'Ghost233', at: '2026-12-22T14:32:08Z' }],
    29: [{ id: '6002', event: 'closed', actor: 'Ghost233', at: '2026-12-22T14:33:08Z' }],
  }
  const integrationState = null
  const harnessState = { authLogin: 'Ghost233', integrationState, issueEvents }
  const prState = {
    20: { number: 20, merged: true, mergeCommitSha: '9'.repeat(40), baseRefName: 't77-rr-target-dev', headSha: 'a'.repeat(40) },
    21: { number: 21, merged: true, mergeCommitSha: 'd'.repeat(40), baseRefName: 't77-rr-target-dev', headSha: 'c'.repeat(40) },
    22: { number: 22, merged: true, mergeCommitSha: 'f'.repeat(40), baseRefName: 't77-rr-target-dev', headSha: 'e'.repeat(40) },
  }
  const issueState = { 25: { state: 'open' }, 27: { state: 'closed' }, 29: { state: 'closed' } }
  const takeovers = { 25: t25, 27: t27, 29: t29 }
  const deps = {
    executionStore: { getByIssue: () => null, list: () => executions },
    worktreeStore: { list: () => [] },
    readSupervision: () => [],
    sessionController: { list: async () => ({ items: [] }) },
    store: { getSpace: id => (id === space.id ? space : null) },
    intakeStore: { getTakeover: ({ number }) => takeovers[number] ?? null, listTakeovers: () => Object.values(takeovers) },
    workspaceRegistry: { list: () => [{ id: 'ws-1', sessionIds: ['sess-mgr-1'] }] },
    candidateStore: { list: () => candidates },
    readMainSettles: () => doc,
    mergeAdapter: {
      readPr: async ({ number }) => { calls.readPr++; return prState[number] ?? null },
      authenticate: async () => { calls.authenticate++; return { login: harnessState.authLogin } },
    },
    issueAdapter: {
      readIssue: async ({ number }) => { calls.readIssue++; return { number, ...issueState[number], url: MAIN_URL + '/issues/' + number, title: 'T77 main ' + number, isPullRequest: false } },
      readIssueEvents: async ({ number }) => { calls.readIssueEvents++; return issueEvents[number] ?? [] },
      readIntegrationState: async req => {
        calls.readIntegrationState++
        if (harnessState.integrationState) return typeof harnessState.integrationState === 'function' ? harnessState.integrationState(req) : harnessState.integrationState
        return { containsMerge: true, parents: [req.baseTip, req.candidateCommit], affectedPaths: ['src/a.js'], revertedPaths: [], modifiedPaths: [] }
      },
    },
  }
  return { doc, snap, deps, calls, prState, issueState, issueEvents, harnessState, candidates, executions, takeovers }
}

function entryOf(snap, code, issueKey) {
  const found = snap.recentErrors.find(e => e.code === code && e.target?.issueKey === issueKey)
  assert.ok(found, 'expected recentError ' + code + ' for ' + issueKey)
  return found
}

test('main-settle projection exposes whitelist rows and safe copy without raw detail/paths/secrets', () => {
  const { doc, snap } = harness()
  doc.deliveries[0].holdReason = { code: 'PR_STATE_UNKNOWN', detail: 'token ghp_' + '1234567890abcdefgh at /Users/fixture/secret' }
  doc.deliveries[0].pendingWrite = null
  const s = collectDiagnostics({ now: NOW, spaces: [], executions: [], worktrees: [], supervision: [], native: { available: false }, capacity: {}, mainSettles: doc })
  assert.equal(s.recentErrors.filter(e => e.target?.errorKind === 'main-settle').length, 3)
  assert.equal(s.mainSettlements.length, 3)
  assert.ok(s.copyText.includes(MAIN_KEY + '#25'))
  assert.ok(s.copyText.includes('PR #20'))
  assert.ok(s.copyText.includes('CLOSE_RECEIPT_UNVERIFIED'))
  assert.ok(!s.copyText.includes('ghp_'))
  assert.ok(!s.copyText.includes('/Users/'))
  assert.ok(!s.copyText.includes('sess-'))
  // Without mainSettles input the snapshot shape is unchanged.
  const base = collectDiagnostics({ now: NOW, spaces: [], executions: [], worktrees: [], supervision: [], native: { available: false }, capacity: {} })
  assert.equal('mainSettlements' in base, false)
})

test('S1 merge pendingWrite recheck is retryable read-only and retryPlan hands narrow draft only', async () => {
  const h = harness()
  const e = entryOf(h.snap, 'MERGE_WRITE_UNVERIFIED', MAIN_KEY + '#25')
  assert.ok(e.key.startsWith('main-settle|MERGE_WRITE_UNVERIFIED|'))
  assert.equal(e.fingerprint.length, 16)
  assert.equal(e.target.deliveryId, 'd-s1')
  const rec = await recheckDiagnosticError({ key: e.key, kind: 'main-settle', issueKey: MAIN_KEY + '#25', code: 'MERGE_WRITE_UNVERIFIED', deliveryId: 'd-s1', fingerprint: e.fingerprint, ...h.deps })
  assert.equal(rec.outcome, 'retryable')
  assert.match(rec.reason, /PR #20/)
  const plan = await planRetryHandoff({ key: e.key, kind: 'main-settle', issueKey: MAIN_KEY + '#25', deliveryId: 'd-s1', fingerprint: e.fingerprint, ...h.deps })
  assert.equal(plan.outcome, 'handoff')
  assert.equal(plan.managerSessionId, 'sess-mgr-1')
  assert.match(plan.prompt, /hive_deliver_main_delivery/)
  assert.ok(plan.prompt.includes('main=ghost233/fixture-receipt-test#25'))
  assert.ok(plan.prompt.includes('repo=' + MAIN_KEY))
  assert.ok(!plan.prompt.includes('hive_recover_issue_execution'))
  assert.ok(!plan.prompt.includes('sess-'))
})

test('S2 close seal without response anchor never gets handoff even with valid fingerprint', async () => {
  const h = harness()
  const e = entryOf(h.snap, 'CLOSE_RECEIPT_UNVERIFIED', MAIN_KEY + '#27')
  const rec = await recheckDiagnosticError({ key: e.key, kind: 'main-settle', issueKey: MAIN_KEY + '#27', code: 'CLOSE_RECEIPT_UNVERIFIED', deliveryId: 's-27', fingerprint: e.fingerprint, ...h.deps })
  assert.equal(rec.outcome, 'unclear')
  assert.match(rec.reason, /closed/)
  const plan = await planRetryHandoff({ key: e.key, kind: 'main-settle', issueKey: MAIN_KEY + '#27', deliveryId: 's-27', fingerprint: e.fingerprint, ...h.deps })
  assert.notEqual(plan.outcome, 'handoff')
  assert.equal(plan.prompt, null)
  assert.equal(plan.managerSessionId, null)
})

test('S3 close attempt anchor gets close handoff only when plan fingerprint matches and remote closed', async () => {
  const h = harness()
  const e = entryOf(h.snap, 'CLOSE_ATTRIBUTION_PENDING', MAIN_KEY + '#29')
  const rec = await recheckDiagnosticError({ key: e.key, kind: 'main-settle', issueKey: MAIN_KEY + '#29', code: 'CLOSE_ATTRIBUTION_PENDING', deliveryId: 's-29', fingerprint: e.fingerprint, ...h.deps })
  assert.equal(rec.outcome, 'retryable')
  const plan = await planRetryHandoff({ key: e.key, kind: 'main-settle', issueKey: MAIN_KEY + '#29', deliveryId: 's-29', fingerprint: e.fingerprint, ...h.deps })
  assert.equal(plan.outcome, 'handoff')
  assert.match(plan.prompt, /hive_settle_main_issue/)
  assert.ok(!plan.prompt.includes('hive_deliver_main_delivery'))
  // Remote open -> unclear, no handoff
  h.issueState[29] = { state: 'open' }
  const p2 = await planRetryHandoff({ key: e.key, kind: 'main-settle', issueKey: MAIN_KEY + '#29', deliveryId: 's-29', fingerprint: e.fingerprint, ...h.deps })
  assert.equal(p2.outcome, 'unclear')
  assert.equal(p2.prompt, null)
  // Plan fingerprint drift -> blocked
  h.issueState[29] = { state: 'closed' }
  h.takeovers[29].plan.items[1].included = false
  const p3 = await planRetryHandoff({ key: e.key, kind: 'main-settle', issueKey: MAIN_KEY + '#29', deliveryId: 's-29', fingerprint: e.fingerprint, ...h.deps })
  assert.equal(p3.outcome, 'blocked')
  assert.equal(p3.prompt, null)
})

test('candidate moved/stale, manual stop and stale fingerprint fail closed without remote reads', async () => {
  // Candidate moved
  const h1 = harness()
  h1.candidates[0].headCommit = '0'.repeat(40)
  const e1 = entryOf(h1.snap, 'MERGE_WRITE_UNVERIFIED', MAIN_KEY + '#25')
  const r1 = await recheckDiagnosticError({ key: e1.key, kind: 'main-settle', issueKey: MAIN_KEY + '#25', deliveryId: 'd-s1', fingerprint: e1.fingerprint, ...h1.deps })
  assert.equal(r1.outcome, 'blocked')
  const p1 = await planRetryHandoff({ key: e1.key, kind: 'main-settle', issueKey: MAIN_KEY + '#25', deliveryId: 'd-s1', fingerprint: e1.fingerprint, ...h1.deps })
  assert.equal(p1.outcome, 'blocked')
  assert.equal(h1.calls.readPr, 0)

  // Manual stop on in-scope child execution
  const h2 = harness()
  h2.executions[0].manualGate.active = true
  const r2 = await recheckDiagnosticError({ key: e1.key, kind: 'main-settle', issueKey: MAIN_KEY + '#25', deliveryId: 'd-s1', fingerprint: e1.fingerprint, ...h2.deps })
  assert.equal(r2.outcome, 'blocked')
  assert.match(r2.reason, /人工停止/)

  // Stale / wrong fingerprint: zero remote reads, stale-version
  const h3 = harness()
  const before = JSON.stringify(h3.doc)
  const r3 = await recheckDiagnosticError({ key: e1.key, kind: 'main-settle', issueKey: MAIN_KEY + '#25', deliveryId: 'd-s1', fingerprint: '0'.repeat(16), ...h3.deps })
  assert.equal(r3.outcome, 'stale-version')
  assert.equal(h3.calls.readPr, 0)
  assert.equal(h3.calls.readIssue, 0)
  assert.equal(JSON.stringify(h3.doc), before)
  const p3 = await planRetryHandoff({ key: e1.key, kind: 'main-settle', issueKey: MAIN_KEY + '#25', deliveryId: 'd-s1', fingerprint: '0'.repeat(16), ...h3.deps })
  assert.equal(p3.outcome, 'stale-version')
  assert.equal(p3.prompt, null)
  assert.equal(h3.calls.readPr, 0)
})
