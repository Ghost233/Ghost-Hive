import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDeliveryInbox } from '../plugin/dsh-ghost-hive/lib/inbox.js'
import { planFingerprintOf } from '../plugin/dsh-ghost-hive/lib/main-settle.js'

const MAIN_KEY = 'github.com/acme-org/alpha'
const ALPHA_KEY = MAIN_KEY
const BETA_KEY = 'github.com/acme-org/beta'
const CAND_A = 'a'.repeat(40)
const CAND_B = 'b'.repeat(40)
const MERGE_A = 'c'.repeat(40)
const MERGE_B = 'd'.repeat(40)
const SHA_DEV_A = 'e'.repeat(40)
const SHA_DEV_B = 'f'.repeat(40)

function repoBinding(repoKey, workspacePath) {
  const [host, owner, repo] = repoKey.split('/')
  return { workspaceId: 'ws-' + repo, workspaceTitle: repo, workspacePath, repoName: repo, displayName: repo, remote: { name: 'origin', url: 'https://' + repoKey + '.git', host, owner, repo }, devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' } }
}

const space = { id: 'space-inbox-close', name: '主单关单收件箱测试', multiRepoMode: true, coordinationRepo: repoBinding(ALPHA_KEY, '/tmp/inbox-close-alpha'), businessRepos: [repoBinding(BETA_KEY, '/tmp/inbox-close-beta')] }

function makeIntake(overrides = {}) {
  return {
    id: 'in-100', spaceId: space.id, spaceName: space.name, mainSessionId: 'session-main-inbox',
    repoKey: MAIN_KEY, host: 'github.com', owner: 'acme-org', repo: 'alpha', number: 100, url: 'https://github.com/acme-org/alpha/issues/100',
    title: '主单', issueState: 'OPEN',
    plan: { items: [
      { role: 'root', key: MAIN_KEY + '#100', repoKey: MAIN_KEY, number: 100, included: true, cancelled: false },
      { role: 'child', key: ALPHA_KEY + '#102', repoKey: ALPHA_KEY, number: 102, included: true, cancelled: false },
      { role: 'child', key: BETA_KEY + '#202', repoKey: BETA_KEY, number: 202, included: true, cancelled: false },
    ] },
    takeover: { state: 'taken-over', takenOverAt: '2026-12-22T16:00:00.000Z', sessionId: 'session-main-inbox' },
    ...overrides,
  }
}

function makeCandidates() {
  return [
    { id: 'cand-a', spaceId: space.id, mainKey: MAIN_KEY, mainNumber: 100, repoKey: ALPHA_KEY, status: 'prepared', complete: true, gaps: [], headCommit: CAND_A, targetBranch: 'dev', pr: { number: 1004, url: 'u4' }, sources: [{ issueKey: ALPHA_KEY + '#102', candidateCommit: CAND_A }], createdAt: '2026-12-22T16:00:00.000Z' },
    { id: 'cand-b', spaceId: space.id, mainKey: MAIN_KEY, mainNumber: 100, repoKey: BETA_KEY, status: 'prepared', complete: true, gaps: [], headCommit: CAND_B, targetBranch: 'dev', pr: { number: 1005, url: 'u5' }, sources: [{ issueKey: BETA_KEY + '#202', candidateCommit: CAND_B }], createdAt: '2026-12-22T16:00:00.000Z' },
  ]
}

function makeDeliveries(overrides = {}) {
  return [
    { id: 'd-a', spaceId: space.id, mainKey: MAIN_KEY, mainNumber: 100, repoKey: ALPHA_KEY, status: 'delivered', approval: { candidateCommit: CAND_A, targetBranch: 'dev', prNumber: 1004 }, delivery: { headBefore: SHA_DEV_A, headAfter: MERGE_A }, pr: { number: 1004 }, ...overrides.a },
    { id: 'd-b', spaceId: space.id, mainKey: MAIN_KEY, mainNumber: 100, repoKey: BETA_KEY, status: 'delivered', approval: { candidateCommit: CAND_B, targetBranch: 'dev' }, delivery: { headBefore: SHA_DEV_B, headAfter: MERGE_B }, pr: { number: 1005 }, ...overrides.b },
  ]
}

function makeSettledSummary(intake = makeIntake(), overrides = {}) {
  return {
    id: 'sum-1', spaceId: space.id, mainKey: MAIN_KEY, mainNumber: 100, status: 'settled', generatedAt: '2026-12-22T16:02:00.000Z',
    planFingerprint: planFingerprintOf(intake),
    remaining: [],
    mainClose: { at: '2026-12-22T16:02:00.000Z', eventId: '1005' },
    mainCloseAttempt: { number: 100, state: 'closed', closedAt: '2026-12-22T16:01:59.000Z' },
    closeSealAt: '2026-12-22T16:01:58.000Z',
    receipts: [{ phase: 'close', state: 'confirmed', eventId: '1005' }],
    repos: [
      { repoKey: ALPHA_KEY, status: 'delivered', approvedVersion: CAND_A, deliveredVersion: MERGE_A, pr: { number: 1004 } },
      { repoKey: BETA_KEY, status: 'delivered', approvedVersion: CAND_B, deliveredVersion: MERGE_B, pr: { number: 1005 } },
    ],
    ...overrides,
  }
}

function runInbox({ intake = makeIntake(), summary = makeSettledSummary(), deliveries = makeDeliveries() } = {}) {
  const snapshot = buildDeliveryInbox({ spaces: [space], intakes: [intake], candidates: makeCandidates(), deliveries, mainSummaries: summary ? [summary] : [] })
  return snapshot.items
}

test('inbox mainState shows CLOSED only with proven settled close receipt and matching delivered scope records, without mutating intake or adding permission', () => {
  const intake = makeIntake()
  const before = JSON.stringify(intake)
  const items = runInbox({ intake })
  assert.equal(items.length, 2)
  assert.ok(items.every(item => item.status === 'delivered' && item.mainState === 'CLOSED'))
  assert.ok(items.every(item => item.canApprove === false && item.canDeliver === false && item.approvalCommand === null && item.deliverHint === null))
  assert.equal(intake.issueState, 'OPEN', 'original intake issueState stays untouched')
  assert.equal(JSON.stringify(intake), before, 'intake record not mutated by projection')
})

test('inbox keeps mainState OPEN at partial delivery, cancelled scope and whenever close proof is unverified or mismatched', () => {
  const intake = makeIntake()
  const partial = makeSettledSummary(intake, { status: 'partial', mainClose: null, mainCloseAttempt: null, receipts: [], remaining: [BETA_KEY], repos: [ { repoKey: ALPHA_KEY, status: 'delivered', approvedVersion: CAND_A, deliveredVersion: MERGE_A, pr: { number: 1004 } } ] })
  const partialDeliveries = makeDeliveries({ b: { status: 'approved', delivery: null } })
  assert.ok(runInbox({ intake, summary: partial, deliveries: partialDeliveries }).every(item => item.mainState === 'OPEN'))

  // Negative proof matrix: none of these may claim CLOSED from a cached summary.
  const negatives = {
    'wrong scope fingerprint (plan edited after close)': (i, s) => { i.plan.items.push({ role: 'child', key: BETA_KEY + '#203', repoKey: BETA_KEY, number: 203, included: true, cancelled: false }) },
    'cancelled scope': (i) => { i.scope = { state: 'cancelled' } },
    'summary status not settled': (i, s) => { s.status = 'partial' },
    'non-empty remaining': (i, s) => { s.remaining = [BETA_KEY] },
    'close attempt unknown': (i, s) => { s.mainCloseAttempt = { number: 100, state: 'unknown' } },
    'close attempt missing': (i, s) => { s.mainCloseAttempt = null },
    'close receipt unconfirmed': (i, s) => { s.receipts = [{ phase: 'close', state: 'unknown', eventId: '1005' }] },
    'close receipt eventId mismatch': (i, s) => { s.receipts = [{ phase: 'close', state: 'confirmed', eventId: '9999' }] },
    'missing mainClose eventId': (i, s) => { s.mainClose = null },
    'repo delivery head mismatch vs summary': (i, s, d) => { d[1].delivery.headAfter = '0'.repeat(40) },
    'one repo still only approved': (i, s, d) => { d[0].status = 'approved' },
    'pending write on repo': (i, s, d) => { d[0].pendingWrite = { phase: 'merge' } },
    'repo removed from current scope': (i) => { i.plan.items = i.plan.items.map(it => it.key === BETA_KEY + '#202' ? { ...it, included: false } : it) },
    'truncated plan': (i) => { i.plan.truncated = true },
  }
  for (const [name, mutate] of Object.entries(negatives)) {
    const nIntake = structuredClone(intake)
    const nSum = structuredClone(makeSettledSummary(nIntake))
    const nDel = structuredClone(makeDeliveries())
    mutate(nIntake, nSum, nDel)
    const got = buildDeliveryInbox({ spaces: [space], intakes: [nIntake], candidates: makeCandidates(), deliveries: nDel, mainSummaries: [nSum] }).items
    assert.ok(got.length >= 1 && got.every(item => item.mainState === 'OPEN'), name + ' must stay OPEN, got ' + JSON.stringify(got.map(i => i.mainState)))
  }

  // Cross-main / cross-space summary never leaks onto this main.
  const otherMainSummary = makeSettledSummary(intake, { mainNumber: 999 })
  assert.ok(runInbox({ intake, summary: otherMainSummary }).every(item => item.mainState === 'OPEN'))
  // Without summaries, legacy intake.issueState remains the source of truth.
  assert.ok(runInbox({ intake, summary: null }).every(item => item.mainState === 'OPEN'))
  const closedIntake = makeIntake({ issueState: 'CLOSED' })
  assert.ok(runInbox({ intake: closedIntake, summary: null }).every(item => item.mainState === 'CLOSED'))
})
