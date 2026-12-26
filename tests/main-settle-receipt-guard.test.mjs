import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { collectDiagnostics, errorFingerprint } from '../plugin/dsh-ghost-hive/lib/diagnostics.js'
import { recheckDiagnosticError, planRetryHandoff } from '../plugin/dsh-ghost-hive/lib/recheck.js'
import { deliverApprovedRepo, settleMainIssue, planFingerprintOf, parseMainReceiptDirective, buildMainReceiptPrompt } from '../plugin/dsh-ghost-hive/lib/main-settle.js'
import { openMainSettleStore } from '../plugin/dsh-ghost-hive/lib/main-settle-store.js'

const NOW = '2026-12-22T15:00:00.000Z'
const MAIN_KEY = 'github.com/ghost233/fixture-receipt-test'
const REPO_B = '127.0.0.1/hive-sim/b-untouched'
const MAIN_URL = 'https://github.com/Ghost233/fixture-receipt-test'
const WRAPPER = path.resolve('scripts/fixtures/service-receipt-gh.mjs')

function sha256File(f) { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex') }
function remoteCalls(calls) { return calls.readPr + calls.readIssue + calls.authenticate + calls.readIssueEvents + calls.readIntegrationState }

function makeSpace() {
  return {
    id: 'space-1', name: 'T88 space', multiRepoMode: true,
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

function makeTrusted(num, childKeys = []) {
  const items = [{ key: MAIN_KEY + '#' + num, role: 'root', included: true, cancelled: false, repoKey: MAIN_KEY }, ...childKeys.map(k => ({ key: k, role: 'child', included: true, cancelled: false, repoKey: MAIN_KEY }))]
  const title = 'T77 main ' + num
  const body = '完成后需要正式合入，不要求发布或部署。'
  return {
    repoKey: MAIN_KEY, number: num, owner: 'Ghost233', repo: 'fixture-receipt-test',
    spaceId: 'space-1', mainSessionId: 'sess-mgr-1', issueState: 'OPEN', title, url: MAIN_URL + '/issues/' + num,
    bodyExcerpt: body, bodyTruncated: false,
    baseline: { version: 1, capturedAt: NOW, title, body, bodyTruncated: false, state: 'OPEN', labels: [], subIssues: [] },
    takeover: { state: 'taken-over' }, plan: { version: 1, truncated: false, ignored: [], items },
  }
}

function makeCandidate(id, num, prNum, headCommit, repoKey = MAIN_KEY, sourceKey = null) {
  return {
    id, spaceId: 'space-1', mainKey: MAIN_KEY, mainNumber: num, repoKey, status: 'prepared', stale: false, complete: true, gaps: [],
    createdAt: NOW, pr: { number: prNum, url: (repoKey === MAIN_KEY ? MAIN_URL : 'http://127.0.0.1/b-untouched') + '/pull/' + prNum },
    headCommit, headBranch: 'cand-' + num, targetBranch: repoKey === MAIN_KEY ? 't77-rr-target-dev' : 't77-b-dev',
    sources: sourceKey ? [{ issueKey: sourceKey, changedFiles: ['src/a.js'] }] : [],
  }
}

function makeDelivery(id, num, repoKey, prNum, candSha, candId, targetBranch = null) {
  const branch = targetBranch ?? (repoKey === MAIN_KEY ? 't77-rr-target-dev' : 't77-b-dev')
  return {
    id, spaceId: 'space-1', mainKey: MAIN_KEY, mainNumber: num, repoKey,
    candidateId: candId, pr: { number: prNum, url: (repoKey === MAIN_KEY ? MAIN_URL : 'http://127.0.0.1/b-untouched') + '/pull/' + prNum },
    approval: { candidateCommit: candSha, targetBranch: branch, approvedBy: 'Ghost233', approvedAt: NOW, instruction: '批准交付 main=ghost233/fixture-receipt-test#' + num + ' repo=' + repoKey + ' candidate=' + candSha, source: { kind: 'native-user-turn', sessionId: 'sess-mgr-1', seq: 1, at: NOW } },
    target: { branch, head: 'b'.repeat(40), verifiedAt: NOW },
    status: 'approved', delivery: null, holdReason: null, mergeAuthorized: false,
    pendingWrite: { phase: 'merge', candidateCommit: candSha, base: 'b'.repeat(40), prNumber: prNum, at: NOW },
    receipts: [], createdAt: NOW, updatedAt: NOW, supersededBy: null,
  }
}

function deliveredDelivery(h, id, num, prNum, candSha, candId, headAfter, headBefore = 'b'.repeat(40)) {
  return {
    ...makeDelivery(id, num, MAIN_KEY, prNum, candSha, candId),
    status: 'delivered', pendingWrite: null, holdReason: null,
    delivery: { prNumber: prNum, prUrl: MAIN_URL + '/pull/' + prNum, headAfter, headBefore, deliveredAt: NOW },
    receipts: [{ eventId: null, state: 'confirmed', phase: 'merge', prNumber: prNum, prUrl: MAIN_URL + '/pull/' + prNum, head: headAfter, base: headBefore, receivedAt: NOW, detail: 'seed' }],
  }
}

function baseHarness() {
  const space = makeSpace()
  const t25 = makeTrusted(25, [MAIN_KEY + '#26'])
  const t29 = makeTrusted(29, [MAIN_KEY + '#30'])
  const t27 = makeTrusted(27, [MAIN_KEY + '#28'])
  const doc = {
    version: 1,
    deliveries: [
      makeDelivery('d-1', 25, MAIN_KEY, 20, 'a'.repeat(40), 'cand-1'),
      makeDelivery('d-2', 25, REPO_B, 77, 'c'.repeat(40), 'cand-2'),
      deliveredDelivery({}, 'd-29', 29, 22, 'e'.repeat(40), 'cand-29', 'f'.repeat(40)),
      deliveredDelivery({}, 'd-27', 27, 21, 'd'.repeat(40), 'cand-27', '7'.repeat(40)),
    ],
    summaries: [
      { id: 's-29', spaceId: 'space-1', mainKey: MAIN_KEY, mainNumber: 29, status: 'partial', repos: [], remaining: [], closeSealAt: '2026-12-22T14:33:00Z', closeWatermark: '6000', mainCloseAttempt: { number: 29, state: 'closed', closedAt: '2026-12-22T14:33:08Z', responseAt: NOW }, mainClose: null, planFingerprint: planFingerprintOf(t29), receipts: [], generatedAt: NOW },
    ],
  }
  const candidates = [
    makeCandidate('cand-1', 25, 20, 'a'.repeat(40), MAIN_KEY, MAIN_KEY + '#26'),
    makeCandidate('cand-2', 25, 77, 'c'.repeat(40), REPO_B, MAIN_KEY + '#26'),
    makeCandidate('cand-29', 29, 22, 'e'.repeat(40), MAIN_KEY, MAIN_KEY + '#30'),
    makeCandidate('cand-27', 27, 21, 'd'.repeat(40), MAIN_KEY, MAIN_KEY + '#28'),
  ]
  const executions = [{ id: 'ex-1', issueKey: MAIN_KEY + '#26', manualGate: { active: false } }]
  const calls = { readPr: 0, readIssue: 0, authenticate: 0, readIssueEvents: 0, readIntegrationState: 0 }
  const state = {
    authLogin: 'Ghost233',
    pr: {
      20: { number: 20, merged: true, mergeCommitSha: '9'.repeat(40), baseRefName: 't77-rr-target-dev', headSha: 'a'.repeat(40) },
      77: { number: 77, merged: true, mergeCommitSha: '8'.repeat(40), baseRefName: 't77-b-dev', headSha: 'c'.repeat(40) },
      22: { number: 22, merged: true, mergeCommitSha: 'f'.repeat(40), baseRefName: 't77-rr-target-dev', headSha: 'e'.repeat(40) },
      21: { number: 21, merged: true, mergeCommitSha: '7'.repeat(40), baseRefName: 't77-rr-target-dev', headSha: 'd'.repeat(40) },
    },
    integration: null, // optional function(req) or object override
    issue: {
      29: { number: 29, state: 'closed', url: MAIN_URL + '/issues/29', title: 'T77 main 29', isPullRequest: false },
      27: { number: 27, state: 'closed', url: MAIN_URL + '/issues/27', title: 'T77 main 27', isPullRequest: false },
    },
    events: { 29: [{ id: '6000', event: 'labeled', actor: 'Ghost233', at: '2026-12-22T14:30:00Z' }, { id: '6001', event: 'closed', actor: 'Ghost233', at: '2026-12-22T14:33:08Z' }], 27: [] },
    eventsThrow: false,
  }
  const intakeByNumber = new Map()
  for (const item of [t25, t27, t29].flatMap(t => t.plan.items)) {
    const n = Number(String(item.key).split('#').pop())
    const known = { 25: t25, 27: t27, 29: t29 }[n]
    const title = known ? known.title : 'T77 item ' + n
    const body = '完成后需要正式合入，不要求发布或部署。'
    intakeByNumber.set(n, { repoKey: item.repoKey, number: n, title, url: MAIN_URL + '/issues/' + n, bodyExcerpt: body, bodyTruncated: false, baseline: { version: 1, capturedAt: NOW, title, body, bodyTruncated: false, state: 'OPEN', labels: [], subIssues: [] } })
  }
  const deps = {
    executionStore: { list: () => executions, getByIssue: () => null },
    worktreeStore: { list: () => [] },
    readSupervision: () => [],
    sessionController: { list: async () => ({ items: [] }) },
    store: { getSpace: id => (id === space.id ? space : null) },
    workspaceRegistry: { list: () => [{ id: 'ws-1', sessionIds: ['sess-mgr-1'] }] },
    intakeStore: { getTakeover: ({ number }) => ({ 25: t25, 27: t27, 29: t29 }[number] ?? intakeByNumber.get(Number(number)) ?? null), listTakeovers: () => [t25, t27, t29] },
    candidateStore: { list: () => candidates },
    readMainSettles: () => doc,
    mergeAdapter: {
      readPr: async ({ number }) => { calls.readPr++; return state.pr[number] ?? null },
      authenticate: async () => { calls.authenticate++; return { login: state.authLogin } },
    },
    issueAdapter: {
      readIssue: async ({ number }) => { calls.readIssue++; const n = Number(number); return state.issue[n] ?? (intakeByNumber.has(n) ? { number: n, state: 'open', url: intakeByNumber.get(n).url, title: intakeByNumber.get(n).title, isPullRequest: false } : null) },
      readIssueEvents: async ({ number }) => { calls.readIssueEvents++; if (state.eventsThrow) throw new Error('events down'); return state.events[number] ?? [] },
      readIntegrationState: async req => { calls.readIntegrationState++; return state.integration ? (typeof state.integration === 'function' ? state.integration(req) : state.integration) : { containsMerge: true, parents: [req.baseTip, req.candidateCommit], affectedPaths: ['src/a.js'], revertedPaths: [], modifiedPaths: [] } },
    },
  }
  return { space, doc, candidates, executions, t25, t27, t29, calls, state, deps }
}

function findEntry(h, code, issueKey, occurrence = 1) {
  const snap = collectDiagnostics({ now: NOW, spaces: [h.space], executions: h.executions, worktrees: [], supervision: [], native: { available: true, rows: [] }, capacity: {}, mainSettles: h.doc })
  const rows = snap.recentErrors.filter(e => e.target?.errorKind === 'main-settle' && e.code === code && e.target?.issueKey === issueKey)
  assert.ok(rows[occurrence - 1], 'expected occurrence ' + occurrence + ' of ' + code + ' on ' + issueKey)
  return rows[occurrence - 1]
}

test('row binding: arbitrary code/issueKey, wrong/resolved id and bad row key all return stale-version with zero remote calls', async () => {
  assert.equal(errorFingerprint({ errorKind: 'main-settle', code: 'CLOSE_ATTRIBUTION_PENDING', issueKey: MAIN_KEY + '#25', deliveryId: 'd-1', mainSettles: baseHarness().doc }), null)
  assert.equal(errorFingerprint({ errorKind: 'main-settle', code: 'ARBITRARY_CODE', issueKey: MAIN_KEY + '#25', deliveryId: 'd-1', mainSettles: baseHarness().doc }), null)
  assert.equal(errorFingerprint({ errorKind: 'main-settle', code: 'MERGE_WRITE_UNVERIFIED', issueKey: MAIN_KEY + '#29', deliveryId: 'd-1', mainSettles: baseHarness().doc }), null)
  const cases = [
    { key: 'main-settle|MERGE_WRITE_UNVERIFIED|' + MAIN_KEY + '#25', deliveryId: 'd-1' },
    { key: 'main-settle|MERGE_WRITE_UNVERIFIED|' + MAIN_KEY + '#25', deliveryId: 'd-nonexistent' },
    { key: 'main-settle|PR_STATE_UNKNOWN|' + MAIN_KEY + '#25', deliveryId: 'd-1' },
    { key: 'main-settle|MERGE_WRITE_UNVERIFIED|' + MAIN_KEY + '#29', deliveryId: 'd-1' },
    { key: 'main-settle|MERGE_WRITE_UNVERIFIED|' + MAIN_KEY + '#29', deliveryId: 'd-29' },
  ]
  for (const c of cases) {
    const h = baseHarness()
    const beforeDoc = JSON.stringify(h.doc)
    const rec = await recheckDiagnosticError({ kind: 'main-settle', ...c, fingerprint: '1234567890abcdef', ...h.deps })
    assert.equal(rec.outcome, 'stale-version', JSON.stringify(c) + ' summary=' + rec.summary)
    const plan = await planRetryHandoff({ kind: 'main-settle', ...c, fingerprint: '1234567890abcdef', ...h.deps })
    assert.equal(plan.outcome, 'stale-version')
    assert.equal(plan.prompt, null)
    assert.equal(remoteCalls(h.calls), 0, 'zero remote calls on wrong row binding')
    assert.equal(JSON.stringify(h.doc), beforeDoc)
  }
  const h = baseHarness()
  const badKey = await recheckDiagnosticError({ key: 'execution|MERGE_WRITE_UNVERIFIED|' + MAIN_KEY + '#25', kind: 'main-settle', deliveryId: 'd-1', fingerprint: '1234567890abcdef', ...h.deps })
  assert.equal(badKey.outcome, 'not-applicable')
  assert.equal(remoteCalls(h.calls), 0)
})

test('execution registry unreadable is never treated as no manual gate (unclear, zero remote calls)', async () => {
  const h = baseHarness()
  const e = findEntry(h, 'MERGE_WRITE_UNVERIFIED', MAIN_KEY + '#25')
  const depsBroken = { ...h.deps, executionStore: { list: () => { throw new Error('executions.json corrupt') } } }
  const rec = await recheckDiagnosticError({ key: e.key, kind: 'main-settle', deliveryId: 'd-1', fingerprint: e.fingerprint, ...depsBroken })
  assert.equal(rec.outcome, 'unclear')
  assert.match(rec.reason, /执行登记不可读/)
  const plan = await planRetryHandoff({ key: e.key, kind: 'main-settle', deliveryId: 'd-1', fingerprint: e.fingerprint, ...depsBroken })
  assert.equal(plan.outcome, 'unclear')
  assert.equal(plan.prompt, null)
  assert.equal(remoteCalls(h.calls), 0)
})

test('duplicate codes / multiple repos on same main never cross rows, including |2 occurrence keys', async () => {
  const h = baseHarness()
  const e1 = findEntry(h, 'MERGE_WRITE_UNVERIFIED', MAIN_KEY + '#25', 1)
  const e2 = findEntry(h, 'MERGE_WRITE_UNVERIFIED', MAIN_KEY + '#25', 2)
  assert.notEqual(e1.key, e2.key)
  assert.notEqual(e1.target.deliveryId, e2.target.deliveryId)
  assert.notEqual(e1.fingerprint, e2.fingerprint)
  const ids = [e1.target.deliveryId, e2.target.deliveryId]
  const cross = await planRetryHandoff({ key: e2.key, kind: 'main-settle', deliveryId: ids[1], fingerprint: e1.fingerprint, ...h.deps })
  assert.equal(cross.outcome, 'stale-version')
  assert.equal(remoteCalls(h.calls), 0)
  for (const e of [e1, e2]) {
    const row = h.doc.deliveries.find(d => d.id === e.target.deliveryId)
    const p = await planRetryHandoff({ key: e.key, kind: 'main-settle', deliveryId: row.id, fingerprint: e.fingerprint, ...h.deps })
    assert.equal(p.outcome, 'handoff', p.reason + ' ' + JSON.stringify(row.repoKey))
    assert.ok(p.prompt.includes('repo=' + row.repoKey))
    assert.ok(p.prompt.includes('|' + row.id + ' 指纹 ' + e.fingerprint))
    const parsed = parseMainReceiptDirective(p.prompt, 'deliver')
    assert.equal(parsed.ok, true)
    assert.equal(parsed.basis.recordId, row.id)
    assert.equal(parsed.basis.repo, row.repoKey)
  }
})

test('wrong merge parent chain / non-contained merge / reopened PR never get handoff (proveIntegrationState reused)', async () => {
  const e0 = findEntry(baseHarness(), 'MERGE_WRITE_UNVERIFIED', MAIN_KEY + '#25')
  const h1 = baseHarness()
  h1.state.integration = req => ({ containsMerge: true, parents: ['f'.repeat(40), req.candidateCommit], affectedPaths: ['src/a.js'], revertedPaths: [], modifiedPaths: [] })
  const r1 = await recheckDiagnosticError({ key: e0.key, kind: 'main-settle', deliveryId: 'd-1', fingerprint: e0.fingerprint, ...h1.deps })
  assert.equal(r1.outcome, 'unclear')
  assert.match(r1.reason, /MERGE_PARENTS_MISMATCH|父链/)
  const p1 = await planRetryHandoff({ key: e0.key, kind: 'main-settle', deliveryId: 'd-1', fingerprint: e0.fingerprint, ...h1.deps })
  assert.notEqual(p1.outcome, 'handoff')
  assert.equal(p1.prompt, null)
  const h2 = baseHarness()
  h2.state.integration = { containsMerge: false, parents: [], affectedPaths: [] }
  const p2 = await planRetryHandoff({ key: e0.key, kind: 'main-settle', deliveryId: 'd-1', fingerprint: e0.fingerprint, ...h2.deps })
  assert.notEqual(p2.outcome, 'handoff')
  const h3 = baseHarness()
  h3.state.pr[20] = { ...h3.state.pr[20], merged: false, state: 'open' }
  const p3 = await planRetryHandoff({ key: e0.key, kind: 'main-settle', deliveryId: 'd-1', fingerprint: e0.fingerprint, ...h3.deps })
  assert.equal(p3.outcome, 'unclear')
  assert.equal(p3.prompt, null)
})

test('close attribution failures (actor/time/watermark/extra event/identity/events) never get handoff despite closed state', async () => {
  const e29 = findEntry(baseHarness(), 'CLOSE_ATTRIBUTION_PENDING', MAIN_KEY + '#29')
  const mutations = [
    ['actor mismatch', h => { h.state.events[29][1].actor = 'SomeoneElse' }],
    ['closedAt mismatch', h => { h.state.events[29][1].at = '2026-12-22T14:35:00Z' }],
    ['watermark missing from stream', h => { h.doc.summaries[0].closeWatermark = '6999'; recomputeFp(h) }],
    ['two closed events after watermark', h => { h.state.events[29].push({ id: '6002', event: 'closed', actor: 'Ghost233', at: '2026-12-22T14:33:09Z' }) }],
    ['closed event is not latest event', h => { h.state.events[29].push({ id: '6003', event: 'commented', actor: 'Ghost233', at: '2026-12-22T14:34:00Z' }) }],
    ['issue identity url changed', h => { h.state.issue[29].url = MAIN_URL + '/issues/999' }],
    ['issue title changed', h => { h.state.issue[29].title = 'tampered title' }],
    ['events stream unreadable', h => { h.state.eventsThrow = true }],
    ['issue unreadable', h => { h.state.issue[29] = null }],
    ['scope repo formal target proof bad (integration)', h => { h.state.integration = req => (req.mergeCommit === 'f'.repeat(40) ? { containsMerge: false, parents: [], affectedPaths: [] } : { containsMerge: true, parents: [req.baseTip, req.candidateCommit], affectedPaths: ['a'] }) }],
    ['scope repo candidate moved', h => { h.candidates.find(c => c.id === 'cand-29').headCommit = '0'.repeat(40) }],
    ['scope repo delivery not delivered', h => { h.doc.deliveries.find(d => d.id === 'd-29').status = 'approved' }],
  ]
  for (const [label, fn] of mutations) {
    const h = baseHarness()
    fn(h)
    const fp = h.__fp29 ?? e29.fingerprint
    const p = await planRetryHandoff({ key: e29.key, kind: 'main-settle', deliveryId: 's-29', fingerprint: fp, ...h.deps })
    assert.notEqual(p.outcome, 'handoff', label + ' must not handoff')
    assert.equal(p.prompt, null)
  }
  const ok = await planRetryHandoff({ key: e29.key, kind: 'main-settle', deliveryId: 's-29', fingerprint: e29.fingerprint, ...baseHarness().deps })
  assert.equal(ok.outcome, 'handoff', ok.reason)
})

function recomputeFp(h) {
  h.__fp29 = errorFingerprint({ errorKind: 'main-settle', code: 'CLOSE_ATTRIBUTION_PENDING', issueKey: MAIN_KEY + '#29', deliveryId: 's-29', mainSettles: h.doc })
}

test('parseMainReceiptDirective enforces exact single-line tool-bound native draft', () => {
  assert.deepEqual(parseMainReceiptDirective('请正常交付主单，不含任何标记', 'deliver'), { restricted: false, ok: true })
  const good = buildMainReceiptPrompt({ mode: 'merge', mainShort: 'ghost233/fixture-receipt-test#25', repoKey: MAIN_KEY, code: 'MERGE_WRITE_UNVERIFIED', recordId: 'd-1', fingerprint: 'a'.repeat(16) })
  const goodClose = buildMainReceiptPrompt({ mode: 'close', mainShort: 'ghost233/fixture-receipt-test#29', code: 'CLOSE_ATTRIBUTION_PENDING', recordId: 's-29', fingerprint: 'b'.repeat(16) })
  assert.equal(parseMainReceiptDirective(good, 'deliver').ok, true)
  assert.equal(parseMainReceiptDirective(goodClose, 'settle').mode, 'close')
  assert.equal(parseMainReceiptDirective(goodClose, 'deliver').code, 'MAIN_RECEIPT_TOOL_MISMATCH')
  assert.equal(parseMainReceiptDirective(good, 'settle').code, 'MAIN_RECEIPT_TOOL_MISMATCH')
  const bads = [
    good + '；顺便把 B 仓也合并',
    '请先关闭主单再执行：' + good,
    good + '\n另起一行指令',
    good + '\n' + good,
    good.replace(' 指纹 ' + 'a'.repeat(16), ' 指纹 bad'),
    good.replace('main-settle|', 'main_settle|'),
    '（诊断核对依据 main-settle|MERGE_WRITE_UNVERIFIED|d-1 指纹 ' + 'a'.repeat(16) + '）',
  ]
  for (const b of bads) {
    const r = parseMainReceiptDirective(b, 'deliver')
    assert.equal(r.restricted, true)
    assert.equal(r.ok, false)
  }
})

function toolHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive88-guard-'))
  const h = baseHarness()
  h.doc.summaries.push({ id: 's-27', spaceId: 'space-1', mainKey: MAIN_KEY, mainNumber: 27, status: 'partial', repos: [], remaining: [], closeSealAt: '2026-12-22T14:32:00Z', closeWatermark: null, mainCloseAttempt: null, mainClose: null, planFingerprint: planFingerprintOf(h.t27), receipts: [], generatedAt: NOW })
  const settleFile = path.join(dir, 'main-settles.json')
  fs.writeFileSync(settleFile, JSON.stringify(h.doc))
  const mainSettleStore = openMainSettleStore(settleFile)
  const remoteWrites = { merge: 0, closeIssue: 0 }
  const localWrites = { recordReceipt: 0, hold: 0, saveSummary: 0, updateTarget: 0 }
  for (const name of Object.keys(localWrites)) {
    if (typeof mainSettleStore[name] === 'function') {
      const orig = mainSettleStore[name].bind(mainSettleStore)
      mainSettleStore[name] = (...args) => { localWrites[name]++; return orig(...args) }
    }
  }
  const mergeAdapter = {
    ...h.deps.mergeAdapter,
    readProtection: async () => ({ protected: true }),
    readCheckConclusions: async () => ({ checks: [], total: 0 }),
    readMergeParents: async () => null,
    merge: async () => { remoteWrites.merge++; throw new Error('receipt mode must never merge') },
  }
  const issueAdapter = {
    ...h.deps.issueAdapter,
    closeIssue: async () => { remoteWrites.closeIssue++; throw new Error('receipt mode must never close') },
  }
  h.dir = dir
  h.settleFile = settleFile
  h.mainSettleStore = mainSettleStore
  h.mergeAdapter = mergeAdapter
  h.issueAdapter = issueAdapter
  h.remoteWrites = remoteWrites
  h.localWrites = localWrites
  return h
}

function fpOf(h, { code, issueKey, deliveryId }) {
  return errorFingerprint({ errorKind: 'main-settle', code, issueKey, deliveryId, mainSettles: h.doc })
}

function deliverArgs(h, repoKey, basis, verifyTurn) {
  return {
    space: h.space, intake: h.t25, intakeStore: h.deps.intakeStore, repoKey, candidateStore: h.deps.candidateStore,
    reviewStore: null, mainSettleStore: h.mainSettleStore, mergeAdapter: h.mergeAdapter, issueAdapter: h.issueAdapter,
    exec: () => {}, receiptBasis: basis,
    receiptDeps: { ...h.deps, readMainSettles: () => h.doc, verifyTurn },
  }
}

test('deliver receipt draft: existing seal succeeds with local receipt only, zero remote writes', async () => {
  const h = toolHarness()
  const fp = fpOf(h, { code: 'MERGE_WRITE_UNVERIFIED', issueKey: MAIN_KEY + '#25', deliveryId: 'd-1' })
  assert.equal(fp.length, 16)
  let turnChecks = 0
  const args = deliverArgs(h, MAIN_KEY, { code: 'MERGE_WRITE_UNVERIFIED', recordId: 'd-1', fingerprint: fp, mainRaw: 'ghost233/fixture-receipt-test#25', repo: MAIN_KEY }, async () => { turnChecks++ })
  const res = await deliverApprovedRepo({ ...args, assertPreWrite: guard => {
    assert.equal(guard.phase, 'merge-receipt')
    assert.equal(guard.spaceId, h.space.id)
    assert.equal(guard.candidateCommit, h.doc.deliveries[0].approval.candidateCommit)
  } })
  assert.equal(res.delivered, true)
  assert.equal(res.receiptOnly, true)
  assert.equal(res.record.status, 'delivered')
  assert.equal(h.localWrites.recordReceipt, 1)
  assert.equal(h.localWrites.hold, 0)
  assert.equal(h.localWrites.updateTarget, 0)
  assert.equal(h.remoteWrites.merge, 0)
  assert.equal(h.remoteWrites.closeIssue, 0)
  assert.equal(turnChecks, 1)
})

test('deliver receipt draft refuses reopened PR / wrong parents / stale fingerprint / moved candidate / changed native turn with zero local or remote writes', async () => {
  const makeBasis = h => ({ code: 'MERGE_WRITE_UNVERIFIED', recordId: 'd-1', fingerprint: fpOf(h, { code: 'MERGE_WRITE_UNVERIFIED', issueKey: MAIN_KEY + '#25', deliveryId: 'd-1' }), mainRaw: 'ghost233/fixture-receipt-test#25', repo: MAIN_KEY })
  const scenarios = [
    ['PR reopened', h => { h.state.pr[20] = { ...h.state.pr[20], merged: false, state: 'open' } }, /MAIN_RECEIPT_NOT_PROVEN/],
    ['wrong parent chain', h => { h.state.integration = req => ({ containsMerge: true, parents: ['f'.repeat(40), req.candidateCommit], affectedPaths: ['a'], revertedPaths: [], modifiedPaths: [] }) }, /MAIN_RECEIPT_NOT_PROVEN/],
    ['candidate moved', h => { h.candidates[0].headCommit = '0'.repeat(40) }, /MAIN_RECEIPT_NOT_PROVEN/],
    ['no seal, not merged', h => { h.doc.deliveries[0].pendingWrite = null; h.doc.deliveries[0].holdReason = { code: 'PR_STATE_UNKNOWN', at: NOW, detail: 'test hold' }; h.state.pr[20] = { ...h.state.pr[20], merged: false, state: 'open' } }, /MAIN_RECEIPT_NOT_PROVEN/],
  ]
  for (const [label, mutate, re] of scenarios) {
    const h = toolHarness()
    mutate(h)
    if (label === 'no seal, not merged') fs.writeFileSync(h.settleFile, JSON.stringify(h.doc))
    const basis = label === 'no seal, not merged'
      ? { code: 'PR_STATE_UNKNOWN', recordId: 'd-1', fingerprint: fpOf(h, { code: 'PR_STATE_UNKNOWN', issueKey: MAIN_KEY + '#25', deliveryId: 'd-1' }), mainRaw: 'ghost233/fixture-receipt-test#25', repo: MAIN_KEY }
      : makeBasis(h)
    const before = sha256File(h.settleFile)
    await assert.rejects(() => deliverApprovedRepo(deliverArgs(h, MAIN_KEY, basis)), re, label)
    assert.equal(sha256File(h.settleFile), before, label + ': local store bytes unchanged')
    assert.equal(h.localWrites.recordReceipt, 0, label + ': zero recordReceipt')
    assert.equal(h.localWrites.hold, 0, label + ': zero hold')
    assert.equal(h.localWrites.updateTarget, 0, label + ': zero updateTarget')
    assert.equal(h.remoteWrites.merge, 0, label + ': zero remote merge')
  }
  const hs = toolHarness()
  const badBasis = { ...makeBasis(hs), fingerprint: '0'.repeat(16) }
  const beforeS = sha256File(hs.settleFile)
  await assert.rejects(() => deliverApprovedRepo(deliverArgs(hs, MAIN_KEY, badBasis)), /MAIN_RECEIPT_STALE/)
  assert.equal(remoteCalls(hs.calls), 0)
  assert.equal(sha256File(hs.settleFile), beforeS)
  assert.equal(hs.remoteWrites.merge, 0)
  const ht = toolHarness()
  const beforeT = sha256File(ht.settleFile)
  await assert.rejects(() => deliverApprovedRepo(deliverArgs(ht, MAIN_KEY, makeBasis(ht), async () => { throw new Error('原生回执核对指令所在回合已变化或已结束；拒绝写回执。') })), /回合已变化/)
  assert.equal(ht.localWrites.recordReceipt, 0)
  assert.equal(sha256File(ht.settleFile), beforeT)
  assert.equal(ht.remoteWrites.merge, 0)
  const hr = toolHarness()
  const oldBasis = makeBasis(hr)
  hr.doc.deliveries = [{ ...hr.doc.deliveries[0], id: 'd-replaced' }]
  fs.writeFileSync(hr.settleFile, JSON.stringify(hr.doc))
  const beforeR = sha256File(hr.settleFile)
  await assert.rejects(() => deliverApprovedRepo(deliverArgs(hr, MAIN_KEY, oldBasis)), /MAIN_RECEIPT_STALE|MAIN_RECEIPT_NOT_PROVEN|没有用户明确批准/)
  assert.equal(sha256File(hr.settleFile), beforeR)
  assert.equal(hr.remoteWrites.merge, 0)
})

test('deliver receipt draft allows exact read-only proof fill-local-receipt path (no seal, merged proved) with zero merge write', async () => {
  const h = toolHarness()
  h.doc.deliveries[0].pendingWrite = null
  h.doc.deliveries[0].holdReason = { code: 'PR_STATE_UNKNOWN', at: NOW, detail: 'test hold' }
  fs.writeFileSync(h.settleFile, JSON.stringify(h.doc))
  const fp = fpOf(h, { code: 'PR_STATE_UNKNOWN', issueKey: MAIN_KEY + '#25', deliveryId: 'd-1' })
  const res = await deliverApprovedRepo(deliverArgs(h, MAIN_KEY, { code: 'PR_STATE_UNKNOWN', recordId: 'd-1', fingerprint: fp, mainRaw: 'ghost233/fixture-receipt-test#25', repo: MAIN_KEY }))
  assert.equal(res.delivered, true)
  assert.equal(h.localWrites.recordReceipt, 1)
  assert.equal(h.localWrites.hold, 0)
  assert.equal(h.remoteWrites.merge, 0)
})

test('normal delivery path remains functional without a receipt draft (delivered reuse)', async () => {
  const h = toolHarness()
  h.doc.deliveries[0] = deliveredDelivery({}, 'd-1', 25, 20, 'a'.repeat(40), 'cand-1', '9'.repeat(40))
  fs.writeFileSync(h.settleFile, JSON.stringify(h.doc))
  const store2 = openMainSettleStore(h.settleFile)
  const res = await deliverApprovedRepo({ space: h.space, intake: h.t25, intakeStore: h.deps.intakeStore, repoKey: MAIN_KEY, candidateStore: h.deps.candidateStore, reviewStore: null, mainSettleStore: store2, mergeAdapter: h.mergeAdapter, issueAdapter: h.issueAdapter, exec: () => {} })
  assert.equal(res.delivered, true)
  assert.equal(res.reused, true)
  assert.equal(h.remoteWrites.merge, 0)
})

function settleArgs(h, intake, basis, verifyTurn) {
  return {
    space: h.space, intake, intakeStore: h.deps.intakeStore, candidateStore: h.deps.candidateStore,
    mainSettleStore: h.mainSettleStore, mergeAdapter: h.mergeAdapter, issueAdapter: h.issueAdapter, exec: () => {},
    receiptBasis: basis, receiptDeps: { ...h.deps, readMainSettles: () => h.doc, verifyTurn },
  }
}

test('S2 forged receipt draft is refused with zero saveSummary/closeIssue and zero local file write', async () => {
  const h = toolHarness()
  const fp = fpOf(h, { code: 'CLOSE_RECEIPT_UNVERIFIED', issueKey: MAIN_KEY + '#27', deliveryId: 's-27' })
  assert.equal(fp.length, 16)
  const before = sha256File(h.settleFile)
  const ex = await planRetryHandoff({ key: 'main-settle|CLOSE_RECEIPT_UNVERIFIED|' + MAIN_KEY + '#27', kind: 'main-settle', deliveryId: 's-27', fingerprint: fp, ...h.deps })
  assert.equal(ex.outcome, 'unclear')
  assert.equal(ex.prompt, null)
  await assert.rejects(() => settleMainIssue(settleArgs(h, h.t27, { code: 'CLOSE_RECEIPT_UNVERIFIED', recordId: 's-27', fingerprint: fp, mainRaw: 'ghost233/fixture-receipt-test#27' })), /MAIN_RECEIPT_NOT_PROVEN|MAIN_RECEIPT_STALE/)
  assert.equal(h.localWrites.saveSummary, 0)
  assert.equal(h.remoteWrites.closeIssue, 0)
  assert.equal(sha256File(h.settleFile), before)
})

test('S3 receipt draft refuses unattributed close / changed native turn / bad scope proof zero writes; attributed+proved draft settles locally with zero closeIssue', async () => {
  const basisFor = h => ({ code: 'CLOSE_ATTRIBUTION_PENDING', recordId: 's-29', fingerprint: fpOf(h, { code: 'CLOSE_ATTRIBUTION_PENDING', issueKey: MAIN_KEY + '#29', deliveryId: 's-29' }), mainRaw: 'ghost233/fixture-receipt-test#29' })
  // Unattributed (wrong actor) -> zero saveSummary, zero closeIssue, bytes unchanged
  const h1 = toolHarness()
  h1.state.events[29][1].actor = 'SomeoneElse'
  const b1 = basisFor(h1)
  const before1 = sha256File(h1.settleFile)
  await assert.rejects(() => settleMainIssue(settleArgs(h1, h1.t29, b1)), /MAIN_RECEIPT_NOT_PROVEN|MAIN_RECEIPT_STALE/)
  assert.equal(h1.localWrites.saveSummary, 0)
  assert.equal(h1.remoteWrites.closeIssue, 0)
  assert.equal(sha256File(h1.settleFile), before1)
  // Bad formal target proof for a scope repo (branch rewound / parents bad) while attribution is valid -> refuse zero write
  const hb = toolHarness()
  hb.state.integration = req => (req.mergeCommit === 'f'.repeat(40) ? { containsMerge: false, parents: [], affectedPaths: [] } : { containsMerge: true, parents: [req.baseTip, req.candidateCommit], affectedPaths: ['a'] })
  const bb = basisFor(hb)
  const beforeB = sha256File(hb.settleFile)
  const pDiag = await planRetryHandoff({ key: 'main-settle|CLOSE_ATTRIBUTION_PENDING|' + MAIN_KEY + '#29', kind: 'main-settle', deliveryId: 's-29', fingerprint: bb.fingerprint, ...hb.deps })
  assert.equal(pDiag.outcome, 'unclear')
  assert.equal(pDiag.prompt, null)
  await assert.rejects(() => settleMainIssue(settleArgs(hb, hb.t29, bb)), /MAIN_RECEIPT_SCOPE_UNPROVED/)
  assert.equal(hb.localWrites.saveSummary, 0)
  assert.equal(hb.remoteWrites.closeIssue, 0)
  assert.equal(sha256File(hb.settleFile), beforeB)
  // Scope repo candidate moved -> S3 diagnostic unclear, tool receipt refuses zero write
  const hc = toolHarness()
  hc.candidates.find(c => c.id === 'cand-29').headCommit = '0'.repeat(40)
  const bc = basisFor(hc)
  const beforeC = sha256File(hc.settleFile)
  const pDiagC = await planRetryHandoff({ key: 'main-settle|CLOSE_ATTRIBUTION_PENDING|' + MAIN_KEY + '#29', kind: 'main-settle', deliveryId: 's-29', fingerprint: bc.fingerprint, ...hc.deps })
  assert.equal(pDiagC.outcome, 'unclear')
  assert.equal(pDiagC.prompt, null)
  await assert.rejects(() => settleMainIssue(settleArgs(hc, hc.t29, bc)), /MAIN_RECEIPT_SCOPE_UNPROVED/)
  assert.equal(hc.localWrites.saveSummary, 0)
  assert.equal(hc.remoteWrites.closeIssue, 0)
  assert.equal(sha256File(hc.settleFile), beforeC)
  // Changed native turn during verification -> zero writes
  const h2 = toolHarness()
  const b2 = basisFor(h2)
  const before2 = sha256File(h2.settleFile)
  await assert.rejects(() => settleMainIssue(settleArgs(h2, h2.t29, b2, async () => { throw new Error('原生关单归因指令所在回合已变化或已结束；拒绝写 settled 回执。') })), /回合已变化/)
  assert.equal(h2.localWrites.saveSummary, 0)
  assert.equal(h2.remoteWrites.closeIssue, 0)
  assert.equal(sha256File(h2.settleFile), before2)
  // Attributed positive with fully proved scope -> local settled only
  const h3 = toolHarness()
  const b3 = basisFor(h3)
  const res = await settleMainIssue(settleArgs(h3, h3.t29, b3))
  assert.equal(res.settled, true)
  assert.equal(res.closed, true)
  assert.equal(res.summary.status, 'settled')
  assert.equal(res.summary.mainClose.eventId, '6001')
  assert.equal(h3.localWrites.saveSummary, 1)
  assert.equal(h3.remoteWrites.closeIssue, 0)
})

test('gh wrapper strict parser refuses unknown/dup/extra/body bypass and forwards only canonical rebuilt argv to sentinel real gh', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive88-wrapper-'))
  try {
    const sentinelLog = path.join(dir, 'sentinel-calls.jsonl')
    const sentinelMjs = path.join(dir, 'sentinel.mjs')
    fs.writeFileSync(sentinelMjs, "import fs from 'node:fs'; fs.appendFileSync(" + JSON.stringify(sentinelLog) + ", JSON.stringify(process.argv.slice(2)) + '\\n'); process.stdout.write('{}\\n');")
    const realGh = path.join(dir, 'real-gh.sh')
    fs.writeFileSync(realGh, '#!/bin/sh\nexec "' + process.execPath + '" "' + sentinelMjs + '" "$@"\n', { mode: 0o755 })
    const faultDir = path.join(dir, 'faults'); fs.mkdirSync(faultDir)
    const ghLog = path.join(dir, 'gh-calls.jsonl')
    const cfgPath = path.join(dir, 'cfg.json')
    fs.writeFileSync(cfgPath, JSON.stringify({ mode: 'live', realGhPath: realGh, realGhToken: 'gho_dummy_secret_value_123456', realHome: '/tmp', realRepo: 'Ghost233/fixture-receipt-test', allowedPrNumbers: [20], allowedIssueNumbers: [27], ghLog, faultDir }))
    const run = args => spawnSync(process.execPath, [WRAPPER, ...args], { encoding: 'utf8', env: { ...process.env, HIVE_RR_CFG: cfgPath } })
    const calls = () => (fs.existsSync(sentinelLog) ? fs.readFileSync(sentinelLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])
    const logs = () => fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    const ep = 'repos/Ghost233/fixture-receipt-test'
    const badCases = [
      ['PUT merge even with cfg allowlist', ['api', '--method', 'PUT', '--hostname', 'github.com', ep + '/pulls/20/merge']],
      ['implicit POST via -f without method', ['api', '--hostname', 'github.com', ep + '/issues/27', '-f', 'state=closed']],
      ['PATCH inline method', ['api', '--method=PATCH', '--hostname=github.com', ep + '/issues/27', '-f', 'state=closed']],
      ['loopback hostname', ['api', '--method', 'GET', '--hostname', '127.0.0.1', 'user']],
      ['inline loopback hostname', ['api', '--method', 'GET', '--hostname=127.0.0.1', 'user']],
      ['joined short -XGET', ['api', '-XGET', ep + '/issues/25']],
      ['short flag cluster -iq', ['api', '--method', 'GET', '-iq', '.login', ep + '/issues/25']],
      ['unknown --include', ['api', '--method', 'GET', ep + '/issues/25', '--include']],
      ['unknown -H header', ['api', '--method', 'GET', ep + '/issues/25', '-H', 'X-Foo: bar']],
      ['unknown --verbose', ['api', '--method', 'GET', '--verbose', ep + '/issues/25']],
      ['duplicate --method GET', ['api', '--method', 'GET', '--method', 'GET', ep + '/issues/25']],
      ['duplicate -X GET and --method=GET', ['api', '-X', 'GET', '--method=GET', ep + '/issues/25']],
      ['duplicate --hostname', ['api', '--method', 'GET', '--hostname', 'github.com', '--hostname=github.com', ep + '/issues/25']],
      ['extra positional tail', ['api', '--method', 'GET', ep + '/issues/25', 'extra']],
      ['extra positional user', ['api', '--method', 'GET', ep + '/issues/25', 'user']],
      ['--input body on GET', ['api', '--method', 'GET', '--input', cfgPath, ep + '/issues/25']],
      ['inline --input body', ['api', '--method', 'GET', '--input=' + cfgPath, ep + '/issues/25']],
      ['-f body field on GET state=closed', ['api', '--method', 'GET', ep + '/issues/27', '-f', 'state=closed']],
      ['-F per_page over 100', ['api', '--method', 'GET', '-F', 'per_page=200', ep + '/issues/27/events']],
      ['per_page non-integer', ['api', '--method', 'GET', '-f', 'per_page=abc', ep + '/issues/27/events']],
      ['per_page zero', ['api', '--method', 'GET', '-f', 'per_page=0', ep + '/issues/27/events']],
      ['per_page over 100', ['api', '--method', 'GET', '-f', 'per_page=101', ep + '/issues/27/events']],
      ['per_page inline short -f', ['api', '--method', 'GET', '-fper_page=100', ep + '/issues/27/events']],
      ['per_page duplicate', ['api', '--method', 'GET', '-f', 'per_page=100', '-f', 'per_page=50', ep + '/issues/27/events']],
      ['per_page without explicit method', ['api', '-f', 'per_page=100', ep + '/issues/27/events']],
      ['duplicate --paginate', ['api', '--method', 'GET', '--paginate', '--paginate', ep + '/issues/27/events']],
      ['endpoint query injection', ['api', '--method', 'GET', ep + '/issues/25?foo=bar']],
      ['endpoint traversal .. segment', ['api', '--method', 'GET', ep + '/issues/../../admin']],
      ['endpoint percent encoding', ['api', '--method', 'GET', ep + '/branches/a%2Fb/protection']],
      ['unsafe jq filter', ['api', '--method', 'GET', 'user', '--jq', 'system("id")']],
    ]
    for (const [label, args] of badCases) {
      const r = run(args)
      assert.equal(r.status, 2, label + ' must exit 2, got ' + r.status + ' stderr=' + r.stderr)
      assert.equal(calls().length, 0, label + ': real sentinel gh must never be reached')
    }
    // Non-gh-api subcommands other than local issue view refused
    assert.equal(run(['pr', 'merge', '20']).status, 2)
    assert.equal(run(['issue', 'close', '27']).status, 2)
    assert.equal(run(['issue', 'view', '701', '--repo', 'acme-ml/service-ml', '--json', 'title']).status, 2)
    assert.equal(calls().length, 0)

    // Valid paginated GET with -f per_page=100 in scattered position -> rebuilt canonical argv with query URL
    const evPath = ep + '/issues/27/events'
    const wGet = run(['api', '-f', 'per_page=100', '--slurp', evPath, '--method', 'GET', '--paginate', '--hostname', 'github.com'])
    assert.equal(wGet.status, 0, wGet.stderr)
    const expectedPaginated = ['api', '--method', 'GET', '--hostname', 'github.com', '--paginate', '--slurp', evPath + '?per_page=100']
    assert.deepEqual(calls(), [expectedPaginated])
    const realLogs = logs().filter(l => l.route === 'real')
    assert.equal(realLogs.length, 1)
    assert.deepEqual(realLogs[0].rebuiltArgv, expectedPaginated)
    assert.equal(realLogs[0].apiPath, evPath)

    // Default method GET + --jq allowed -> still rebuilt with fixed --method GET --hostname github.com
    const wUser = run(['api', '--hostname', 'github.com', 'user', '--jq', '.login'])
    assert.equal(wUser.status, 0)
    assert.deepEqual(calls()[1], ['api', '--method', 'GET', '--hostname', 'github.com', '--jq', '.login', 'user'])

    // Plain GET without optional flags
    const wPlain = run(['api', '--method', 'GET', '--hostname', 'github.com', ep + '/issues/25'])
    assert.equal(wPlain.status, 0)
    assert.deepEqual(calls()[2], ['api', '--method', 'GET', '--hostname', 'github.com', ep + '/issues/25'])

    // Kill fault action refused with no signal, no sentinel call; log has no killedHostPid
    fs.writeFileSync(path.join(faultDir, 'rule-k.json'), JSON.stringify({ id: 'k1', hostname: 'github.com', method: 'GET', path: 'user', action: 'kill-before-response' }))
    const w5 = run(['api', '--method', 'GET', '--hostname', 'github.com', 'user'])
    assert.equal(w5.status, 2)
    assert.match(w5.stderr, /unsupported fault action refused/)
    assert.equal(calls().length, 3)
    assert.equal(logs().at(-1).route, 'refused-fault-action')
    assert.ok(!logs().some(l => l.killedHostPid))
    // Practical transport-unreachable GET fault remains
    fs.writeFileSync(path.join(faultDir, 'rule-t.json'), JSON.stringify({ id: 't1', hostname: 'github.com', method: 'GET', path: ep + '/issues/25', action: 'transport-unreachable' }))
    const w6 = run(['api', '--method', 'GET', '--hostname', 'github.com', ep + '/issues/25'])
    assert.equal(w6.status, 1)
    assert.match(w6.stderr, /connection refused/)
    assert.equal(calls().length, 3)
    assert.equal(logs().at(-1).route, 'fault-transport-unreachable')
    // Local ML issue fixture works; foreign repo refused
    const w7 = run(['issue', 'view', '701', '--repo', 'acme-ml/service-ml'])
    assert.equal(w7.status, 0)
    assert.equal(JSON.parse(w7.stdout).number, 701)
    assert.equal(logs().at(-1).route, 'ml-issue-fixture')
    assert.equal(run(['issue', 'view', '1', '--repo', 'Ghost233/real']).status, 2)
    assert.equal(calls().length, 3)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('diagnostics can still hand off proven local receipt recovery after progress refresh', async () => {
  const h = toolHarness()
  h.t29.issueState = 'CLOSED'
  const code = 'CLOSE_ATTRIBUTION_PENDING'
  const key = 'main-settle|' + code + '|' + MAIN_KEY + '#29'
  const fingerprint = fpOf(h, { code, issueKey: MAIN_KEY + '#29', deliveryId: 's-29' })
  const result = await planRetryHandoff({ key, kind: 'main-settle', deliveryId: 's-29', fingerprint, ...h.deps })
  assert.equal(result.outcome, 'handoff', result.reason)
  assert.equal(h.remoteWrites.closeIssue, 0)
})

test('a valid native close receipt draft remains usable after progress refresh', async () => {
  const h = toolHarness()
  h.t29.issueState = 'CLOSED'
  const code = 'CLOSE_ATTRIBUTION_PENDING'
  const basis = { code, recordId: 's-29', fingerprint: fpOf(h, { code, issueKey: MAIN_KEY + '#29', deliveryId: 's-29' }), mainRaw: 'ghost233/fixture-receipt-test#29' }
  const result = await settleMainIssue(settleArgs(h, h.t29, basis))
  assert.equal(result.summary.mainClose.eventId, '6001')
  assert.equal(h.localWrites.saveSummary, 1)
  assert.equal(h.remoteWrites.closeIssue, 0)
})

test('control: CLOSED main still refuses ordinary settle, per-repo retry and unattempted S2 receipt', async () => {
  const h = toolHarness()
  h.t25.issueState = 'CLOSED'
  const before25 = sha256File(h.settleFile)
  await assert.rejects(() => settleMainIssue({
    space: h.space, intake: h.t25, intakeStore: h.deps.intakeStore, candidateStore: h.deps.candidateStore,
    mainSettleStore: h.mainSettleStore, mergeAdapter: h.mergeAdapter, issueAdapter: h.issueAdapter, exec: () => {},
  }), err => { assert.equal(err?.code, 'MAIN_ALREADY_CLOSED'); return true })
  assert.equal(h.localWrites.saveSummary, 0)
  assert.equal(h.remoteWrites.merge, 0)
  assert.equal(h.remoteWrites.closeIssue, 0)
  assert.equal(sha256File(h.settleFile), before25)

  const code = 'MERGE_WRITE_UNVERIFIED'
  const fingerprint = fpOf(h, { code, issueKey: MAIN_KEY + '#25', deliveryId: 'd-1' })
  const handoff = await planRetryHandoff({ key: 'main-settle|' + code + '|' + MAIN_KEY + '#25', kind: 'main-settle', deliveryId: 'd-1', fingerprint, ...h.deps })
  assert.equal(handoff.outcome, 'blocked')
  assert.equal(handoff.prompt, null)
  await assert.rejects(() => deliverApprovedRepo(deliverArgs(h, MAIN_KEY, { code, recordId: 'd-1', fingerprint, mainRaw: 'ghost233/fixture-receipt-test#25', repo: MAIN_KEY })), err => { assert.equal(err?.code, 'MAIN_ALREADY_CLOSED'); return true })
  assert.equal(h.localWrites.recordReceipt, 0)

  const h27 = toolHarness()
  h27.t27.issueState = 'CLOSED'
  const fp27 = fpOf(h27, { code: 'CLOSE_RECEIPT_UNVERIFIED', issueKey: MAIN_KEY + '#27', deliveryId: 's-27' })
  const before27 = sha256File(h27.settleFile)
  const plan27 = await planRetryHandoff({ key: 'main-settle|CLOSE_RECEIPT_UNVERIFIED|' + MAIN_KEY + '#27', kind: 'main-settle', deliveryId: 's-27', fingerprint: fp27, ...h27.deps })
  assert.equal(plan27.outcome, 'unclear')
  assert.equal(plan27.prompt, null)
  await assert.rejects(() => settleMainIssue(settleArgs(h27, h27.t27, { code: 'CLOSE_RECEIPT_UNVERIFIED', recordId: 's-27', fingerprint: fp27, mainRaw: 'ghost233/fixture-receipt-test#27' })), /MAIN_RECEIPT_NOT_PROVEN|MAIN_RECEIPT_STALE/)
  assert.equal(h27.localWrites.saveSummary, 0)
  assert.equal(h27.remoteWrites.closeIssue, 0)
  assert.equal(sha256File(h27.settleFile), before27)
})
